"""Question cards worked on a session's canvas: the answer says the work is in the snapshot, the message carries one,
and the tutor is told whether the student is looking at the canvas or the chat."""

from __future__ import annotations

from typing import Any

from test_agent import client, png, wait  # noqa: F401

from app.agent import prompts, runner
from app.agent.client import AgentReply
from app.agent.schemas import Answers
from app.models import Message

CARDS = (
    '```check\n{"question": "What does the TLB cache?", "choices": ["Pages", "Translations"]}\n```\n\n'
    '```check\n{"question": "Walk 0x1234 through a two-level page table."}\n```'
)


def session(client) -> tuple[int, int, int]:
    """A session whose tutor asked two cards, with its canvas open: (conversation, the tutor's message, canvas)."""
    client.fake.script = lambda thread, prompt: AgentReply(text=f"Two quick checks.\n\n{CARDS}")
    conv = client.post("/api/conversations", json={"text": "TLBs", "course_id": "cse410", "mode": "explain"}).json()
    done = wait(client, f"/api/conversations/{conv['id']}", lambda c: c["messages"][-1]["status"] != "running")
    canvas = client.post(f"/api/conversations/{conv['id']}/canvas").json()
    return conv["id"], done["messages"][1]["id"], canvas["id"]


def snapshot(client) -> dict[str, Any]:
    snap = client.post("/api/uploads", files={"file": ("canvas.png", png(600, 400), "image/png")}).json()
    return {"id": snap["id"], "width": 600, "height": 400, "note": [260, 90]}


def answers(asked: int, **second: Any) -> dict[str, Any]:
    """A pick for the first card, and the second worked on the canvas with nothing typed (or as `second` says)."""
    return {"message_id": asked, "cards": [
        {"index": 0, "question": "What does the TLB cache?", "choice": 1, "answer": "Translations", "confidence": 70},
        {"index": 1, "question": "Walk 0x1234 through a two-level page table.", "on_canvas": True, **second},
    ]}  # fmt: skip


def answered(client, conv_id: int, count: int) -> dict[str, Any]:
    url = f"/api/conversations/{conv_id}"
    return wait(client, url, lambda c: len(c["messages"]) == count and c["messages"][-1]["status"] != "running")


def picture(snap: dict[str, Any]) -> str:
    return (f"[Snapshot of the canvas, 600×400 px; a note takes about 260×90 px of it. Look before replying: "
            f'await attach_image("uploads/{snap["id"]}.jpg")]')  # fmt: skip


def test_an_answer_worked_on_the_canvas_comes_with_its_snapshot(client):
    conv, asked, canvas = session(client)
    snap = snapshot(client)
    body = {"kind": "chat", "snapshot": snap, "answers": answers(asked, thinking="Split it 6 and 6 bits")}
    sent = client.post(f"/api/canvases/{canvas}/ask", json=body)
    assert sent.status_code == 202, sent.text
    done = answered(client, conv, 4)

    mine = done["messages"][-2]
    assert mine["canvas"]["snapshot"] == snap["id"] and mine["canvas"]["where"] == "canvas"
    assert mine["photos"] == [snap["id"]]  # so the chat shows the work beside the answers
    assert [c["on_canvas"] for c in mine["answers"]["cards"]] == [False, True]
    assert mine["text"] == (
        "[My answers to your questions]\n"
        "1. What does the TLB cache?\n"
        "   Answer: (B) Translations\n"
        "   How sure I am: 70%\n"
        "2. Walk 0x1234 through a two-level page table.\n"
        "   Answer: on the canvas, see the snapshot\n"
        "   My thinking: Split it 6 and 6 bits"
    )
    # The tutor gets the snapshot to look at, with the canvas open beside the chat as before.
    assert client.fake.asked[-1][1] == f"{mine['text']}\n\n{prompts.CANVAS_OPEN}\n{picture(snap)}"
    assert prompts.CANVAS_OPEN == "[Sent with the session's canvas open beside the chat.]"


def test_a_pick_worked_on_the_canvas_says_both(client):
    conv, asked, canvas = session(client)
    body = answers(asked)
    body["cards"][0]["on_canvas"] = True
    ask = {"kind": "chat", "snapshot": snapshot(client), "answers": body}
    sent = client.post(f"/api/canvases/{canvas}/ask", json=ask)
    assert sent.status_code == 202, sent.text  # a pick on the canvas, the other card on it with nothing typed
    text = answered(client, conv, 4)["messages"][-2]["text"]
    assert "1. What does the TLB cache?\n   Answer: (B) Translations (worked on the canvas, see the snapshot)\n" in text
    assert "   How sure I am: 70%\n2. Walk 0x1234" in text  # confidence as before


def test_an_answer_on_the_canvas_needs_a_snapshot(client):
    conv, asked, canvas = session(client)
    # The chat's own endpoint carries no canvas, so such answers go through the canvas's.
    plain = client.post(f"/api/conversations/{conv}/messages", json={"answers": answers(asked)})
    assert plain.status_code == 422 and "snapshot" in plain.json()["detail"]
    with_photo = client.post(f"/api/conversations/{conv}/messages",
                             json={"answers": answers(asked), "photos": [snapshot(client)["id"]]})  # fmt: skip
    assert with_photo.status_code == 422 and "snapshot" in with_photo.json()["detail"]  # a photo isn't the canvas
    bare = client.post(f"/api/canvases/{canvas}/ask", json={"kind": "chat", "answers": answers(asked)})
    assert bare.status_code == 422 and "snapshot" in bare.json()["detail"]
    for where in ("canvas", "chat"):
        body = {"kind": "chat", "answers": answers(asked), "where": where, "text": "see my drawing"}
        assert client.post(f"/api/canvases/{canvas}/ask", json=body).status_code == 422
    assert len(client.get(f"/api/conversations/{conv}").json()["messages"]) == 2  # nothing was added

    # Typed answers still go through the chat's own endpoint, as before.
    typed = answers(asked, on_canvas=False, answer="Directory index, then table index, then offset")
    assert client.post(f"/api/conversations/{conv}/messages", json={"answers": typed}).status_code == 202
    answered(client, conv, 4)


def test_from_the_chat_the_tutor_replies_in_the_chat(client):
    conv, asked, canvas = session(client)
    snap = snapshot(client)
    body = {"kind": "chat", "snapshot": snap, "answers": answers(asked), "where": "chat"}
    assert client.post(f"/api/canvases/{canvas}/ask", json=body).status_code == 202
    mine = answered(client, conv, 4)["messages"][-2]
    assert mine["canvas"]["where"] == "chat"
    assert client.fake.asked[-1][1] == (
        f"{mine['text']}\n\n[Sent from the chat with the session's canvas closed. Reply in the chat; you may also mark "
        f"their work on the canvas, which they'll see when they open it.]\n{picture(snap)}"
    )

    # A message from the chat with the canvas closed and nothing on it says so too; the canvas's own keep today's line.
    client.post(f"/api/canvases/{canvas}/ask", json={"kind": "chat", "text": "Where do I start?", "where": "chat"})
    answered(client, conv, 6)
    assert client.fake.asked[-1][1] == f"Where do I start?\n\n{prompts.CANVAS_CLOSED}\n[It's empty so far.]"
    client.post(f"/api/canvases/{canvas}/ask", json={"kind": "chat", "text": "Is this right?"})
    answered(client, conv, 8)
    assert client.fake.asked[-1][1] == f"Is this right?\n\n{prompts.CANVAS_OPEN}\n[It's empty so far.]"
    bad = client.post(f"/api/canvases/{canvas}/ask", json={"kind": "chat", "text": "x", "where": "board"})
    assert bad.status_code == 422


def card(**fields: Any) -> Answers:
    return Answers(message_id=1, cards=[{"index": 0, "question": "What is 2 + 2?", **fields}])


def test_answers_text_for_cards_on_the_canvas():
    # Without the flag, every answer reads as it always has.
    assert prompts.answers_text(card(choice=2, answer="4", thinking="Count", confidence=90)) == (
        "[My answers to your questions]\n1. What is 2 + 2?\n"
        "   Answer: (C) 4\n   My thinking: Count\n   How sure I am: 90%"
    )
    reasoning = prompts.answers_text(card(thinking="Count")).splitlines()[2]
    assert reasoning == "   Answer: (reasoning only, check my attempt)"
    assert prompts.answers_text(card()).splitlines()[2] == "   Answer: (skipped)"
    # On the canvas: nothing typed, a typed result, a pick, and thinking or confidence beside it as before.
    assert prompts.answers_text(card(on_canvas=True)).splitlines()[2:] == ["   Answer: on the canvas, see the snapshot"]
    assert prompts.answers_text(card(on_canvas=True, thinking="Count", confidence=40)).splitlines()[2:] == [
        "   Answer: on the canvas, see the snapshot", "   My thinking: Count", "   How sure I am: 40%",
    ]  # fmt: skip
    assert prompts.answers_text(card(on_canvas=True, answer=" 4 ")).splitlines()[2] == (
        "   Answer: 4 (worked on the canvas, see the snapshot)"
    )
    assert prompts.answers_text(card(on_canvas=True, choice=0, answer="4")).splitlines()[2] == (
        "   Answer: (A) 4 (worked on the canvas, see the snapshot)"
    )


def test_another_model_reads_where_a_message_was_sent_from():
    said = lambda canvas, photos=None: prompts.transcript(  # noqa: E731
        [Message(role="user", status="ready", text="Here", photos=photos, canvas=canvas)]
    )
    assert said({"kind": "chat", "snapshot": "a"}, ["a"]) == "Student [from the canvas]: Here"  # stored before `where`
    assert said({"kind": "chat", "where": "canvas"}) == "Student [from the canvas]: Here"
    from_chat = said({"kind": "chat", "where": "chat", "snapshot": "a"}, ["a"])
    assert from_chat == "Student [with a snapshot of the canvas]: Here"  # not "from the canvas" or "1 photo"
    assert said(None, ["a", "b"]) == "Student [with 2 photo(s)]: Here"


def test_the_tutor_is_told_about_cards_on_the_canvas():
    agents = " ".join(runner.AGENTS_MD.split())
    assert "Its answer then reads `on the canvas, see the snapshot`" in agents
    assert "`(worked on the canvas, see the snapshot)`" in agents and "judge it like a written answer" in agents
    assert "They carry a snapshot of the whole canvas" in agents
    assert "nothing on it says which work is for which: tell them apart by what's worked" in agents
    assert "only the area" not in agents and "Q2 · 2:05 PM" not in agents  # no crops, no labels any more
    assert "`[Sent from the chat with the session's canvas closed. ...]`" in agents
    assert "your reply goes there and stands on its own; you may also mark their work on the canvas" in agents
    assert prompts.CANVAS_CLOSED.startswith("[Sent from the chat with the session's canvas closed. ")
    assert "When the latest message says nothing about the canvas, don't draw." in agents
    # Ampersand can't see a snapshot, so its copy of the guide leaves the canvas out.
    assert "worked on the session's canvas" not in prompts._tutoring_guide()
    assert "Read the thinking before the answer" in prompts._tutoring_guide()
