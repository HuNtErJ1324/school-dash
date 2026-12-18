"""Study sources and card results across the workspace and text-only tutors."""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone

import pytest
from test_agent import ALL_MODELS, CONFIG, lab_id, serve
from test_models import DEFAULT, TUTOR, done_after

from app.agent.client import AgentError, AgentReply
from app.models import Concept, Course, Document


@pytest.fixture
def client(tmp_path):
    yield from serve(tmp_path, CONFIG + ALL_MODELS)


def result(**fields):
    body = {"card": 1, "key": "tlb", "correct": True, "independent": True, **fields}
    return "```result\n" + json.dumps(body) + "\n```"


def answer_cards(client, cards, feedback, **start):
    questions = "\n".join('```check\n' + json.dumps({"question": c["question"]}) + '\n```' for c in cards)
    replies = iter([questions, feedback])
    client.fake.script = lambda thread, prompt: AgentReply(text=next(replies))
    body = {"model": TUTOR, "course_id": "cse410", "mode": "quiz", "text": "Test me on this.", **start}
    response = client.post("/api/conversations", json=body)
    assert response.status_code == 202, response.text
    cid = response.json()["id"]
    question = done_after(client, cid, 2)["messages"][-1]
    assert question["text"] == questions and question["model"] == TUTOR
    answers = {"message_id": question["id"], "cards": [{"index": i, **c} for i, c in enumerate(cards)]}
    sent = client.post(f"/api/conversations/{cid}/messages", json={"answers": answers})
    assert sent.status_code == 202, sent.text
    reply = done_after(client, cid, 4)["messages"][-1]
    assert reply["status"] == "ready", reply["error"]
    assert reply["model"] == TUTOR
    return cid, reply["text"]


def test_tutor_records_only_submitted_work_in_the_students_course(client):
    cards = [
        {"question": "What does the TLB cache?", "answer": "Pages", "confidence": 90},
        {"question": "Why use a page table?", "thinking": "Each process has its own address space."},
        {"question": "What is a page fault?", "answer": "  ", "confidence": 60},
    ]
    feedback = "\n".join([
        "Revisit the first answer.",
        result(title="A TLB caches translations", correct=False, confidence=10, course="other"),
        result(card=2, key="tables", title="Tables map addresses", confidence=100),
        result(card=3, key="faults", title="Skipped card"),
        result(card=4, key="extra", title="Nonexistent card"),
        result(card=1, key="duplicate", title="Duplicate score"),
    ])
    cid, text = answer_cards(client, cards, feedback)
    assert text == "Revisit the first answer."
    assert "reasoning only" in client.fake.asked[-1][1]
    ideas = {c["key"]: c for c in client.get("/api/concepts").json()}
    assert set(ideas) == {"tlb", "tables"}
    assert all(c["course_id"] == "cse410" and len(c["evidence"]) == 1 for c in ideas.values())
    miss = ideas["tlb"]
    assert miss["status"] == "shaky" and miss["review"]["reason"] == "confident_miss"
    e = miss["evidence"][0]
    assert e["session"] == cid and e["kind"] == "review" and e["confidence"] == 90
    assert e["correct"] is False and e["independent"] is True
    assert ideas["tables"]["status"] == "shown" and ideas["tables"]["evidence"][0]["confidence"] is None

    # The next session targets only one existing idea. A hint cannot clear that idea's shaky status.
    feedback = "\n".join([
        "Right with a hint.",
        result(key="tables", correct=False),
        result(title="Renamed by the tutor", independent=False),
    ])
    answer_cards(client, [{"question": "What is cached?", "answer": "Translations", "confidence": 0}],
                 feedback, concept_ids=[miss["id"]], mode="practice")
    after = {c["key"]: c for c in client.get("/api/concepts").json()}
    assert after["tables"] == ideas["tables"]
    assert after["tlb"]["title"] == miss["title"] and after["tlb"]["status"] == "shaky"
    retry = after["tlb"]["evidence"][-1]
    assert retry["kind"] == "practice" and retry["confidence"] == 0
    assert retry["correct"] is True and retry["independent"] is False


def test_invalid_and_unsolicited_tutor_results_do_not_add_evidence(client):
    feedback = "\n".join([
        "Check the units.",
        "```result\n{broken json}\n```",
        result(title="Wrong type", correct="false"),
        result(title="Invalid slug", key="not a slug"),
        result(title="Bad index", card=0),
        result(),  # New ideas need a title.
    ])
    cid, text = answer_cards(client, [{"question": "How big?", "answer": "42"}], feedback)
    assert text == "Check the units."
    client.fake.script = lambda thread, prompt: AgentReply(text="Hint.\n" + result(title="No card submitted"))
    client.post(f"/api/conversations/{cid}/messages", json={"text": "Can I have a hint?"})
    assert done_after(client, cid, 6)["messages"][-1]["text"] == "Hint."
    assert client.get("/api/concepts").json() == []


@pytest.mark.parametrize("failed", [False, True])
def test_a_late_result_cannot_overwrite_a_replacement_chat(client, monkeypatch, failed):
    # Run the jobs explicitly so that the first response arrives after the user starts over.
    jobs = []
    assistant = client.app.state.assistant
    monkeypatch.setattr(assistant, "_spawn", jobs.append)
    cid = assistant.start_conversation("Old topic", None, model=TUTOR)
    replacement = []

    def late_reply(thread, prompt):
        client.delete(f"/api/conversations/{cid}")
        replacement.append(assistant.start_conversation("New topic", None, model=TUTOR))
        if failed:
            raise AgentError("Old error")
        return AgentReply(text="Old answer")

    client.fake.script = late_reply
    asyncio.run(jobs.pop(0))
    client.fake.script = lambda thread, prompt: AgentReply(text="New answer")
    try:
        messages = client.get(f"/api/conversations/{replacement[0]}").json()["messages"]
        assert messages[-1]["status"] == "running" and messages[-1]["text"] == ""
    finally:
        asyncio.run(jobs.pop(0))
    assert done_after(client, replacement[0], 2)["messages"][-1]["text"] == "New answer"


def test_quiz_scope_and_deleted_concept_references(client):
    now = datetime.now(timezone.utc)
    with client.app.state.Session.begin() as s:
        s.add(Course(id="math300", code="MATH 300"))
        s.flush()
        idea = Concept(key="paging", title="Pages map to frames", course_id="cse410", status="taught",
                       created_at=now, updated_at=now)
        s.add(idea)
        s.flush()
        idea_id = idea.id
    start = {"text": "Test me.", "mode": "quiz", "concept_ids": [idea_id]}
    assert client.post("/api/conversations", json={**start, "course_id": "math300"}).status_code == 422
    client.fake.script = lambda thread, prompt: AgentReply(text="Question", ops=[{
        "op": "concepts", "course": "math300", "concepts": [{"key": "wrong", "title": "Wrong course"}],
    }])
    cid = client.post("/api/conversations", json=start).json()["id"]
    assert done_after(client, cid, 2)["course_id"] == "cse410"
    assert client.get("/api/concepts?course_id=math300").json() == []
    assert client.delete(f"/api/concepts/{idea_id}").status_code == 204
    assert client.get(f"/api/conversations/{cid}").json()["concept_ids"] == []


@pytest.fixture
def study_doc(client):
    def upload(title, text):
        body = {"title": title, "text": text, "course_id": "cse410"}
        response = client.post("/api/library/text", json=body)
        assert response.status_code == 201, response.text
        return response.json()["id"]

    upload("Other notes", "Unrelated lecture content")
    return upload("Memory notes", "A TLB caches page translations.")


@pytest.mark.parametrize("first,second", [(DEFAULT, TUTOR), (TUTOR, DEFAULT)])
def test_selected_library_source_follows_a_model_switch(client, study_doc, first, second):
    start = {"text": "Quiz me from these notes.", "mode": "quiz", "model": first, "document_id": study_doc}
    response = client.post("/api/conversations", json=start)
    assert response.status_code == 202, response.text
    cid = response.json()["id"]
    assert done_after(client, cid, 2)["course_id"] == "cse410"
    url = f"/api/conversations/{cid}"
    assert client.patch(url, json={"model": second}).status_code == 200
    assert client.post(url + "/messages", json={"text": "One more."}).status_code == 202
    assert done_after(client, cid, 4)["messages"][-1]["model"] == second
    turns = dict(zip([first, second], client.fake.asked, strict=True))
    _, prompt, _ = turns[DEFAULT]
    assert f"library doc {study_doc}" in prompt and "school.read" in prompt
    _, _, instructions = turns[TUTOR]
    assert f"doc {study_doc}: Memory notes" in instructions and "A TLB caches page translations." in instructions
    assert "Unrelated lecture content" not in instructions


def test_invalid_and_mixed_sources_do_not_start_a_session(client, study_doc):
    with client.app.state.Session.begin() as s:
        s.add(Course(id="math300", code="MATH 300"))
    body = {"text": "Quiz me.", "mode": "quiz", "document_id": study_doc}
    for extra in ({"course_id": "math300"}, {"document_id": 99999}, {"item_id": lab_id(client)}):
        assert client.post("/api/conversations", json={**body, **extra}).status_code == 422
    for source in ({"item_id": 99999}, {"item_id": lab_id(client), "course_id": "math300"}):
        assert client.post("/api/conversations", json={"text": "Test me.", **source}).status_code == 422
    with client.app.state.Session.begin() as s:
        s.get(Document, study_doc).removed_at = datetime.now(timezone.utc)
    assert client.post("/api/conversations", json=body).status_code == 422
    assert client.get("/api/conversations").json() == [] and not client.fake.calls


def test_deleting_a_source_never_shares_a_replacement_with_a_second_tutor(client, study_doc):
    start = {"text": "Test me.", "mode": "quiz", "document_id": study_doc, "model": DEFAULT}
    cid = client.post("/api/conversations", json=start).json()["id"]
    done_after(client, cid, 2)
    assert client.delete(f"/api/library/{study_doc}").status_code == 204
    # SQLite may give the replacement the just-deleted row's ID.
    replacement = {"course_id": "cse410", "title": "Different notes", "text": "Unrelated replacement content"}
    assert client.post("/api/library/text", json=replacement).status_code == 201
    url = f"/api/conversations/{cid}"
    assert client.patch(url, json={"model": TUTOR}).status_code == 200
    assert client.post(url + "/messages", json={"text": "Continue."}).status_code == 202
    assert done_after(client, cid, 4)["messages"][-1]["model"] == TUTOR
    assert replacement["text"] not in client.fake.asked[-1][2]
