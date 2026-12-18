"""The Docker image's start (app.serve): your config, or the demo kept in data/demo, which shares the agent's folders."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
from datetime import datetime, timedelta

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app import demo, serve
from app.agent import prompts
from app.agent.client import AgentClient
from app.config import AgentConfig, Settings
from app.db import make_engine, make_sessionmaker
from app.main import AGENT_FOLDERS, create_app
from app.models import Plan
from test_agent import FakeAgent, wait


@pytest.fixture
def started(monkeypatch, tmp_path):
    """What app.serve would run, recorded instead of served: ("app", uvicorn's options) or ("demo", args), the
    demo stopping as if by Ctrl+C."""
    calls: list[tuple[str, object]] = []
    monkeypatch.setenv("CONFIG_PATH", str(tmp_path / "config" / "config.yaml"))
    monkeypatch.setenv("DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("AGENT_URL", "http://agent:8790")
    monkeypatch.setattr(serve.uvicorn, "run", lambda app, **kw: calls.append(("app", kw)))
    monkeypatch.setattr(serve.demo, "app", lambda *args, **kw: ("demo", (args, kw)))
    monkeypatch.setattr(serve, "serve_until", lambda app, *args: calls.append(app) or False)
    return calls


def test_without_a_config_the_image_runs_the_demo_in_data_demo(started, tmp_path):
    serve.main()
    [(what, (args, kw))] = started
    data = tmp_path / "data"
    assert what == "demo" and args[0] == data / "demo" and kw == {"shared_dir": data}
    assert args[2] == "http://agent:8790"  # so the tutor works on the demo once there's a key


def test_the_demo_makes_way_once_theres_a_config(started, monkeypatch, tmp_path):
    monkeypatch.setattr(serve, "serve_until", lambda app, *args: started.append(app) or True)
    serve.main()
    assert [call[0] for call in started] == ["demo", "app"]


def test_serving_until_a_file_appears(monkeypatch, tmp_path):
    from fastapi import FastAPI

    monkeypatch.setattr(serve, "CHECK_SECONDS", 0.05)
    config = tmp_path / "config.yaml"
    threading.Timer(0.5, config.write_text, ["sources: []\n"]).start()
    assert serve.serve_until(FastAPI(), "127.0.0.1", 0, config) is True  # port 0: any free one


def test_with_a_config_the_image_runs_the_dashboard(started, tmp_path):
    (tmp_path / "config").mkdir()
    (tmp_path / "config" / "config.yaml").write_text("sources: []\n")
    serve.main()
    [(what, kw)] = started
    assert what == "app" and kw["port"] == 8000 and kw["proxy_headers"]


def test_a_kept_demo_gets_todays_plan_each_day(monkeypatch, tmp_path):
    monkeypatch.setenv("TZ", "Europe/Berlin")
    folder = tmp_path / "demo"
    config = demo.prepare(folder)
    assert "timezone: Europe/Berlin" in config.read_text() and "auto: false" in config.read_text()
    engine = make_engine(folder / "data" / "dashboard.db")
    Session = make_sessionmaker(engine)
    with Session.begin() as s:  # as if the demo was seeded yesterday
        for p in s.scalars(select(Plan)):
            p.date = (datetime.fromisoformat(p.date) - timedelta(days=1)).date().isoformat()
    demo.prepare(folder)
    with Session() as s:
        dates = sorted(s.scalars(select(Plan.date)))
    engine.dispose()
    assert len(dates) == 2 and dates[0] < dates[1]


def test_the_demo_shares_the_agents_folders_and_says_its_a_demo(tmp_path):
    folder, shared = tmp_path / "data" / "demo", tmp_path / "data"
    settings = Settings(config_path=demo.prepare(folder), data_dir=folder / "data", shared_dir=shared, demo=True,
                        docker=True, sync_on_start=True, agent_url="http://agent:8790")  # fmt: skip
    with TestClient(create_app(settings)) as c:
        meta = c.get("/api/meta").json()
        assert meta["demo"] is True
        assert meta["setup"] == {"docker": True, "config_path": "config/config.yaml", "returning": False}
        # Made for the agent's mounts, beside your own data rather than in the demo's.
        assert all((shared / name).is_dir() for name in AGENT_FOLDERS)
        assert c.app.state.uploads_dir == shared / "uploads" and c.app.state.library.root == shared / "library"
        assert c.app.state.assistant.snapshot_dir == shared / "snapshot"
        # Plans only when asked: the demo never spends on made-up courses by itself.
        assert c.app.state.assistant._loop_task is None and c.get("/api/agent").json()["next_plan_at"] is None
    # Your own database beside the demo means a config.yaml that hasn't moved to config/ yet.
    (shared / "dashboard.db").touch()
    with TestClient(create_app(settings)) as c:
        assert c.get("/api/meta").json()["setup"]["returning"] is True


def test_the_demo_on_its_own_isnt_taken_for_your_dashboard(tmp_path):
    # python -m app.demo: no folder shared with an agent, and the database in its own folder is the demo's.
    with TestClient(demo.app(tmp_path / "demo", None, None)) as c:
        meta = c.get("/api/meta").json()
        assert (tmp_path / "demo" / "data" / "dashboard.db").is_file()
        assert meta["demo"] is True and meta["setup"]["returning"] is False


def test_your_own_dashboard_isnt_a_demo(tmp_path):
    (tmp_path / "config.yaml").write_text("sources: []\n")
    settings = Settings(config_path=tmp_path / "config.yaml", data_dir=tmp_path / "data", sync_on_start=False)
    with TestClient(create_app(settings)) as c:
        meta = c.get("/api/meta").json()
        assert meta["demo"] is False and meta["setup"]["docker"] is False and not meta["setup"]["returning"]
        assert not (tmp_path / "data" / "agent-home").exists()  # no agent, no folders for one


def test_the_demos_threads_never_resume_your_own(tmp_path):
    sent: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.content))
        return httpx.Response(200, json={"text": "ok", "ops": []})

    async def ask(namespace: str) -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            client = AgentClient("http://agent:8790", AgentConfig(), http, namespace=namespace)
            await client.ask("chat:3", "hi", "system")
            await client.reset("chat:3")

    asyncio.run(ask("demo:"))
    asyncio.run(ask(""))
    assert [b["thread"] for b in sent] == ["demo:chat:3", "demo:chat:3", "chat:3", "chat:3"]


def test_the_agent_keeps_nothing_from_the_demo(tmp_path):
    # The demo shares the agent's home and workspace with your own dashboard, so every request it makes says it's
    # made up and to leave the agent's memory and notes/ alone.
    shared = tmp_path / "data"
    with TestClient(demo.app(shared / "demo", None, "http://agent:8790", shared_dir=shared)) as c:
        c.app.state.assistant.client = fake = FakeAgent()
        conv = c.post("/api/conversations", json={"text": "Why recursion?", "course_id": "demo101", "mode": "explain"})
        wait(c, f"/api/conversations/{conv.json()['id']}", lambda b: b["messages"][-1]["status"] != "running")
        c.post("/api/plans", json={})
        wait(c, "/api/plans/today", lambda b: b["pending"] is None or b["pending"]["status"] != "running")
    assert [thread.split(":")[0] for thread, _, _ in fake.asked] == ["chat", "plan"]
    assert all(system.endswith(prompts.DEMO) for _, _, system in fake.asked)
    assert "save nothing to your persistent memory and write nothing in notes/" in prompts.DEMO


def test_your_dashboard_starts_without_the_agents_notes_on_the_demo(started, monkeypatch, tmp_path, capsys):
    # Notes the agent kept on the demo's courses anyway are deleted when your own dashboard starts: after the demo
    # makes way, and on any later start. Your own courses' notes stay.
    notes = tmp_path / "data" / "agent-workspace" / "notes"
    (notes / "demo-303 labs").mkdir(parents=True)
    (notes / "demo-303 labs" / "lab3.md").write_text("Lab 3 runs long.")
    for name in ["DEMO 101.md", "demo202.md", "CSE 410.md", "how-they-work.md"]:
        (notes / name).write_text("notes")
    monkeypatch.setattr(serve, "serve_until", lambda app, *args: started.append(app) or True)
    serve.main()
    assert sorted(p.name for p in notes.iterdir()) == ["CSE 410.md", "how-they-work.md"]
    assert "Deleted the agent's notes on the demo's courses" in capsys.readouterr().out
    assert demo.forget(tmp_path / "data") == [] and demo.forget(tmp_path / "nowhere") == []


def test_an_unwritable_data_folder_says_what_to_set(started, monkeypatch, tmp_path):
    monkeypatch.setattr(serve.os, "access", lambda path, mode: False)
    with pytest.raises(SystemExit, match="PUID and PGID"):
        serve.main()
    assert started == []


def test_the_demo_still_runs_natively_in_a_throwaway_folder(monkeypatch, tmp_path):
    ran: list[tuple] = []
    monkeypatch.setattr(demo, "run", lambda *args: ran.append(args))
    monkeypatch.delenv("SCHOOL_DEMO_DATA", raising=False)
    monkeypatch.delenv("AGENT_URL", raising=False)
    monkeypatch.setenv("PORT", "18001")
    demo.main()
    [(folder, host, port, static, agent_url)] = ran
    assert folder.name == "demo" and not folder.parent.exists()  # deleted once it stops
    assert (host, port, agent_url) == ("127.0.0.1", 18001, None)
    kept = tmp_path / "kept"
    (kept / "mine").mkdir(parents=True)
    monkeypatch.setenv("SCHOOL_DEMO_DATA", str(kept))
    with pytest.raises(SystemExit, match="already holds other data"):
        demo.main()


def test_the_demo_is_in_your_time_zone(monkeypatch):
    monkeypatch.setenv("TZ", "Not/AZone")
    assert demo.zone() == "America/Los_Angeles"
    monkeypatch.setenv("TZ", "Asia/Tokyo")
    assert demo.zone() == "Asia/Tokyo"


def test_health_checks_stay_out_of_the_access_log():
    quiet = serve.QuietHealthchecks()
    record = lambda path: logging.LogRecord("uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/%s" %d',
                                            ("127.0.0.1:5000", "GET", path, "1.1", 200), None)  # fmt: skip
    assert not quiet.filter(record(serve.HEALTHCHECK))
    assert quiet.filter(record("/api/meta")) and quiet.filter(record("/api/items"))
