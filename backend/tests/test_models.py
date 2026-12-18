"""The model menu: Claude, ChatGPT and Ampersand's tutor, picked in the dashboard, and conversations that switch."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

import httpx
import pytest
from test_agent import (  # noqa: F401
    ALL_MODELS, CONFIG, FakeAgent, events, fake_prime_agent, lab_id, png, serve, wait, which, workspace,
)

from app.agent import prompts, runner
from app.agent.choices import Picks, choices, engine, label
from app.agent.client import AgentReply
from app.config import AgentConfig
from app.models import Document

CLAUDE, CHATGPT, AMPERSAND = "anthropic/claude-opus-5-5", "openai-codex/gpt-6.2-sol", "ampersand/ampersand-tutor-v0.1"
ASTRA = "openai-codex/gpt-6.2-astra"
DEFAULT = "openai-codex/gpt-6.3-astra"  # the tutor pick of a config.yaml with ALL_MODELS
TUTOR = "ampersand/ampersand-tutor-v0.2"
FULL = AgentConfig(tutor=DEFAULT, extra=[ASTRA], ampersand="ampersand-tutor-v0.2")  # ALL_MODELS, as parsed


@pytest.fixture
def client(tmp_path):
    yield from serve(tmp_path, CONFIG + ALL_MODELS)


# -- the menu ------------------------------------------------------------------------------------------------------


def test_out_of_the_box_the_menu_is_claude_and_its_backup():
    config = AgentConfig()
    assert [c.id for c in choices(config)] == [CLAUDE, CHATGPT]
    assert (config.tutor, config.extra, config.ampersand) == ("", [], "")  # a ChatGPT tutor and &Tutor are opt-in


def test_the_menu_offers_claude_chatgpt_and_ampersand():
    menu = choices(FULL)
    assert [(c.id, c.label, c.text_only) for c in menu] == [
        (CLAUDE, "Claude Opus 5.5", False), (CHATGPT, "GPT-6.2 Sol", False), (DEFAULT, "GPT-6.3 Astra", False),
        (ASTRA, "GPT-6.2 Astra", False), (TUTOR, "&Tutor v0.2", True), (AMPERSAND, "&Tutor v0.1", True),
    ]  # fmt: skip
    assert [c.id for c in choices(AgentConfig(backup=""))] == [CLAUDE]
    legacy = AgentConfig(tutor=DEFAULT, extra=[ASTRA], ampersand="ampersand-tutor-v0.1")
    assert choices(legacy) == menu
    # config.yaml can list others; one listed twice is offered once, and one without a name here goes by its id.
    older = AgentConfig(tutor=CHATGPT, extra=[CHATGPT, "openai-codex/gpt-6.1-sol"])
    assert [c.label for c in choices(older)] == ["Claude Opus 5.5", "GPT-6.2 Sol", "ChatGPT gpt-6.1-sol"]
    with pytest.raises(ValueError):
        AgentConfig(extra=["gpt-6.2-astra"])  # needs its provider
    assert engine(CLAUDE) == engine(CHATGPT) == engine(DEFAULT) == engine(None) == "prime"
    assert engine(AMPERSAND) != engine(TUTOR)
    assert label("anthropic/claude-sonnet-5-5") == "Claude Sonnet 5.5"


def test_picks_are_kept_and_checked(tmp_path):
    assert Picks(tmp_path / "models.json", AgentConfig()).tutor == CLAUDE  # out of the box, chats follow plans
    picks = Picks(tmp_path / "models.json", FULL)
    assert (picks.agent, picks.tutor) == (CLAUDE, DEFAULT)
    picks.set(agent=CHATGPT)
    assert picks.tutor == DEFAULT and Picks(tmp_path / "models.json", AgentConfig(tutor="")).tutor == CHATGPT
    picks.set(agent=CHATGPT, tutor=AMPERSAND)
    again = Picks(tmp_path / "models.json", FULL)
    assert (again.agent, again.tutor) == (CHATGPT, AMPERSAND)
    with pytest.raises(ValueError, match="only chats"):
        again.set(agent=AMPERSAND)  # it can't save a plan
    with pytest.raises(ValueError, match="isn't one of"):
        again.set(tutor="openai/gpt-4o")
    # Removed choices fall back to the separate defaults.
    gone = Picks(tmp_path / "models.json", AgentConfig(tutor=DEFAULT, backup=""))
    assert (gone.agent, gone.tutor) == (CLAUDE, DEFAULT)
    again.set(agent=ASTRA, tutor=ASTRA)  # the other ChatGPT model does both jobs too
    assert (again.agent, again.tutor) == (ASTRA, ASTRA)


def test_the_menu_in_the_api(client):
    client.fake.healthy = {"ok": True, "prime_agent": True, "api_key": True, "ampersand_key": True, "logins": ["openai-codex"]}
    status = client.get("/api/agent").json()
    assert [(m["id"], m["available"]) for m in status["models"]] == [
        (CLAUDE, True), (CHATGPT, True), (DEFAULT, True), (ASTRA, True), (TUTOR, True), (AMPERSAND, True),
    ]  # fmt: skip
    assert (status["agent_model"], status["tutor_model"], status["ampersand_credit"]) == (CLAUDE, DEFAULT, 254.5)
    conv = client.post("/api/conversations", json={"text": "Help me test a claim"}).json()
    assert done_after(client, conv["id"], 2)["messages"][1]["model"] == DEFAULT

    status = client.put("/api/agent/models", json={"agent": CHATGPT, "tutor": AMPERSAND}).json()
    assert (status["agent_model"], status["tutor_model"], status["ready"]) == (CHATGPT, AMPERSAND, True)
    assert client.put("/api/agent/models", json={"agent": AMPERSAND}).status_code == 422
    assert client.put("/api/agent/models", json={"tutor": "nope/x"}).status_code == 422

    # A plan goes to the plans pick.
    client.fake.script = lambda thread, prompt: AgentReply(text="ok", ops=[{"op": "plan", "summary": "s", "tasks": []}])
    client.post("/api/plans", json={})
    plan = wait(client, "/api/plans/today", lambda b: b["plan"] is not None)["plan"]
    assert client.fake.calls[-1]["model"] == CHATGPT and plan["model"] == CHATGPT

    # Without its key or login, a model says what to set up, and a plans pick that isn't signed in isn't ready.
    client.fake.healthy = {"ok": True, "prime_agent": True, "api_key": True, "logins": []}
    status = client.get("/api/agent").json()
    assert [m["problem"] for m in status["models"]][1:] == [
        *["Sign prime-agent in to openai-codex (see docs/agent.md)."] * 3,
        *["Add AMPERSAND_API_KEY to .env, then run docker compose up -d."] * 2,
    ]  # fmt: skip
    assert not status["ready"] and "openai-codex" in status["problem"] and status["ampersand_credit"] is None


def test_model_availability_distinguishes_the_backup_from_a_direct_login(client):
    client.fake.healthy = {"ok": True, "prime_agent": True, "api_key": False, "logins": ["openai-codex"]}
    status = client.get("/api/agent").json()
    models = {m["id"]: m for m in status["models"]}
    assert status["ready"] and models[CLAUDE]["fallback"] == CHATGPT
    assert models[DEFAULT]["available"] and models[DEFAULT]["fallback"] is None
    client.fake.healthy = {"ok": True, "prime_agent": True, "api_key": False, "logins": []}
    status = client.get("/api/agent").json()
    assert not status["ready"] and not any(m["available"] or m["fallback"] for m in status["models"])


@pytest.fixture
def out_of_the_box(tmp_path):
    yield from serve(tmp_path, CONFIG)


def test_the_backup_is_offered_once_it_could_stand_in(out_of_the_box):
    client = out_of_the_box
    # Without a ChatGPT sign-in, the menu is Claude alone, and a Tutor session has no model to switch to.
    client.fake.healthy = {"ok": True, "prime_agent": True, "api_key": False, "logins": []}
    assert [m["id"] for m in client.get("/api/agent").json()["models"]] == [CLAUDE]
    client.fake.healthy = {**client.fake.healthy, "logins": ["openai-codex"]}
    models = client.get("/api/agent").json()["models"]
    assert [(m["id"], m["available"], m["fallback"]) for m in models] == [
        (CLAUDE, True, CHATGPT), (CHATGPT, True, None),
    ]  # fmt: skip
    # Once picked, or once a session is on it, it stays when the sign-in goes, saying what's missing.
    client.put("/api/agent/models", json={"tutor": CHATGPT})
    client.fake.healthy = {**client.fake.healthy, "logins": []}
    models = client.get("/api/agent").json()["models"]
    assert [m["id"] for m in models] == [CLAUDE, CHATGPT] and "openai-codex" in models[1]["problem"]
    client.app.state.assistant.start_conversation("A question", None, None, "ask")
    client.put("/api/agent/models", json={"tutor": CLAUDE})
    assert [m["id"] for m in client.get("/api/agent").json()["models"]] == [CLAUDE, CHATGPT]


def test_a_new_default_does_not_change_a_session_in_progress(client):
    cid = client.post("/api/conversations", json={"text": "Question"}).json()["id"]
    assert done_after(client, cid, 2)["model"] == DEFAULT
    client.put("/api/agent/models", json={"tutor": TUTOR})
    client.post(f"/api/conversations/{cid}/messages", json={"text": "Follow up"})
    assert done_after(client, cid, 4)["messages"][-1]["model"] == DEFAULT
    new = client.post("/api/conversations", json={"text": "Next topic"}).json()
    assert done_after(client, new["id"], 2)["messages"][-1]["model"] == TUTOR


def test_tutor_versions_keep_their_own_history(client):
    client.fake.healthy = {"ok": True, "prime_agent": False, "ampersand_key": True}
    status = client.put("/api/agent/models", json={"tutor": TUTOR}).json()
    assert not status["ready"]
    assert [c["id"] for c in status["models"] if c["available"]] == [TUTOR, AMPERSAND]
    conv = client.post("/api/conversations", json={"text": "Q1"}).json()
    assert done_after(client, conv["id"], 2)["model"] == TUTOR
    url = f"/api/conversations/{conv['id']}"
    for i, model in enumerate([AMPERSAND, TUTOR], 2):
        client.patch(url, json={"model": model})
        client.post(url + "/messages", json={"text": f"Q{i}"})
        assert done_after(client, conv["id"], i * 2)["messages"][-1]["model"] == model
    assert "Tutor (&Tutor v0.2)" in client.fake.calls[1]["history"]
    assert "Q1" not in client.fake.calls[2]["catch_up"] and "Q2" in client.fake.calls[2]["catch_up"]


# -- conversations on Ampersand, and switching ---------------------------------------------------------------------


def done_after(client, conv_id: int, count: int) -> dict:
    return wait(client, f"/api/conversations/{conv_id}",
                lambda c: len(c["messages"]) == count and c["messages"][-1]["status"] != "running")  # fmt: skip


def test_an_ampersand_session_gets_its_context_in_instructions(client, tmp_path):
    lab = lab_id(client)
    data = client.app.state.assistant.library_dir.parent
    (data / "agent-workspace" / "notes").mkdir(parents=True)
    (data / "agent-workspace" / "notes" / "cse410.md").write_text("Shaky on TLB shootdowns.", encoding="utf-8")
    (data / "library" / "cse410").mkdir(parents=True, exist_ok=True)
    (data / "library" / "cse410" / "lab3.txt").write_text("--- page 1 ---\nImplement copy-on-write fork.", encoding="utf-8")
    now = datetime.now(timezone.utc)
    with client.app.state.Session.begin() as s:
        doc = Document(source="upload", key="lab3", course_id="cse410", title="Lab 3 spec", kind="assignment",
                       item_source_id="lab3", text_path="cse410/lab3.txt", pages=1, fetched_at=now, updated_at=now)  # fmt: skip
        s.add(doc)
        s.flush()
        doc_id = doc.id

    client.fake.script = lambda thread, prompt: AgentReply(text="What happens on a write to a shared page?", cost=0.01)
    conv = client.post("/api/conversations", json={"text": "Explain COW fork", "item_id": lab, "mode": "explain",
                                                   "model": AMPERSAND}).json()  # fmt: skip
    assert conv["model"] == AMPERSAND
    done = done_after(client, conv["id"], 2)
    assert done["messages"][1]["model"] == AMPERSAND and done["messages"][1]["cost"] == 0.01
    thread, prompt, instructions = client.fake.asked[-1]
    assert (thread, prompt) == (f"chat:{conv['id']}", "Explain COW fork")  # the session's setup is in instructions
    assert "Mode: Explain. Teach me this in three phases" in instructions and "Course: CSE 410" in instructions
    assert "### The dial: scaffold or push for rigor" in instructions and "attach_image" not in instructions
    # It asks with question cards too (they're text), but has no workspace to save to the concept map from.
    assert "### Question cards" in instructions and "school.save_concepts" not in instructions
    assert "Shaky on TLB shootdowns." in instructions
    assert f"### doc {doc_id}: Lab 3 spec (assignment, 1 pages)\n--- page 1 ---\nImplement copy-on-write fork." in instructions
    assert client.fake.calls[-1] == {"model": AMPERSAND, "history": "", "catch_up": ""}


def test_switching_models_hands_the_conversation_over(client):
    replies = iter(["A1 from Ampersand", "A2 from Claude", "A3 from Ampersand"])
    client.fake.script = lambda thread, prompt: AgentReply(text=next(replies))
    client.put("/api/agent/models", json={"tutor": AMPERSAND})
    conv = client.post("/api/conversations", json={"text": "Q1", "course_id": "cse410", "mode": "quiz"}).json()
    assert conv["model"] == AMPERSAND  # new chats start on the tutor pick
    done_after(client, conv["id"], 2)

    # Claude takes over: the session's setup goes first, with what Ampersand said.
    assert client.patch(f"/api/conversations/{conv['id']}", json={"model": CLAUDE}).json()["model"] == CLAUDE
    client.post(f"/api/conversations/{conv['id']}/messages", json={"text": "Q2"})
    done = done_after(client, conv["id"], 4)
    prompt = client.fake.asked[-1][1]
    assert prompt.startswith("[Tutoring session: Quiz me (course CSE 410)]")
    assert "Student: Q1\n\nTutor (&Tutor v0.1): A1 from Ampersand\n[End of that." in prompt and prompt.endswith("Q2")
    assert done["messages"][3]["model"] == CLAUDE

    # Back to Ampersand: it's told only what it missed.
    client.patch(f"/api/conversations/{conv['id']}", json={"model": AMPERSAND})
    client.post(f"/api/conversations/{conv['id']}/messages", json={"text": "Q3"})
    done_after(client, conv["id"], 6)
    call = client.fake.calls[-1]
    assert client.fake.asked[-1][1] == "Q3"
    assert call["catch_up"].startswith("[Since your last reply") and "Student: Q2\n\nTutor (Claude Opus 5.5): A2" in call["catch_up"]
    assert "Q1" not in call["catch_up"] and "Student: Q1" in call["history"]  # the whole story, for a new session
    assert client.patch(f"/api/conversations/{conv['id']}", json={"model": "nope/x"}).status_code == 422
    assert client.patch("/api/conversations/999", json={"model": CLAUDE}).status_code == 404


def test_pictures_go_to_a_model_that_can_see_them(client):
    client.fake.script = lambda thread, prompt: AgentReply(text="ok")
    client.put("/api/agent/models", json={"tutor": AMPERSAND})
    photo = client.post("/api/uploads", files={"file": ("work.png", png(), "image/png")}).json()
    conv = client.post("/api/conversations", json={"text": "Is this right?", "photos": [photo["id"]]}).json()
    done = done_after(client, conv["id"], 2)
    assert conv["model"] == AMPERSAND and done["messages"][1]["model"] == CLAUDE  # Ampersand can't see photos
    assert "attach_image" in client.fake.asked[-1][1]

    # So does Help from the session's canvas, which sends a snapshot of it; the session stays on Ampersand.
    canvas = client.post(f"/api/conversations/{conv['id']}/canvas").json()
    shot = client.post("/api/uploads", files={"file": ("canvas.png", png(), "image/png")}).json()
    snapshot = {"id": shot["id"], "width": shot["width"], "height": shot["height"], "note": [26, 9]}
    assert client.post(f"/api/canvases/{canvas['id']}/ask", json={"kind": "help", "snapshot": snapshot}).status_code == 202
    done = done_after(client, conv["id"], 4)
    assert done["model"] == AMPERSAND and done["messages"][3]["model"] == CLAUDE


# -- the runner's Ampersand side, against a stand-in for Ampersand's API ------------------------------------------


def sse(*payloads: dict) -> bytes:
    return "".join(f"event: {p['type']}\ndata: {json.dumps(p)}\n\n" for p in payloads).encode()


def turn(session: str, turn_id: str, *texts: str, usage: dict | None = None) -> bytes:
    usage = usage or {"input_tokens": 1_000_000, "input_tokens_details": {"cached_tokens": 500_000},
                      "output_tokens": 100_000, "output_tokens_details": {"reasoning_tokens": 0}, "total_tokens": 0}  # fmt: skip
    out = [{"type": "agent.session.turn.created", "event_id": "e1", "session_id": session, "turn_id": turn_id, "turn": {}}]
    for i, text in enumerate(texts):
        where = {"session_id": session, "turn_id": turn_id, "output_index": i, "item_id": f"item-{i}", "content_index": 0}
        out += [{"type": "agent.session.turn.output_text.delta", "event_id": "e2", **where, "delta": text[:3]},
                {"type": "agent.session.turn.output_text.done", "event_id": "e3", **where, "text": text}]  # fmt: skip
    out.append({"type": "agent.session.turn.completed", "event_id": "e4", "session_id": session, "turn_id": turn_id,
                "turn": {"status": "completed"}, "usage": usage})  # fmt: skip
    return sse({"type": "agent.session.created", "event_id": "e0", "session": {"id": session}}, *out)


class FakeAmpersand:
    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.sessions: dict[str, int] = {}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        assert request.headers["authorization"] == "Bearer amp-key" and request.headers["openai-beta"] == "agents=v1"
        path, method = request.url.path, request.method
        if path == "/v1/agents/sessions" and method == "POST":
            sid = f"sess_{len(self.sessions) + 1}"
            self.sessions[sid] = 1
            return httpx.Response(200, content=turn(sid, "turn_1", "Hello.", "What do you know?"),
                                  headers={"content-type": "text/event-stream"})  # fmt: skip
        sid = path.split("/")[4] if path.startswith("/v1/agents/sessions/") else ""
        if sid and sid not in self.sessions:
            return httpx.Response(404, json={"error": {"message": "No such session", "type": "not_found"}})
        if path.endswith("/events") and method == "GET":
            self.sessions[sid] += 1
            return httpx.Response(200, content=turn(sid, f"turn_{self.sessions[sid]}", "Follow-up answer."),
                                  headers={"content-type": "text/event-stream"})  # fmt: skip
        if path.endswith("/events") and method == "POST":
            assert request.headers.get("idempotency-key")
            return httpx.Response(202)
        if path == "/v1/account/balance":
            return httpx.Response(200, json={"account_id": "a", "promotional_micro": 0, "purchased_micro": 255_000_000,
                                             "unsettled_micro": 450_000, "available_micro": 254_550_000})  # fmt: skip
        if method == "DELETE":
            self.sessions.pop(sid, None)
            return httpx.Response(204)
        return httpx.Response(500)


@pytest.fixture
def ampersand(workspace, monkeypatch):
    fake = FakeAmpersand()
    monkeypatch.setenv("AMPERSAND_API_KEY", "amp-key")
    monkeypatch.setattr(runner, "_ampersand_balance", (0.0, {}))
    monkeypatch.setattr(runner, "_ampersand_client", lambda key: httpx.Client(
        base_url=runner.AMPERSAND_URL, transport=httpx.MockTransport(fake),
        headers={"Authorization": f"Bearer {key}", "OpenAI-Beta": "agents=v1"}))  # fmt: skip
    return fake


def test_ampersand_sessions_start_and_continue(ampersand):
    res = runner.ask_ampersand("chat:7", "Explain COW", "You tutor.", "ampersand-tutor-v0.1", "high")
    assert (res["text"], res["session"], res["provider"], res["model"]) == (
        "Hello.\n\nWhat do you know?", "sess_1", "ampersand", "ampersand-tutor-v0.1")
    # 500k fresh input at $1/M, 500k cached at $0.20/M, 100k output at $5.20/M
    assert res["cost"] == pytest.approx(0.5 + 0.1 + 0.52)
    body = json.loads(ampersand.requests[0].content)
    assert body["agent"] == {"model": "ampersand-tutor-v0.1", "instructions": "You tutor.", "reasoning": {"effort": "high"}}
    assert body["environment"] == {"type": "none"} and body["stream"] is True
    assert body["input"] == [{"role": "user", "content": [{"type": "input_text", "text": "Explain COW"}]}]
    assert json.loads(Path(runner.THREADS_PATH).read_text()) == {"ampersand:chat:7": "sess_1"}

    # A follow-up listens on the session's events, then sends the message there (with what it missed).
    res = runner.ask_ampersand("chat:7", "And then?", "You tutor.", "ampersand-tutor-v0.1", catch_up="[Since...]")
    assert res["text"] == "Follow-up answer." and res["session"] == "sess_1"
    listen, send = ampersand.requests[1:3]
    assert (listen.method, listen.url.path) == ("GET", "/v1/agents/sessions/sess_1/events")
    sent = json.loads(send.content)["events"][0]
    assert sent["type"] == "agent.session.input.message"
    assert sent["input"][0]["content"][0]["text"] == "[Since...]\n\nAnd then?"


def test_versions_create_distinct_remote_sessions_and_reset_together(ampersand):
    def ask(version):
        return runner.ask_ampersand("chat:7", "Q", "Tutor.", f"ampersand-tutor-v{version}")["session"]

    assert [ask("0.1"), ask("0.2"), ask("0.1"), ask("0.2")] == ["sess_1", "sess_2", "sess_1", "sess_2"]
    assert json.loads(ampersand.requests[1].content)["agent"]["model"] == "ampersand-tutor-v0.2"
    runner._save_thread("ampersand:chat:70", "other")
    runner.reset("chat:7")
    assert runner._threads() == {"ampersand:chat:70": "other"}
    assert not ampersand.sessions


def test_a_lost_ampersand_session_starts_over_with_the_history(ampersand):
    runner._save_thread("ampersand:chat:8", "sess_gone")
    res = runner.ask_ampersand("chat:8", "Q", "You tutor.", "ampersand-tutor-v0.1", history="Student: earlier")
    assert res["session"] == "sess_1"
    created = json.loads(ampersand.requests[-1].content)
    assert created["agent"]["instructions"].endswith("Carry on from here:\n\nStudent: earlier")
    runner.reset("chat:8")
    assert ampersand.requests[-1].method == "DELETE" and json.loads(Path(runner.THREADS_PATH).read_text()) == {}


def test_ampersand_errors_say_what_to_do(ampersand, monkeypatch):
    def refuse(status):
        def handler(request):
            return httpx.Response(status, json={"error": {"message": "nope", "type": "x"}})
        monkeypatch.setattr(runner, "_ampersand_client", lambda key: httpx.Client(
            base_url=runner.AMPERSAND_URL, transport=httpx.MockTransport(handler)))  # fmt: skip

    refuse(402)
    with pytest.raises(RuntimeError, match="out of credit"):
        runner.ask_ampersand("t", "p", "s", "ampersand-tutor-v0.1")
    refuse(401)
    with pytest.raises(RuntimeError, match="AMPERSAND_API_KEY"):
        runner.ask_ampersand("t", "p", "s", "ampersand-tutor-v0.1")
    monkeypatch.delenv("AMPERSAND_API_KEY")
    with pytest.raises(RuntimeError, match="AMPERSAND_API_KEY"):
        runner.ask_ampersand("t", "p", "s", "ampersand-tutor-v0.1")


def test_a_turn_ends_without_waiting_for_the_stream_to_close():
    def stream():  # a session's event stream stays open after the turn
        yield from turn("s1", "t2", "Done.").decode().splitlines()
        raise AssertionError("read past the end of the turn")

    assert runner._read_turn(runner._sse(stream()))["text"] == "Done."
    # The event's name can be on its `event:` line only.
    lines = ["event: agent.session.turn.completed", 'data: {"turn_id": "t"}', ""]
    assert list(runner._sse(lines)) == [{"turn_id": "t", "type": "agent.session.turn.completed"}]


def test_ampersand_credit_is_read_now_and_then(ampersand):
    assert runner.ampersand_balance() == {"available": 254.55}
    assert runner.ampersand_balance() == {"available": 254.55}
    assert sum(r.url.path == "/v1/account/balance" for r in ampersand.requests) == 1  # cached for 5 minutes


@pytest.mark.parametrize("name", ["gpt-6.2-sol", "gpt-6.3-astra"])
def test_chatgpt_answers_on_purpose_without_a_claude_key(workspace, monkeypatch, name):
    calls = []
    monkeypatch.delenv("ANTHROPIC_API_KEY")
    monkeypatch.setattr(runner.subprocess, "run", fake_prime_agent(calls))
    res = runner.ask("t", "p", "s", name, provider="openai-codex")
    assert [which(c) for c in calls] == [f"openai-codex/{name}"]
    assert (res["text"], res["provider"], res["cost"]) == (f"From {name}.", "openai-codex", 0)


def test_transcripts_leave_out_diagram_code():
    from app.models import Message

    msgs = [
        Message(role="user", status="ready", text="Show me", photos=["p1"]),
        Message(role="assistant", status="ready", model=CLAUDE, text="Here:\n```viz\n<script>big()</script>\n```\nPlay it."),
        Message(role="assistant", status="error", text="", model=CLAUDE),
    ]
    assert prompts.transcript(msgs) == (
        "Student [with 1 photo(s)]: Show me\n\nTutor (Claude Opus 5.5): Here:\n[an interactive diagram]\nPlay it."
    )
