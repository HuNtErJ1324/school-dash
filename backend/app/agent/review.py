"""Plan a short recall check from the evidence we already keep on the concept map."""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from typing import Literal, get_args
from zoneinfo import ZoneInfo

from pydantic import BaseModel

from ..models import Concept

# Product defaults, in local calendar days. Only independent successes on different days widen the gap.
INTERVALS = (1, 3, 7, 14, 30)
Reason = Literal["confident_miss", "retry", "assisted", "first_check", "recall"]


class Review(BaseModel):
    due_on: date
    reason: Reason

    @property
    def priority(self) -> int:
        return get_args(Reason).index(self.reason)


def updated_status(previous: str, requested: str | None, tests: list[dict]) -> str:
    """A miss followed by a guided correction still needs an independent check."""
    status = previous
    for test in tests:
        if test["correct"] is False:
            status = "shaky"
        elif test["correct"] and test["independent"] is not False and requested == "shown":
            status = "shown"
    # Never infer mastery from a summary or explanation alone. Manual map edits are separate.
    if requested == "shaky" or (requested == "taught" and status != "shaky"):
        return requested
    return status


def next_review(idea: Concept, tz: ZoneInfo) -> Review:
    """Ignore unjudged work. Older results without a recorded level of help can't extend the interval."""
    last = None
    successes: set[date] = set()
    day = idea.created_at.astimezone(tz).date()
    for e in idea.evidence:
        if e.get("correct") is None:
            continue
        last = e
        at = datetime.fromisoformat(str(e["at"])) if e.get("at") else idea.updated_at
        if at.tzinfo is None:
            at = at.replace(tzinfo=timezone.utc)
        day = at.astimezone(tz).date()
        if e["correct"] and e.get("independent") is True:
            successes.add(day)
        else:
            successes.clear()

    tomorrow = day + timedelta(days=1)
    if last and not last["correct"]:
        reason = "confident_miss" if (last.get("confidence") or 0) >= 70 else "retry"
        return Review(due_on=tomorrow, reason=reason)
    if last and last.get("independent") is False:
        return Review(due_on=tomorrow, reason="assisted")
    if idea.status != "shown":
        return Review(due_on=tomorrow, reason="retry" if idea.status == "shaky" else "first_check")
    interval = INTERVALS[min(max(len(successes), 1), len(INTERVALS)) - 1]
    return Review(due_on=day + timedelta(days=interval), reason="recall")
