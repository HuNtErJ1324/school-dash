from __future__ import annotations

import importlib.util
import io
import json
import subprocess
import time as clock
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.agent import prompts, runner
from app.agent.client import AgentReply
from app.agent.context import snapshot_db
from app.agent.jobs import problem, usable
from app.config import Settings
from app.main import create_app
from app.models import Brief, Item
from app.sources.base import CourseRef, FetchResult, ItemIn
from app.sync import store_result

LA = ZoneInfo("America/Los_Angeles")


# -- the runner, inside the agent container ----------------------------------------------------


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    home, ws = tmp_path / "home", tmp_path / "workspace"
    monkeypatch.setattr(runner, "HOME", str(home))
    monkeypatch.setattr(runner, "WORKSPACE", str(ws))
    monkeypatch.setattr(runner, "THREADS_PATH", str(home / "school-threads.json"))
    monkeypatch.setattr(runner, "OUTBOX", str(ws / "outbox"))
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-key")
    monkeypatch.setenv("PRIME_AGENT_BIN", str(tmp_path / "prime-agent"))
    monkeypatch.setattr(runner, "_claude_out_until", 0.0)
    monkeypatch.setattr(runner, "_key_rejected_at", 0.0)
    (tmp_path / "prime-agent").write_text("")
    runner.prepare_workspace()
    return ws


def load_tools(ws: Path):
    spec = importlib.util.spec_from_file_location("school", ws / "school.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_workspace_has_instructions_tools_and_models(workspace):
    agents = (workspace / "AGENTS.md").read_text(encoding="utf-8")
    # Homework, labs and psets get the same help as practice material: no rules of their own anywhere.
    assert "get the same help as practice material" in agents
    assert "integrity" not in agents.lower() and "graded" not in agents.lower()
    # The web: after the library.
    assert "## The web" in agents and "The library comes first" in agents
    # Tutoring turns on the scaffold/rigor dial, with both of its failure modes spelled out.
    assert "### The dial: scaffold or push for rigor" in agents
    assert "- Over-scaffolding: you do the thinking." in agents and "- Missed rigor:" in agents
    # A gap a rigor push turns up starts from what the student knows, not a re-explanation.
    assert "- When a push for rigor turns up a gap" in agents and "don't re-teach yet" in agents
    assert "not at what they missed" in agents
    # A right answer gets a plain verdict first, not only another question.
    assert "- Say so when they get it." in agents and "did I say so plainly, then raise the bar," in agents
    # Once they've shown what they came for, a summary and no more questions.
    assert "- Stop when they've got it." in agents and "sum up and stop asking?" in agents
    # The canvas protocol a session's canvas draws from (frontend/src/canvas/annotate.ts), and no Canvas tab.
    assert "Canvas tab" not in agents and "[Canvas: Setup]" not in agents and "names a Canvas" not in agents
    assert "### The shared canvas" in agents and '"point_to": [x, y]' in agents and '{"circle": [x, y' in agents
    # More than boxed notes: marks on the work itself, bare writing and sketches, each drawn by annotate.ts.
    for action in ('{"mark": "check", "at"', '{"highlight": [x, y', '{"line": [[x, y]', '{"arrow": [[x, y]', '{"text": "',
                   '{"sketch": "<svg viewBox='):  # fmt: skip
        assert action in agents
    assert "a boxed note is one of them, not the default" in agents
    # Diagrams come unasked, in the chat or on the canvas, and Ampersand (which can't draw) isn't told to.
    assert "## Diagrams\nDraw without being asked, and make the diagram something" in agents
    assert "- Diagrams: when you explain something" in agents
    # Interactive by default (a still picture is the exception), and built to be driven on a phone as well.
    assert "Make it interactive by default" in agents and "A still picture is often all it takes" not in agents
    for way in ("Step through a process", "Vary a parameter", "Drag the geometry", "Predict, then see"):
        assert f"  - {way}:" in agents
    assert "`touch-action: none` on what they drag" in agents and "keeps its state" in agents
    # Seen whole beside the chat, without scrolling inside the frame, in the dashboard's font.
    assert "under\n  about 520 px tall" in agents and "`max-height: 340px` on an SVG" in agents
    assert "don't set a `font` or `font-family` of your own" in agents
    assert "Diagrams:" not in prompts._tutoring_guide() and "Write math in LaTeX" in prompts._tutoring_guide()
    assert (workspace / "school.py").exists() and (workspace / "notes").is_dir()
    models = json.loads(Path(runner.HOME, ".prime", "agent", "models.json").read_text())
    opus = next(m for m in models["providers"]["anthropic"]["models"] if m["id"] == "claude-opus-5-5")
    assert opus["cost"] == {"input": 4, "output": 20, "cacheRead": 0.2, "cacheWrite": 5}  # or every run looks free
    # prime-agent's own ChatGPT list is older than the menu's models, so they're added to it.
    codex = models["providers"]["openai-codex"]["models"]
    assert [m["id"] for m in codex] == ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol"]
    assert "image" in codex[0]["input"] and codex[0]["reasoning"]


def test_every_call_says_assignments_get_the_same_help():
    # The system prompt goes with every call, so resumed sessions see it too, whatever older rules they read.
    tz = ZoneInfo("America/Los_Angeles")
    system = prompts.system(datetime(2026, 11, 1, 9, tzinfo=tz), tz)
    assert "get the same help as practice material, even where earlier messages in a session say otherwise" in system
    assert "draw the diagram without being asked, and make it interactive" in system
    assert "integrity" not in system


def test_prime_agent_opens_on_opus_and_keeps_other_settings(workspace):
    settings = Path(runner.HOME, ".prime", "agent", "settings.json")
    assert json.loads(settings.read_text())["defaultModel"] == "claude-opus-5-5"
    settings.write_text(json.dumps({"theme": "dark", "defaultProvider": None, "defaultModel": None}))
    runner.prepare_workspace()
    assert json.loads(settings.read_text()) == {"theme": "dark", "defaultProvider": "anthropic", "defaultModel": "claude-opus-5-5"}


def events(*lines: dict[str, Any]) -> str:
    return "\n".join(json.dumps(e) for e in lines) + "\n"


def test_ask_parses_prime_agent_output_and_returns_saved_results(workspace, monkeypatch):
    calls = []
    tools = load_tools(workspace)

    def fake_run(cmd, **kw):
        calls.append(cmd)
        tools.save_plan("2026-10-24", "A lab day.", [{"title": "Lab 3: read the spec", "minutes": 50, "item_id": 7}])
        out = events(
            {"type": "session", "id": "sess-1"},
            {"type": "tool_execution_start"},
            {"type": "message_end", "message": {"role": "assistant", "model": "claude-opus-5-5",
                                                "content": [{"type": "text", "text": "Planned."}],
                                                "usage": {"cost": {"total": 0.42}}}},
        )  # fmt: skip
        return subprocess.CompletedProcess(cmd, 0, stdout=out, stderr="")

    monkeypatch.setattr(runner.subprocess, "run", fake_run)
    res = runner.ask("plan:2026-10-24", "Make my plan", "system", "claude-opus-5-5")
    assert (res["text"], res["session"], res["cost"], res["tool_calls"]) == ("Planned.", "sess-1", 0.42, 1)
    assert res["ops"][0]["op"] == "plan" and res["ops"][0]["tasks"][0]["item_id"] == 7
    assert calls[0][:2] == [str(Path(runner.WORKSPACE).parent / "prime-agent"), "-p"]
    assert "--resume" not in calls[0]
    assert not list((workspace / "outbox").iterdir())  # handed back once, not again

    runner.ask("plan:2026-10-24", "Make it lighter", "system", "claude-opus-5-5")
    assert calls[1][calls[1].index("--resume") + 1] == "sess-1"


def test_the_kernel_can_import_school_py(workspace, monkeypatch, tmp_path):
    # prime-agent's kernel starts in the workspace but doesn't import from there: a .pth file adds it, once the
    # kernel is set up (warm_kernel, as the runner starts) and again before each request.
    site = tmp_path / "home" / ".prime" / "agent" / "kernel-venv" / "lib" / "python3.11" / "site-packages"
    calls = []

    def fake_run(cmd, **kw):
        calls.append((cmd, kw))
        site.mkdir(parents=True)  # the bootstrap makes the venv
        return subprocess.CompletedProcess(cmd, 0, stdout="ready", stderr="")

    monkeypatch.setattr(runner.subprocess, "run", fake_run)
    runner.warm_kernel()
    [(cmd, kw)] = calls
    assert cmd[1:] == ["--prime-agent-bootstrap"] and kw["cwd"] == str(workspace)
    assert "ANTHROPIC_API_KEY" not in kw["env"] and kw["env"]["PRIME_AGENT_TELEMETRY"] == "0"
    assert (site / "school-workspace.pth").read_text().strip() == str(workspace)
    (site / "school-workspace.pth").unlink()  # a kernel made afresh
    reply = events({"type": "message_end", "message": {"role": "assistant", "content": [{"type": "text", "text": "Hi"}]}})
    monkeypatch.setattr(runner.subprocess, "run", lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0, reply, ""))
    runner.ask("chat:1", "Hi", "system", "claude-opus-5-5")
    assert (site / "school-workspace.pth").read_text().strip() == str(workspace)


def test_the_log_says_when_the_kernel_is_being_set_up(workspace, monkeypatch, tmp_path, capsys):
    # The first setup takes a minute or two, and requests sent meanwhile wait: the log brackets it.
    venv = tmp_path / "home" / ".prime" / "agent" / "kernel-venv"

    def fake_run(cmd, **kw):
        venv.mkdir(parents=True, exist_ok=True)
        return subprocess.CompletedProcess(cmd, 0, stdout="ready", stderr="")

    monkeypatch.setattr(runner.subprocess, "run", fake_run)
    runner.warm_kernel()
    first = capsys.readouterr().out
    assert "Setting up the Python kernel (the first start takes a minute or two" in first
    assert "Python kernel ready (" in first
    runner.warm_kernel()  # later starts: it's there already
    later = capsys.readouterr().out
    assert "Setting up" not in later and "Python kernel ready (" in later
    monkeypatch.setattr(runner.subprocess, "run", lambda cmd, **kw: subprocess.CompletedProcess(cmd, 1, "", "no network"))
    runner.warm_kernel()
    assert "isn't set up yet (no network)" in capsys.readouterr().out


def post(path: str, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    """The runner's HTTP handler, without a socket: (status, JSON) for a POST."""
    handler = runner._Handler.__new__(runner._Handler)
    raw = json.dumps(body).encode()
    handler.path, handler.headers, handler.rfile = path, {"Content-Length": str(len(raw))}, io.BytesIO(raw)
    sent: list[tuple[int, dict[str, Any]]] = []
    handler._json = lambda obj, status=200: sent.append((status, obj))
    handler.do_POST()
    return sent[0]


def test_the_log_has_a_line_for_each_request(workspace, monkeypatch, capsys):
    calls = []
    monkeypatch.setattr(runner.subprocess, "run", fake_prime_agent(calls))
    ask = {"thread": "chat:4", "prompt": "Hi", "system": "s", "model": "claude-opus-5-5"}
    status, body = post("/ask", ask)
    assert status == 200 and body["text"] == "From claude-opus-5-5."
    assert "Answered chat:4 with anthropic/claude-opus-5-5 in " in capsys.readouterr().out
    # Failures too, with what the dashboard shows for them.
    monkeypatch.setattr(runner.subprocess, "run", fake_prime_agent(calls, "529 Overloaded"))
    status, body = post("/ask", {**ask, "thread": "plan:2026-12-01"})
    assert status == 400 and "Overloaded" in body["error"]
    assert "Couldn't answer plan:2026-12-01: prime-agent couldn't answer: 529 Overloaded" in capsys.readouterr().out
    status, body = post("/ask", {"prompt": "no thread"})
    assert status == 500 and body["error"] == "KeyError: 'thread'"
    assert "Couldn't answer /ask: KeyError: 'thread'" in capsys.readouterr().out


UNAUTHORIZED = '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'


def test_a_rejected_key_shows_in_the_status_until_claude_takes_one(workspace, monkeypatch, capsys):
    calls = []
    monkeypatch.setattr(runner.subprocess, "run", fake_prime_agent(calls, UNAUTHORIZED))
    ask = {"thread": "chat:4", "prompt": "Hi", "system": "s", "model": "claude-opus-5-5"}
    assert not runner.key_rejected()
    status, body = post("/ask", ask)
    assert status == 400 and body["error"].startswith("Claude rejected the API key. Fix ANTHROPIC_API_KEY in .env")
    assert "Couldn't answer chat:4: Claude rejected the API key" in capsys.readouterr().out
    # /health says so, and the dashboard shows it in place of "ready" until it's fixed.
    assert runner.key_rejected()
    health = {"ok": True, "prime_agent": True, "api_key": True, "key_rejected": runner.key_rejected(), "logins": []}
    assert not usable(health) and problem(health).startswith("Claude rejected the API key. Fix ANTHROPIC_API_KEY")
    # A one-off rejection doesn't hold Claude back for good.
    monkeypatch.setattr(runner, "_key_rejected_at", clock.time() - runner.KEY_REJECTED_FOR - 1)
    assert not runner.key_rejected()
    # And an answer clears it at once.
    monkeypatch.setattr(runner, "_key_rejected_at", clock.time())
    monkeypatch.setattr(runner.subprocess, "run", fake_prime_agent(calls))
    status, body = post("/ask", ask)
    assert status == 200 and body["text"] == "From claude-opus-5-5." and not runner.key_rejected()


def test_other_failures_dont_count_as_a_rejected_key(workspace, monkeypatch):
    calls = []
    # A request id with 401 in it isn't a 401.
    monkeypatch.setattr(runner.subprocess, "run", fake_prime_agent(calls, "529 Overloaded (request req_0114012)"))
    status, body = post("/ask", {"thread": "plan:2026-12-01", "prompt": "p", "system": "s", "model": "claude-opus-5-5"})
    assert status == 400 and "Overloaded" in body["error"] and not runner.key_rejected()
    # A key without access to something isn't a key Claude turned down: it says what Claude said.
    forbidden = '403 {"type":"error","error":{"type":"permission_error","message":"Your API key lacks permission"}}'
    monkeypatch.setattr(runner.subprocess, "run", fake_prime_agent(calls, forbidden))
    status, body = post("/ask", {"thread": "chat:5", "prompt": "p", "system": "s", "model": "claude-opus-5-5"})
    assert status == 400 and "permission_error" in body["error"] and not runner.key_rejected()


def test_ask_needs_an_api_key(workspace, monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY")
    with pytest.raises(RuntimeError, match="ANTHROPIC_API_KEY"):
        runner.ask("t", "p", "s", "claude-opus-5-5")


NO_CREDIT = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."


def fake_prime_agent(calls: list[list[str]], claude_error: str | None = None):
    """Answers as whichever model it's asked for, or fails Claude's requests with `claude_error`."""

    def run(cmd, **kw):
        calls.append(cmd)
        model = cmd[cmd.index("--model") + 1]
        if claude_error and cmd[cmd.index("--provider") + 1] == "anthropic":
            message = {"role": "assistant", "model": model, "content": [], "errorMessage": claude_error}
        else:
            message = {"role": "assistant", "model": model, "content": [{"type": "text", "text": f"From {model}."}],
                       "usage": {"cost": {"total": 0.3}}}  # fmt: skip
        out = events({"type": "session", "id": "sess-1"}, {"type": "message_end", "message": message})
        return subprocess.CompletedProcess(cmd, 0, stdout=out, stderr="")

    return run


def which(cmd: list[str]) -> str:
    return cmd[cmd.index("--provider") + 1] + "/" + cmd[cmd.index("--model") + 1]


def sign_in(*providers: str) -> None:
    """What prime-agent's /login leaves behind, in the runner's home."""
    auth = Path(runner.HOME, ".prime", "agent", "auth.json")
    auth.parent.mkdir(parents=True, exist_ok=True)
    auth.write_text(json.dumps({p: {"type": "oauth"} for p in providers}))


def test_the_backup_answers_while_claude_is_out_of_credit(workspace, monkeypatch):
    calls = []
    sign_in("openai-codex")
    monkeypatch.setattr(runner.subprocess, "run", fake_prime_agent(calls, NO_CREDIT))
    res = runner.ask("chat:1", "Explain page tables.", "s", "claude-opus-5-5", backup="openai-codex/gpt-6.2-sol")
    assert [which(c) for c in calls] == ["anthropic/claude-opus-5-5", "openai-codex/gpt-6.2-sol"]
    assert (res["text"], res["model"], res["cost"]) == ("From gpt-6.2-sol.", "gpt-6.2-sol", 0)  # the subscription pays
    assert json.loads(Path(runner.THREADS_PATH).read_text()) == {"chat:1": "sess-1"}

    # For a while, straight to the backup, in the same session; then Claude again.
    runner.ask("chat:1", "And now?", "s", "claude-opus-5-5", backup="openai-codex/gpt-6.2-sol")
    assert which(calls[2]) == "openai-codex/gpt-6.2-sol" and calls[2][calls[2].index("--resume") + 1] == "sess-1"
    monkeypatch.setattr(runner, "_claude_out_until", clock.time() - 1)
    runner.ask("chat:1", "And now?", "s", "claude-opus-5-5", backup="openai-codex/gpt-6.2-sol")
    assert which(calls[3]) == "anthropic/claude-opus-5-5"


def test_other_failures_and_no_backup_dont_switch_models(workspace, monkeypatch):
    calls = []
    monkeypatch.setattr(runner.subprocess, "run", fake_prime_agent(calls, "Overloaded"))
    with pytest.raises(RuntimeError, match="Overloaded"):
        runner.ask("t", "p", "s", "claude-opus-5-5", backup="openai-codex/gpt-6.2-sol")
    monkeypatch.setattr(runner.subprocess, "run", fake_prime_agent(calls, NO_CREDIT))
    with pytest.raises(RuntimeError, match="out of credit"):
        runner.ask("t", "p", "s", "claude-opus-5-5")
    assert [which(c) for c in calls] == ["anthropic/claude-opus-5-5"] * 2


def test_without_a_claude_key_the_backup_answers(workspace, monkeypatch):
    calls = []
    monkeypatch.delenv("ANTHROPIC_API_KEY")
    monkeypatch.setattr(runner.subprocess, "run", fake_prime_agent(calls))
    sign_in("openai-codex")
    assert runner.ask("t", "p", "s", "claude-opus-5-5", backup="openai-codex/gpt-6.2-sol")["text"] == "From gpt-6.2-sol."
    assert [which(c) for c in calls] == ["openai-codex/gpt-6.2-sol"]


def test_a_backup_nobody_signed_in_to_never_stands_in(workspace, monkeypatch):
    calls = []
    monkeypatch.setattr(runner.subprocess, "run", fake_prime_agent(calls, NO_CREDIT))
    sign_in("serper")
    # Out of credit: Claude's own error, not the backup's sign-in.
    with pytest.raises(RuntimeError, match="out of credit"):
        runner.ask("t", "p", "s", "claude-opus-5-5", backup="openai-codex/gpt-6.2-sol")
    # No key at all: what to put in .env, without running prime-agent.
    monkeypatch.delenv("ANTHROPIC_API_KEY")
    with pytest.raises(RuntimeError, match="add ANTHROPIC_API_KEY to .env"):
        runner.ask("t", "p", "s", "claude-opus-5-5", backup="openai-codex/gpt-6.2-sol")
    assert [which(c) for c in calls] == ["anthropic/claude-opus-5-5"]


def test_a_backup_counts_once_it_is_signed_in():
    healthy = {"ok": True, "prime_agent": True, "api_key": False, "logins": ["serper"]}
    assert not usable(healthy, "openai-codex/gpt-6.2-sol") and "ANTHROPIC_API_KEY" in problem(healthy)
    assert usable({**healthy, "logins": ["openai-codex", "serper"]}, "openai-codex/gpt-6.2-sol")


def test_tools_validate_what_the_agent_saves(workspace):
    tools = load_tools(workspace)
    with pytest.raises(ValueError, match="YYYY-MM-DD"):
        tools.save_plan("today", "x", [{"title": "a"}])
    with pytest.raises(ValueError, match="title"):
        tools.save_plan("2026-10-24", "x", [{"minutes": 30}])
    with pytest.raises(ValueError, match="doc_id or an http"):
        tools.save_brief(3, "# Lab 3", resources=[{"title": "Spec"}])
    assert "Saved" in tools.save_brief(3, "# Lab 3", 600, [{"title": "Spec", "doc_id": 4, "pages": "2-3"}])


# -- the dashboard side, with a stand-in for the agent container --------------------------------


class FakeAgent:
    """Answers like the runner does. `script` decides what each request saves."""

    enabled = True

    def __init__(self) -> None:
        self.asked: list[tuple[str, str, str]] = []
        self.calls: list[dict[str, Any]] = []  # each ask's model, history and catch_up
        self.script: Any = lambda thread, prompt: AgentReply(text="ok")
        self.healthy = {"ok": True, "prime_agent": True, "api_key": True, "busy": False}

    async def health(self) -> dict[str, Any]:
        return self.healthy

    async def ampersand_credit(self) -> float | None:
        return 254.5 if self.healthy.get("ampersand_key") else None

    async def ask(self, thread: str, prompt: str, system: str, model: str | None = None, **kw: str) -> AgentReply:
        self.asked.append((thread, prompt, system))
        self.calls.append({"model": model, **kw})
        reply = self.script(thread, prompt)
        reply.model = reply.model or model
        return reply

    async def reset(self, thread: str) -> None:
        pass


CONFIG = """
timezone: America/Los_Angeles
courses:
  - code: CSE 410
planner:
  hours: {default: 3}
  notes: I work Tuesday evenings.
sources:
  - type: demo
"""


# What a config.yaml adds to offer every kind of model: a ChatGPT tutor, another ChatGPT model and Ampersand's tutor.
# Out of the box the menu is Claude, and the ChatGPT backup once prime-agent is signed in to it.
ALL_MODELS = """
agent:
  tutor: openai-codex/gpt-6.3-astra
  extra: [openai-codex/gpt-6.2-astra]
  ampersand: ampersand-tutor-v0.2
"""


@pytest.fixture
def client(tmp_path):
    yield from serve(tmp_path, CONFIG)


def serve(tmp_path: Path, config: str):
    """The dashboard with `config` as its config.yaml and a FakeAgent for the agent container."""
    (tmp_path / "config.yaml").write_text(config)
    settings = Settings(config_path=tmp_path / "config.yaml", data_dir=tmp_path / "data", sync_on_start=False,
                        agent_url="http://agent:8790")  # fmt: skip
    with TestClient(create_app(settings)) as c:
        fake = FakeAgent()
        c.app.state.assistant.client = fake
        now = datetime.now(timezone.utc)
        lab = ItemIn(source_id="lab3", kind="assignment", title="Lab 3", course=CourseRef(code="CSE 410"),
                     due_at=now + timedelta(days=4), status="pending", points=25)  # fmt: skip
        lecture = ItemIn(source_id="lec", kind="lecture", title="Page tables", course=CourseRef(code="CSE 410"),
                         starts_at=now)  # fmt: skip
        store_result(c.app.state.Session, "demo", FetchResult(items=[lab, lecture]), now)
        c.fake = fake
        yield c


def wait(client: TestClient, url: str, done: Any, timeout: float = 5) -> Any:
    end = clock.monotonic() + timeout
    while clock.monotonic() < end:
        body = client.get(url).json()
        if done(body):
            return body
        clock.sleep(0.02)
    raise AssertionError(f"{url} never finished: {body}")


def lab_id(client: TestClient) -> int:
    with client.app.state.Session() as s:
        return s.scalars(select(Item.id).where(Item.source_id == "lab3")).one()


def test_making_a_plan(client):
    lab = lab_id(client)

    def script(thread, prompt):
        return AgentReply(text="A lab day.", cost=0.31, model="claude-opus-5-5", ops=[
            {"op": "brief", "item_id": lab, "markdown": "## What it asks\nPage tables.", "minutes": 600, "resources": []},
            {"op": "plan", "date": "x", "summary": "Start Lab 3.", "heads_up": ["Midterm in 9 days"], "tasks": [
                {"title": "Lab 3: read the spec", "minutes": 50, "course": "CSE 410", "item_id": lab,
                 "resources": [{"title": "Lab 3 spec", "doc_id": 4, "pages": "1-3"}]},
                {"title": "Review lecture 9", "minutes": 30},
            ]},
        ])  # fmt: skip

    client.fake.script = script
    started = client.post("/api/plans", json={"note": "I only have two hours"})
    assert started.status_code == 202 and started.json()["status"] == "running"
    today = wait(client, "/api/plans/today", lambda b: b["plan"] is not None)
    plan = today["plan"]
    assert (plan["summary"], plan["note"], plan["cost"]) == ("Start Lab 3.", "I only have two hours", 0.31)
    assert [t["minutes"] for t in plan["tasks"]] == [50, 30] and plan["heads_up"] == ["Midterm in 9 days"]
    assert plan["tasks"][0]["resources"][0] == {"title": "Lab 3 spec", "doc_id": 4, "pages": "1-3", "url": None}
    assert today["pending"] is None

    thread, prompt, system = client.fake.asked[0]
    assert thread == f"plan:{plan['date']}"
    assert f"[item {lab}] CSE 410 · Lab 3 (assignment)" in prompt and "25 pts · not submitted" in prompt
    assert "For this plan specifically: I only have two hours" in prompt
    assert "about 3 hours" in prompt and "I work Tuesday evenings." in prompt
    assert "CSE 410 lecture: Page tables" in prompt
    assert "AGENTS.md" in system and prompts.DEMO not in system  # your own dashboard isn't the demo

    # The agent saw a fresh snapshot, and the brief it saved along the way is kept.
    data = client.app.state.assistant.snapshot_dir
    ctx = json.loads((data / "context.json").read_text(encoding="utf-8"))
    assert any(i["title"] == "Lab 3" and i["kind"] == "assignment" for i in ctx["items"])
    assert (data / "dashboard.db").exists()
    assert client.get(f"/api/items/{lab}/brief").json()["brief"]["minutes"] == 600

    ticked = client.patch(f"/api/plans/{plan['id']}/tasks/0", json={"done": True}).json()
    assert [t["done"] for t in ticked["tasks"]] == [True, False]

    # A re-plan that fails leaves the good plan in place and says why.
    client.fake.script = lambda thread, prompt: AgentReply(text="Sorry.")
    client.post("/api/plans", json={})
    today = wait(client, "/api/plans/today", lambda b: b["pending"] and b["pending"]["status"] == "error")
    assert today["plan"]["id"] == plan["id"]
    assert today["pending"]["error"] == "The agent finished without saving a plan."
    assert "Already done today (from earlier plans):\n- Lab 3: read the spec" in client.fake.asked[1][1]


def test_writing_a_brief(client):
    lab = lab_id(client)
    client.fake.script = lambda thread, prompt: AgentReply(text="Done.", ops=[
        {"op": "brief", "item_id": lab, "markdown": "## What it asks\n...", "minutes": 480,
         "resources": [{"title": "OSPP 8.2", "doc_id": 17, "pages": "412"}]},
    ])  # fmt: skip
    assert client.get(f"/api/items/{lab}/brief").json() == {"brief": None, "pending": None}
    assert client.post(f"/api/items/{lab}/brief").json()["status"] == "running"
    brief = wait(client, f"/api/items/{lab}/brief", lambda b: b["brief"] is not None)["brief"]
    assert (brief["title"], brief["minutes"], brief["resources"][0]["doc_id"]) == ("CSE 410 · Lab 3", 480, 17)
    assert client.fake.asked[0][0] == f"brief:{lab}"
    assert "No library document is tied to it yet" in client.fake.asked[0][1]
    assert [b["item_id"] for b in client.get("/api/briefs").json()] == [lab]
    assert client.post("/api/items/99999/brief").status_code == 404


def test_conversations(client):
    lab = lab_id(client)
    client.fake.script = lambda thread, prompt: AgentReply(text=f"Answer to: {prompt[:20]}", cost=0.05)
    conv = client.post("/api/conversations", json={"text": "What does Lab 3 want?", "item_id": lab}).json()
    done = wait(client, f"/api/conversations/{conv['id']}", lambda c: c["messages"][-1]["status"] != "running")
    assert [(m["role"], m["status"]) for m in done["messages"]] == [("user", "ready"), ("assistant", "ready")]
    assert done["messages"][1]["text"] == "Answer to: What does Lab 3 want"
    assert "(Asked from the dashboard; course CSE 410; about [item" in client.fake.asked[0][1]
    assert (done["course_id"], done["mode"]) == ("cse410", "ask")  # the item's course

    client.post(f"/api/conversations/{conv['id']}/messages", json={"text": "And part B?"})
    done = wait(client, f"/api/conversations/{conv['id']}", lambda c: len(c["messages"]) == 4 and c["messages"][-1]["status"] != "running")
    assert client.fake.asked[1][:2] == (f"chat:{conv['id']}", "And part B?")
    assert [c["title"] for c in client.get("/api/conversations").json()] == ["What does Lab 3 want?"]
    assert client.delete(f"/api/conversations/{conv['id']}").status_code == 204
    assert client.get("/api/conversations").json() == []


def test_tutoring_sessions(client):
    client.fake.script = lambda thread, prompt: AgentReply(text="Question 1: what does the TLB cache?")
    conv = client.post("/api/conversations", json={"text": "Virtual memory", "course_id": "cse410", "mode": "quiz"}).json()
    assert (conv["course_id"], conv["mode"]) == ("cse410", "quiz")
    wait(client, f"/api/conversations/{conv['id']}", lambda c: c["messages"][-1]["status"] != "running")
    first = client.fake.asked[0][1]
    assert first.startswith("[Tutoring session: Quiz me (course CSE 410)]\nQuiz me on this. Ask one question at a time")
    assert first.endswith("\n\nVirtual memory") and "graded" not in first
    # After a right answer it raises the bar; after a wrong one the student looks for the error first.
    assert "If I'm right, say so, then raise the bar" in first and "have me find my error before you explain it" in first

    # Later turns are just the student's words: the session already knows its mode.
    client.post(f"/api/conversations/{conv['id']}/messages", json={"text": "Page table entries"})
    wait(client, f"/api/conversations/{conv['id']}", lambda c: len(c["messages"]) == 4 and c["messages"][-1]["status"] != "running")
    assert client.fake.asked[1][1] == "Page table entries"
    assert [(c["mode"], c["course_id"]) for c in client.get("/api/conversations").json()] == [("quiz", "cse410")]

    assert client.post("/api/conversations", json={"text": "x", "mode": "cram"}).status_code == 422
    assert client.post("/api/conversations", json={"text": "x", "course_id": "cse999"}).status_code == 422


def test_agent_problems_show_up_on_the_job(client):
    from app.agent.client import AgentError

    def broken(thread, prompt):
        raise AgentError("Claude rejected the API key. Fix ANTHROPIC_API_KEY in .env, then run docker compose up -d.")

    client.fake.script = broken
    client.post("/api/plans", json={})
    pending = wait(client, "/api/plans/today", lambda b: b["pending"] and b["pending"]["status"] == "error")["pending"]
    assert pending["error"].startswith("Claude rejected the API key")

    # The runner remembers the rejection, so Setup and the model menus say so instead of "ready".
    client.fake.healthy = {"ok": True, "prime_agent": True, "api_key": True, "key_rejected": True}
    status = client.get("/api/agent").json()
    assert not status["ready"] and status["problem"].startswith("Claude rejected the API key. Fix ANTHROPIC_API_KEY")
    claude = next(m for m in status["models"] if m["id"] == "anthropic/claude-opus-5-5")
    assert not claude["available"] and claude["problem"] == status["problem"]

    client.fake.healthy = {"ok": True, "prime_agent": True, "api_key": False}
    status = client.get("/api/agent").json()
    assert (status["ready"], status["model"]) == (False, "anthropic/claude-opus-5-5")
    assert "ANTHROPIC_API_KEY" in status["problem"]


def test_morning_writes_briefs_then_the_plan(client):
    assistant = client.app.state.assistant
    lab = lab_id(client)
    assert assistant.briefs_wanted() == [lab]

    def script(thread, prompt):
        if thread.startswith("brief:"):
            return AgentReply(text="ok", ops=[{"op": "brief", "item_id": lab, "markdown": "brief", "resources": []}])
        return AgentReply(text="ok", ops=[{"op": "plan", "summary": "s", "tasks": [{"title": "t"}]}])

    client.fake.script = script
    client.portal.call(assistant.morning)
    assert [t for t, _, _ in client.fake.asked] == [f"brief:{lab}", f"plan:{assistant.today()}"]
    assert assistant.briefs_wanted() == []
    assert not assistant.missed_today()

    # No API key: no morning run, and nothing spent.
    client.fake.asked.clear()
    client.fake.healthy = {"ok": True, "prime_agent": True, "api_key": False}
    client.portal.call(assistant.morning)
    assert client.fake.asked == []


def test_planning_time(client):
    assistant = client.app.state.assistant
    assistant.now = lambda: datetime(2026, 10, 24, 5, 0, tzinfo=LA)
    assert assistant.next_morning() == datetime(2026, 10, 24, 6, 30, tzinfo=LA)
    assert not assistant.missed_today()
    assistant.now = lambda: datetime(2026, 10, 24, 9, 0, tzinfo=LA)
    assert assistant.next_morning() == datetime(2026, 10, 25, 6, 30, tzinfo=LA)
    assert assistant.missed_today()


def test_interrupted_jobs_are_marked_failed(client):
    assistant = client.app.state.assistant
    with client.app.state.Session.begin() as s:
        s.add(Brief(item_id=1, title="x", status="running", resources=[], created_at=datetime.now(timezone.utc)))
    assistant.recover()
    with client.app.state.Session() as s:
        assert s.scalars(select(Brief.status)).one() == "error"


def test_snapshot_is_a_consistent_copy(tmp_path):
    import sqlite3

    src = tmp_path / "live.db"
    with sqlite3.connect(src) as c:
        c.execute("PRAGMA journal_mode=WAL")
        c.execute("CREATE TABLE t (x)")
        c.execute("INSERT INTO t VALUES (1)")
    snapshot_db(src, tmp_path / "snap" / "dashboard.db")
    # Not WAL: the agent opens it from a read-only mount, where a WAL database can't be read.
    c = sqlite3.connect(f"file:{tmp_path / 'snap' / 'dashboard.db'}?mode=ro", uri=True)
    try:
        assert c.execute("PRAGMA journal_mode").fetchone() == ("delete",)
        assert c.execute("SELECT x FROM t").fetchall() == [(1,)]
    finally:
        c.close()


def test_the_app_starts_with_its_background_loops(tmp_path):
    (tmp_path / "config.yaml").write_text("sources: []\n")
    settings = Settings(config_path=tmp_path / "config.yaml", data_dir=tmp_path / "data", sync_on_start=True,
                        agent_url="http://agent:8790")  # fmt: skip
    with TestClient(create_app(settings)) as c:
        assert c.get("/api/agent").json()["enabled"] is True
        assert c.get("/api/library").json()["running"] is False


def test_page_images_for_scanned_documents(workspace):
    import pymupdf

    from app.db import make_engine, make_sessionmaker
    from app.migrate import upgrade
    from app.models import Course, Document

    files = workspace / "library" / "math208" / "canvas" / "files"
    files.mkdir(parents=True)
    scan = pymupdf.open()
    for _ in range(2):  # pages with drawing but no text, like handwritten notes
        scan.new_page().draw_rect(pymupdf.Rect(50, 50, 300, 200), color=(0, 0, 0))
    (files / "s7.5a.pdf").write_bytes(scan.tobytes())
    (files / "s7.5a.pdf.txt").write_text("# s7.5a\n\n--- page 1 ---\n\n--- page 2 ---\n", encoding="utf-8")
    (workspace / "library" / "math208" / "canvas" / "syllabus.md").write_text("# Syllabus\n", encoding="utf-8")
    engine = make_engine(workspace / "data" / "dashboard.db")
    upgrade(engine)
    now = datetime.now(timezone.utc)
    with make_sessionmaker(engine).begin() as s:
        s.add(Course(id="math208", code="MATH 208", links={}))
        s.add(Document(id=57, source="canvas", key="a", course_id="math208", title="Class Notes (s7.5a.pdf)", kind="slides",
                       path="math208/canvas/files/s7.5a.pdf", text_path="math208/canvas/files/s7.5a.pdf.txt", pages=2,
                       note="little or no text layer (scanned or image slides): open the PDF to read it",
                       fetched_at=now, updated_at=now))  # fmt: skip
        s.add(Document(id=58, source="canvas", key="b", course_id="math208", title="Syllabus", kind="syllabus",
                       text_path="math208/canvas/syllabus.md", fetched_at=now, updated_at=now))  # fmt: skip
    engine.dispose()  # checkpoints the WAL, as the dashboard's snapshot does
    tools = load_tools(workspace)

    path = tools.page_image(57, 2)
    assert path == "pages/57-p2-120.png"
    first = (workspace / path).stat().st_mtime_ns
    assert (workspace / path).read_bytes()[:8] == b"\x89PNG\r\n\x1a\n"
    assert tools.page_image(57, 2) == path and (workspace / path).stat().st_mtime_ns == first  # reused
    with pytest.raises(ValueError, match="outside this document's pages 1-2"):
        tools.page_image(57, 9)
    with pytest.raises(ValueError, match="isn't a PDF"):
        tools.page_image(58, 1)
    assert "is a scan" in tools.read(57) and "is a scan" not in tools.read(58)


def test_photos_in_tutoring_sessions(client):
    import io

    from PIL import Image

    # A phone photo taken sideways: stored 3000x2000 with "rotate 90°" in its EXIF, plus camera details.
    exif = Image.Exif()
    exif[0x0112] = 6  # orientation
    exif[0x010F] = "TestPhone"  # make
    raw = io.BytesIO()
    Image.new("RGB", (3000, 2000), "white").save(raw, "JPEG", exif=exif)
    r = client.post("/api/uploads", files={"file": ("IMG_1234.jpg", raw.getvalue(), "image/jpeg")})
    assert r.status_code == 201, r.text
    photo = r.json()
    assert photo["height"] == 1600 and photo["width"] in (1066, 1067)  # upright, long side scaled to 1600
    stored = client.get(f"/api/uploads/{photo['id']}")
    with Image.open(io.BytesIO(stored.content)) as back:
        assert back.format == "JPEG" and back.size == (photo["width"], photo["height"])
        assert not dict(back.getexif())  # no orientation, camera or location metadata kept
    assert client.post("/api/uploads", files={"file": ("notes.txt", b"hello", "text/plain")}).status_code == 422
    assert client.get("/api/uploads/not-an-id").status_code == 404

    client.fake.script = lambda thread, prompt: AgentReply(text="Your N works, but check the last inequality.")
    conv = client.post("/api/conversations", json={"text": "Is my proof right?", "course_id": "cse410", "mode": "quiz",
                                                   "photos": [photo["id"]]}).json()  # fmt: skip
    done = wait(client, f"/api/conversations/{conv['id']}", lambda c: c["messages"][-1]["status"] != "running")
    assert done["messages"][0]["photos"] == [photo["id"]] and done["messages"][1]["photos"] == []
    assert client.fake.asked[0][1].endswith(
        f'\n\n[The student attached 1 photo. Look before replying: await attach_image("uploads/{photo["id"]}.jpg")]'
    )

    client.post(f"/api/conversations/{conv['id']}/messages", json={"text": "Thanks"})
    wait(client, f"/api/conversations/{conv['id']}", lambda c: len(c["messages"]) == 4 and c["messages"][-1]["status"] != "running")
    assert client.fake.asked[1][1] == "Thanks"  # no photos, no pointer
    unknown = client.post(f"/api/conversations/{conv['id']}/messages", json={"text": "and this", "photos": ["0" * 32]})
    assert unknown.status_code == 422
    too_many = client.post(f"/api/conversations/{conv['id']}/messages", json={"text": "x", "photos": [photo["id"]] * 5})
    assert too_many.status_code == 422


def test_explain_sessions_probe_then_plan_then_teach():
    from app.agent.prompts import chat_prompt

    first = chat_prompt("Page tables", None, LA, first=True, mode="explain", course="CSE 410")
    assert first.startswith("[Tutoring session: Explain (course CSE 410)]\nTeach me this in three phases")
    # Probe from the map with quick cards, agree a roadmap, then a step at a time: predict, explain, check.
    assert "1. Probe:" in first and "Check the course's concept map" in first and "multiple-choice question cards" in first
    assert "2. Plan:" in first and "Wait for me to take it or change it." in first
    assert "3. Teach:" in first and "asking me to predict" in first and "a case you didn't walk me through" in first
    assert first.endswith("\n\nPage tables")


def png(width: int = 40, height: int = 30, color: str = "white") -> bytes:
    import io

    from PIL import Image

    out = io.BytesIO()
    Image.new("RGB", (width, height), color).save(out, "PNG")
    return out.getvalue()


def test_canvases_keep_their_drawing_and_images(client):
    client.fake.script = lambda thread, prompt: AgentReply(text="ok")
    conv = client.post("/api/conversations", json={"text": "HW 3 #2", "course_id": "cse410"}).json()
    url = f"/api/conversations/{conv['id']}/canvas"
    c = client.post(url).json()
    assert c["title"] == "HW 3 #2" and c["scene"] == {} and c["files"] == [] and c["conversation_id"] == conv["id"]

    stroke = {"id": "a1", "type": "freedraw", "x": 10, "y": 20, "points": [[0, 0], [5, 5]]}
    scene = {"elements": [stroke], "appState": {"viewBackgroundColor": "#ffffff"}, "state": {"applied": [7]}}
    assert client.put(f"/api/canvases/{c['id']}/scene", json=scene).status_code == 204
    image = png()
    r = client.put(f"/api/canvases/{c['id']}/files/f-1", content=image, headers={"Content-Type": "image/png"})
    assert r.status_code == 201 and r.json() == {"id": "f-1", "mime_type": "image/png"}
    back = client.post(url).json()
    assert back["scene"] == {"elements": [stroke], "appState": {"viewBackgroundColor": "#ffffff"}}
    assert back["state"] == {"applied": [7]} and back["files"] == [{"id": "f-1", "mime_type": "image/png"}]
    got = client.get(f"/api/canvases/{c['id']}/files/f-1")
    assert got.content == image and got.headers["content-type"] == "image/png"

    # Only images, under ids that can't climb out of the canvas's folder.
    jpeg_label = client.put(f"/api/canvases/{c['id']}/files/f-2", content=image, headers={"Content-Type": "image/jpeg"})
    assert jpeg_label.status_code == 422
    text = client.put(f"/api/canvases/{c['id']}/files/f-3", content=b"hello", headers={"Content-Type": "image/png"})
    assert text.status_code == 422
    assert client.put(f"/api/canvases/{c['id']}/files/a.b", content=image, headers={"Content-Type": "image/png"}).status_code == 422
    assert client.get(f"/api/canvases/{c['id']}/files/missing").status_code == 404
    svg = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    assert client.put(f"/api/canvases/{c['id']}/files/s", content=svg, headers={"Content-Type": "image/svg+xml"}).status_code == 201
    assert "sandbox" in client.get(f"/api/canvases/{c['id']}/files/s").headers["content-security-policy"]


def test_canvas_tab_chats_become_tutor_sessions(client):
    """The Canvas tab is gone. Its chats show up as Tutor sessions and open their canvases from there; a canvas
    that never had a chat can't be asked from."""
    from app.migrate import upgrade
    from app.models import Canvas, Conversation

    client.fake.script = lambda thread, prompt: AgentReply(text="ok")
    conv = client.post("/api/conversations", json={"text": "HW 3 problem 2", "course_id": "cse410"}).json()
    wait(client, f"/api/conversations/{conv['id']}", lambda x: x["messages"][-1]["status"] != "running")
    canvas = client.post(f"/api/conversations/{conv['id']}/canvas").json()
    now = datetime.now(timezone.utc)
    with client.app.state.Session.begin() as s:
        s.get(Conversation, conv["id"]).mode = "canvas"  # as the Canvas tab left it
        blank = Canvas(title="Blank", scene={}, state={}, created_at=now, updated_at=now)  # never asked from
        s.add(blank)
        s.flush()
        blank_id = blank.id
    upgrade(client.app.state.Session.kw["bind"])
    listed = client.get("/api/conversations").json()
    assert [(c["id"], c["mode"], c["canvas_id"]) for c in listed] == [(conv["id"], "ask", canvas["id"])]
    assert client.post(f"/api/conversations/{conv['id']}/canvas").json()["id"] == canvas["id"]
    assert client.post(f"/api/canvases/{blank_id}/ask", json={"kind": "help"}).status_code == 409
    assert client.post(f"/api/canvases/{canvas['id']}/ask", json={"kind": "setup", "text": "x"}).status_code == 422


def test_a_tutor_session_can_open_a_canvas(client):
    client.fake.script = lambda thread, prompt: AgentReply(text="What do you already know about page tables?")
    conv = client.post("/api/conversations", json={"text": "Page tables", "course_id": "cse410", "mode": "explain"}).json()
    done = wait(client, f"/api/conversations/{conv['id']}", lambda c: c["messages"][-1]["status"] != "running")
    assert done["canvas_id"] is None

    # Opening it makes the session's canvas once; replies already in the session count as drawn.
    url = f"/api/conversations/{conv['id']}/canvas"
    canvas = client.post(url).json()
    assert client.post(url).json()["id"] == canvas["id"]
    assert canvas["title"] == "Page tables" and canvas["course_id"] == "cse410" and canvas["conversation_id"] == conv["id"]
    assert canvas["state"] == {"applied": [done["messages"][1]["id"]]}
    assert client.get(f"/api/conversations/{conv['id']}").json()["canvas_id"] == canvas["id"]
    assert [c["canvas_id"] for c in client.get("/api/conversations").json()] == [canvas["id"]]

    # Help from it goes into the session, which keeps its mode; the prompt says the canvas is open.
    snap = client.post("/api/uploads", files={"file": ("canvas.png", png(600, 400), "image/png")}).json()
    snapshot = {"id": snap["id"], "width": 600, "height": 400, "note": [260, 90]}
    again = client.post(f"/api/canvases/{canvas['id']}/ask", json={"kind": "help", "snapshot": snapshot}).json()
    assert again["id"] == conv["id"] and again["mode"] == "explain"
    wait(client, f"/api/conversations/{conv['id']}", lambda c: len(c["messages"]) == 4 and c["messages"][-1]["status"] != "running")
    assert client.fake.asked[-1][1] == (
        "[Canvas: Help]\n\n[Sent with the session's canvas open beside the chat.]\n[Snapshot of the canvas, 600×400 px; "
        f'a note takes about 260×90 px of it. Look before replying: await attach_image("uploads/{snap["id"]}.jpg")]'
    )
    client.post(f"/api/canvases/{canvas['id']}/ask", json={"kind": "chat", "text": "Is this right?"})
    wait(client, f"/api/conversations/{conv['id']}", lambda c: len(c["messages"]) == 6 and c["messages"][-1]["status"] != "running")
    assert client.fake.asked[-1][1] == "Is this right?\n\n[Sent with the session's canvas open beside the chat.]\n[It's empty so far.]"

    # Deleting the session takes its canvas along.
    client.put(f"/api/canvases/{canvas['id']}/files/f", content=png(), headers={"Content-Type": "image/png"})
    assert client.delete(f"/api/conversations/{conv['id']}").status_code == 204
    assert client.get(f"/api/canvases/{canvas['id']}/files/f").status_code == 404
    assert client.put(f"/api/canvases/{canvas['id']}/scene", json={"elements": []}).status_code == 404
    assert not (client.app.state.canvases_dir / str(canvas["id"])).exists()


# -- question cards, the concept map and Practice (after LearnHarness) ------------------------------------------


def test_tools_save_and_read_the_concept_map(workspace):
    from app.db import make_engine, make_sessionmaker
    from app.migrate import upgrade
    from app.models import Concept, Course

    engine = make_engine(workspace / "data" / "dashboard.db")
    upgrade(engine)
    now = datetime.now(timezone.utc)
    with make_sessionmaker(engine).begin() as s:
        s.add(Course(id="cse410", code="CSE 410", links={}))
        s.flush()
        s.add(Concept(course_id="cse410", key="paging", title="Pages map to frames", requires=[], evidence=[],
                      status="shown", created_at=now, updated_at=now))  # fmt: skip
    engine.dispose()
    tools = load_tools(workspace)

    assert [(c["key"], c["course"], c["status"]) for c in tools.concepts("CSE 410")] == [("paging", "CSE 410", "shown")]
    assert tools.concepts("cse410") == tools.concepts()
    with pytest.raises(ValueError, match="no course"):
        tools.concepts("CSE 999")
    with pytest.raises(ValueError, match="lowercase letters"):
        tools.save_concepts("CSE 410", [{"key": "The TLB", "title": "x"}])
    with pytest.raises(ValueError, match="needs a title"):
        tools.save_concepts("CSE 410", [{"key": "tlb"}])
    with pytest.raises(ValueError, match="aren't on the map"):
        tools.save_concepts("CSE 410", [{"key": "tlb", "title": "The TLB caches translations", "requires": ["caches"]}])
    with pytest.raises(ValueError, match="status"):
        tools.save_concepts("CSE 410", [{"key": "paging", "status": "mastered"}])
    with pytest.raises(ValueError, match="confidence"):
        tools.save_concepts("CSE 410", [{"key": "paging", "evidence": {"kind": "probe", "confidence": 140}}])

    said = tools.save_concepts("cse410", [
        {"key": "tlb", "title": "The TLB caches  recent translations", "requires": ["paging", "paging", "tlb"],
         "evidence": {"kind": "probe", "correct": False, "confidence": 80, "note": "thinks it caches pages"}},
        {"key": "paging", "status": "shown"},  # already on the map: no title needed
    ])  # fmt: skip
    assert said == "Saved: 2 ideas on the cse410 map (1 new)."
    # A later call in the same request can build on what the earlier one saved, before the snapshot has it.
    assert "(1 new)" in tools.save_concepts("CSE 410", [{"key": "shootdown", "title": "Unmapping needs a TLB shootdown",
                                                         "requires": ["tlb"]}])  # fmt: skip
    ops = [json.loads(line) for f in (workspace / "outbox").iterdir() for line in f.read_text().splitlines()]
    assert ops[0]["op"] == "concepts" and ops[0]["course"] == "cse410"
    tlb = ops[0]["concepts"][0]
    assert tlb["title"] == "The TLB caches recent translations" and tlb["requires"] == ["paging"]
    assert tlb["evidence"] == [{"kind": "probe", "correct": False, "confidence": 80, "note": "thinks it caches pages"}]
    assert ops[0]["concepts"][1] == {"key": "paging", "status": "shown"}


def test_answers_to_question_cards(client):
    card = '```check\n{"question": "What does the TLB cache?", "choices": ["Pages", "Translations"]}\n```'
    client.fake.script = lambda thread, prompt: AgentReply(text=f"Quick check first.\n\n{card}")
    conv = client.post("/api/conversations", json={"text": "TLBs", "course_id": "cse410", "mode": "explain"}).json()
    done = wait(client, f"/api/conversations/{conv['id']}", lambda c: c["messages"][-1]["status"] != "running")
    asked = done["messages"][1]["id"]

    answers = {"message_id": asked, "reading": "Is the TLB per core?", "cards": [
        {"index": 0, "question": "What does the TLB cache?", "choice": 1, "answer": "Translations",
         "thinking": "It skips the page-table walk", "confidence": 70},
    ]}  # fmt: skip
    sent = client.post(f"/api/conversations/{conv['id']}/messages", json={"answers": answers})
    assert sent.status_code == 202, sent.text
    done = wait(client, f"/api/conversations/{conv['id']}", lambda c: len(c["messages"]) == 4 and c["messages"][-1]["status"] != "running")
    mine = done["messages"][2]
    assert mine["answers"]["cards"][0]["confidence"] == 70 and mine["answers"]["message_id"] == asked
    assert mine["text"] == client.fake.asked[1][1] == (
        "[My answers to your questions]\n"
        "1. What does the TLB cache?\n"
        "   Answer: (B) Translations\n"
        "   My thinking: It skips the page-table walk\n"
        "   How sure I am: 70%\n"
        "While reading I thought: Is the TLB per core?"
    )

    # Taking a roadmap, with a word typed beside it.
    road = {"message_id": done["messages"][3]["id"], "roadmap": {"accepted": True}}
    client.post(f"/api/conversations/{conv['id']}/messages", json={"answers": road, "text": "Go slowly on step 2."})
    wait(client, f"/api/conversations/{conv['id']}", lambda c: len(c["messages"]) == 6 and c["messages"][-1]["status"] != "running")
    assert client.fake.asked[2][1] == "[On your roadmap: let's go with it.]\n\nGo slowly on step 2."

    # Answers go to a message of this session's tutor, one per card, and a message says something.
    post = lambda body: client.post(f"/api/conversations/{conv['id']}/messages", json=body).status_code  # noqa: E731
    assert post({"answers": {"message_id": done["messages"][0]["id"], "roadmap": {"accepted": True}}}) == 422
    assert post({"answers": {"message_id": asked, "cards": [answers["cards"][0]] * 2}}) == 422
    assert post({"answers": {"message_id": asked, "cards": [{**answers["cards"][0], "confidence": 101}]}}) == 422
    assert post({"text": "  "}) == 422


def test_the_tutor_keeps_a_concept_map(client):
    replies = iter([
        AgentReply(text="Probe.", ops=[{"op": "concepts", "course": "cse410", "concepts": [
            {"key": "paging", "title": "Pages map to frames", "status": "shown",
             "evidence": [{"kind": "probe", "correct": True, "confidence": 90}]},
            {"key": "tlb", "title": "The TLB caches translations", "requires": ["paging"],
             "evidence": [{"kind": "probe", "correct": False, "confidence": 80, "note": "thinks it caches pages"}]},
        ]}]),
        AgentReply(text="Step 1 shown.", ops=[{"op": "concepts", "course": "cse410", "concepts": [
            {"key": "tlb", "status": "shown", "covered": "[OSPP §8.3](doc:17#page=420)",
             "evidence": [{"kind": "teach", "correct": True, "confidence": 60}, {"kind": "nonsense"}]},
        ]}]),
    ])  # fmt: skip
    client.fake.script = lambda thread, prompt: next(replies)
    conv = client.post("/api/conversations", json={"text": "TLBs", "course_id": "cse410", "mode": "explain"}).json()
    wait(client, f"/api/conversations/{conv['id']}", lambda c: c["messages"][-1]["status"] != "running")
    ideas = client.get("/api/concepts", params={"course_id": "cse410"}).json()
    assert [(c["key"], c["status"], c["requires"]) for c in ideas] == [("paging", "shown", []), ("tlb", "shaky", ["paging"])]
    assert ideas[1]["review"]["reason"] == "confident_miss"
    assert ideas[1]["evidence"][0]["confidence"] == 80 and ideas[1]["evidence"][0]["session"] == conv["id"]

    client.post(f"/api/conversations/{conv['id']}/messages", json={"text": "Next"})
    wait(client, f"/api/conversations/{conv['id']}", lambda c: len(c["messages"]) == 4 and c["messages"][-1]["status"] != "running")
    tlb = client.get("/api/concepts").json()[1]
    assert (tlb["status"], tlb["title"], tlb["covered"]) == ("shown", "The TLB caches translations", "[OSPP §8.3](doc:17#page=420)")
    assert [e["kind"] for e in tlb["evidence"]] == ["probe", "teach"]  # the one that didn't fit is dropped

    # You can overrule the tutor, or take an idea off the map (and out of what builds on it).
    assert client.patch(f"/api/concepts/{tlb['id']}", json={"status": "shaky"}).json()["status"] == "shaky"
    assert client.patch(f"/api/concepts/{tlb['id']}", json={"status": "mastered"}).status_code == 422
    paging = client.get("/api/concepts").json()[0]
    assert client.delete(f"/api/concepts/{paging['id']}").status_code == 204
    assert [(c["key"], c["requires"]) for c in client.get("/api/concepts").json()] == [("tlb", [])]
    assert client.delete(f"/api/concepts/{paging['id']}").status_code == 404
    assert client.get("/api/concepts", params={"course_id": "general"}).json() == []


def test_practice_starts_from_ideas_on_the_map(client):
    from app.models import Concept

    now = datetime.now(timezone.utc)
    with client.app.state.Session.begin() as s:
        s.add(Concept(course_id="cse410", key="tlb", title="The TLB caches translations", requires=["paging"],
                      status="shaky", evidence=[{"kind": "probe", "correct": False, "confidence": 80}],
                      created_at=now, updated_at=now))  # fmt: skip
        s.flush()
        tlb = s.scalars(select(Concept.id)).one()
    client.fake.script = lambda thread, prompt: AgentReply(text="Problem 1.")
    conv = client.post("/api/conversations", json={"text": "Practice: TLBs", "mode": "practice", "concept_ids": [tlb]}).json()
    assert (conv["mode"], conv["course_id"], conv["concept_ids"]) == ("practice", "cse410", [tlb])  # the idea's course
    wait(client, f"/api/conversations/{conv['id']}", lambda c: c["messages"][-1]["status"] != "running")
    first = client.fake.asked[0][1]
    assert first.startswith("[Tutoring session: Practice (course CSE 410)]\nGive me practice. One problem per turn")
    assert "how many ideas a problem combines" in first and "how unfamiliar its cues are" in first
    assert "No hints unless I ask" in first and "save the result to the concept map" in first
    assert ("Ideas I picked from the concept map to work on:\n- `tlb` [shaky] The TLB caches translations "
            "(builds on paging); last probe: wrong at 80% sure\n\nPractice: TLBs") in first
    assert [c["concept_ids"] for c in client.get("/api/conversations").json()] == [[tlb]]
    bad = client.post("/api/conversations", json={"text": "x", "mode": "practice", "concept_ids": [99999]})
    assert bad.status_code == 422


def test_another_model_reads_cards_as_text():
    from app.models import Message

    card = '```check\n{"question": "Which is cached?", "choices": ["Pages", "Translations"]}\n```'
    road = '```roadmap\n{"goal": "TLB misses", "steps": [{"title": "Paging"}, {"title": "The TLB"}], "at": 2}\n```'
    text = prompts.transcript([Message(role="assistant", status="ready", text=f"Check.\n{card}\n{road}", model=None)])
    assert "[Question card] Which is cached?\n  (A) Pages\n  (B) Translations" in text
    assert "[Roadmap to TLB misses, at step 2: Paging → The TLB]" in text and "```" not in text
    # A question with a code block in it is still read as one card.
    code = '```check\n{"question": "What prints?\\n```c\\nputs(\\"hi\\");\\n```", "again": true}\n```'
    text = prompts.transcript([Message(role="assistant", status="ready", text=f"Again.\n{code}\nGo.", model=None)])
    assert '[Question card] What prints?\n```c\nputs("hi");\n```' in text and text.endswith("Go.")


def test_agents_md_explains_cards_and_the_map(workspace):
    agents = (workspace / "AGENTS.md").read_text(encoding="utf-8")
    assert "### Question cards" in agents and "a fenced `check` block" in agents and "fenced `roadmap` block" in agents
    assert "Read the thinking before the answer" in agents and "A confident miss might be a slip" in agents
    assert "Include `independent` on every judged attempt" in agents
    assert "### The concept map" in agents and "`school.save_concepts(course, concepts)`" in agents
    assert "Status follows what they did, not what you taught" in agents
