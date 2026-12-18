"""Text-only tutors can report a result for a submitted card without workspace access."""

from __future__ import annotations

import re

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from ..models import Conversation, Message
from .client import AgentReply

INSTRUCTIONS = """## Recording card results
You have no tools. After feedback on a submitted question card, append one fenced `result` block per
judged card, containing a JSON object like this:
{"card":1,"key":"tlb","title":"The TLB caches translations","correct":true,"independent":true,"note":"Explained the lookup"}
Use the number in the latest answer list. Use the selected map key when given, otherwise reuse a course key
or coin a lowercase slug and a short factual claim. Set independent false for a hint, worked step or guided
retry. Judge both answer and reasoning. Skip unattempted or ambiguous cards. Never report a result when
posing the question, reading a summary or receiving a message without card answers. Keep feedback in the
visible reply. The dashboard handles saving these results and the student's actual confidence."""

_BLOCK = re.compile(r"^```result[ \t]*\r?\n(.*?)^```[ \t]*\r?$", re.M | re.S)


class CardResult(BaseModel):
    model_config = ConfigDict(strict=True, str_strip_whitespace=True)

    card: int = Field(ge=1, le=12)
    key: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{0,79}$")
    title: str | None = Field(None, min_length=1, max_length=200)
    correct: bool
    independent: bool
    note: str | None = Field(None, max_length=600)


def collect_results(reply: AgentReply, conv: Conversation, last: Message, known: set[str], focus: set[str]) -> None:
    """Only accept one result per attempted card. Bind course and confidence to the student's own input."""
    cards = (last.answers or {}).get("cards", [])
    results = []
    seen = set()
    for block in _BLOCK.finditer(reply.text):
        try:
            r = CardResult.model_validate_json(block[1])
        except ValidationError:
            continue
        if r.card > len(cards) or r.card in seen or (conv.concept_ids and r.key not in focus):
            continue
        card = cards[r.card - 1]
        if not (card["answer"].strip() or card["thinking"].strip()):
            continue
        if r.key not in known and not r.title:
            continue
        seen.add(r.card)
        kind = {"review": "review", "quiz": "review", "practice": "practice"}.get(conv.mode, "teach")
        evidence = {"kind": kind, "correct": r.correct, "independent": r.independent,
                    "note": r.note, "confidence": card.get("confidence")}
        concept = {"key": r.key, "evidence": [evidence]}
        if r.key not in known:
            concept["title"] = r.title
        if not r.correct:
            concept["status"] = "shaky"
        elif r.independent:
            concept["status"] = "shown"
        results.append(concept)
    reply.text = _BLOCK.sub("", reply.text).strip()
    if results:
        reply.ops.append({"op": "concepts", "course": conv.course_id, "concepts": results})
