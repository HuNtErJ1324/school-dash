"""Spaced review uses the dashboard's calendar and evidence of independent work."""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

import pytest
from conftest import LA, NOW
from test_agent import client, wait  # noqa: F401

from app.agent.client import AgentReply
from app.agent.review import next_review, updated_status
from app.models import Concept, Course
from app.sources.base import CourseRef, FetchResult, ItemIn
from app.sync import store_result


def success(at: datetime) -> dict:
    return {"at": at.isoformat(), "correct": True, "independent": True}


def test_only_distinct_local_days_extend_review_across_the_clock_change():
    # Both occurrences of 1:30 AM and the following 11:59 PM are November 1 in LA.
    idea = Concept(status="shown", created_at=NOW, evidence=[
        success(datetime(2026, 11, 1, 8, 30, tzinfo=timezone.utc)),
        success(datetime(2026, 11, 1, 9, 30, tzinfo=timezone.utc)),
        success(datetime(2026, 11, 2, 7, 59, tzinfo=timezone.utc)),
    ])
    assert next_review(idea, LA).due_on == date(2026, 11, 2)
    # A minute later it's a new local day. Later unjudged cards shouldn't move the date.
    idea.evidence += [success(datetime(2026, 11, 2, 8, tzinfo=timezone.utc)),
                      {"at": "2026-11-04T12:00:00Z", "correct": None}]
    assert next_review(idea, LA).due_on == date(2026, 11, 5)


def test_intervals_grow_with_independent_recall_then_level_off():
    idea = Concept(status="taught", created_at=NOW, evidence=[])
    assert next_review(idea, LA).reason == "first_check"
    assert next_review(idea, LA).due_on == NOW.date() + timedelta(days=1)
    idea.status = "shown"
    at = NOW
    for days in (1, 3, 7, 14, 30, 30):
        idea.evidence.append(success(at))
        at += timedelta(days=days)
        review = next_review(idea, LA)
        assert review.reason == "recall" and review.due_on == at.date()


@pytest.mark.parametrize(("result", "reason"), [
    ({"correct": False, "confidence": 70}, "confident_miss"),
    ({"correct": False, "confidence": 69}, "retry"),
    ({"correct": False}, "retry"),
    ({"correct": True, "independent": False, "confidence": 100}, "assisted"),
])
def test_misses_and_hints_reset_spacing_and_clear_after_fresh_success(result, reason):
    idea = Concept(status="shown", created_at=NOW, evidence=[
        success(NOW), success(NOW + timedelta(days=1)), {**result, "at": (NOW + timedelta(days=4)).isoformat()},
    ])
    review = next_review(idea, LA)
    assert review.reason == reason and review.due_on == NOW.date() + timedelta(days=5)
    idea.evidence.append(success(NOW + timedelta(days=5)))
    fresh = next_review(idea, LA)
    assert fresh.reason == "recall" and fresh.due_on == NOW.date() + timedelta(days=6)


def test_old_results_with_unknown_help_do_not_lengthen_the_interval():
    idea = Concept(status="shown", created_at=NOW, updated_at=NOW + timedelta(days=2),
                   evidence=[{"correct": True, "at": NOW.isoformat()}, {"correct": True}])
    assert next_review(idea, LA).due_on == NOW.date() + timedelta(days=3)


def test_a_summary_or_a_guided_retry_cannot_erase_a_miss():
    tests = [{"correct": False, "independent": True}, {"correct": True, "independent": False}]
    assert updated_status("shown", "shown", tests) == "shaky"
    assert updated_status("shaky", "taught", []) == "shaky"
    assert updated_status("shaky", "shown", []) == "shaky"
    assert updated_status("taught", "shown", []) == "taught"


def test_a_hint_cannot_turn_a_shaky_idea_into_an_independent_success(client):
    client.app.state.assistant.now = lambda: NOW.astimezone(timezone.utc)
    attempts = iter([
        {"correct": False, "independent": True, "confidence": 90},
        {"correct": True, "independent": False},
        {"correct": True, "independent": True},
    ])

    def reply(thread, prompt):
        # Even if the tutor labels every attempt "shown", the evidence takes precedence.
        return AgentReply(text="Feedback", ops=[{"op": "concepts", "course": "cse410", "concepts": [
            {"key": "paging", "title": "Pages map to frames", "status": "shown", "evidence": [next(attempts)]},
        ]}])

    client.fake.script = reply
    conv = client.post("/api/conversations", json={"text": "Paging", "course_id": "cse410", "mode": "quiz"}).json()
    url = f"/api/conversations/{conv['id']}"
    for i, (status, reason) in enumerate([("shaky", "confident_miss"), ("shaky", "assisted"), ("shown", "recall")]):
        if i:
            assert client.post(url + "/messages", json={"text": "My next attempt"}).status_code == 202
        wait(client, url, lambda c, n=2 * i + 2: len(c["messages"]) == n and c["messages"][-1]["status"] == "ready")
        (idea,) = client.get("/api/concepts").json()
        assert idea["status"] == status
        assert idea["review"] == {"reason": reason, "due_on": (NOW.date() + timedelta(days=1)).isoformat()}
    assert [e["independent"] for e in idea["evidence"]] == [True, False, True]
    assert client.delete(url).status_code == 204
    (kept,) = client.get("/api/concepts").json()
    assert kept["conversation_id"] is None and all(e["session"] is None for e in kept["evidence"])
    assert kept["review"] == idea["review"]


def test_plan_uses_only_due_ideas_from_active_courses_this_quarter(client):
    app = client.app.state
    app.assistant.now = lambda: NOW.astimezone(timezone.utc)
    store_result(app.Session, "demo", FetchResult(items=[
        ItemIn(source_id="current", title="Lab", kind="assignment", course=CourseRef(code="CSE 410", term="26au"),
               due_at=NOW + timedelta(days=1)),
        ItemIn(source_id="past", title="Essay", kind="assignment", course=CourseRef(code="CSE 333", term="26sp"),
               due_at=NOW - timedelta(days=160)),
    ]), NOW)
    with app.Session.begin() as s:
        s.add(Course(id="inactive", code="MATH 300", term="26au"))
        s.flush()
        for key, title, course, age in [
            ("due", "Review address translation", "cse410", 1),
            ("future", "Wait on disk caching", "cse410", 0),
            ("past", "Prior term material", "cse333", 10),
            ("inactive", "Unlisted course material", "inactive", 10),
        ]:
            when = NOW - timedelta(days=age)
            s.add(Concept(key=key, title=title, course_id=course, status="taught", created_at=when, updated_at=when))
        for i in range(6):
            earlier = NOW - timedelta(days=10 + i)
            s.add(Concept(key=f"old-{i}", title=f"Older recall {i}", course_id="cse410", status="shown",
                          created_at=earlier, updated_at=earlier, evidence=[success(earlier)]))
        yesterday = NOW - timedelta(days=1)
        s.add(Concept(key="urgent", title="Confident miss", course_id="cse410", status="shaky",
                      created_at=yesterday, updated_at=yesterday,
                      evidence=[{"at": yesterday.isoformat(), "correct": False, "confidence": 90}]))

    client.fake.script = lambda thread, prompt: AgentReply(text="OK", ops=[{"op": "plan", "tasks": []}])
    assert client.post("/api/plans", json={}).status_code == 202
    wait(client, "/api/plans/today", lambda body: body["plan"] is not None)
    prompt = client.fake.asked[-1][1]
    assert prompt.index("Confident miss") < prompt.index("Review address translation") < prompt.index("Older recall")
    assert prompt.count("Older recall") == 4
    assert "Wait on disk caching" not in prompt and "Prior term material" not in prompt
    assert "Unlisted course material" not in prompt
