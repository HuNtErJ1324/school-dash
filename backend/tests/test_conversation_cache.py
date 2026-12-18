"""A session's GET carries a weak ETag, so the page's polls and revisits get a 304 while nothing has changed."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.models import Canvas, Conversation, Message

CONFIG = """
timezone: America/Los_Angeles
courses:
  - code: CSE 410
sources:
  - type: demo
"""
NOW = datetime(2026, 12, 13, 10, tzinfo=timezone.utc)


@pytest.fixture
def client(tmp_path):
    (tmp_path / "config.yaml").write_text(CONFIG)
    settings = Settings(config_path=tmp_path / "config.yaml", data_dir=tmp_path / "data", sync_on_start=False)
    with TestClient(create_app(settings)) as c:
        yield c


def start(client: TestClient) -> int:
    """A session whose answer is still running."""
    with client.app.state.Session.begin() as s:
        conv = Conversation(title="Page tables", item_id=None, course_id="cse410", mode="practice", created_at=NOW,
                            updated_at=NOW)  # fmt: skip
        s.add(conv)
        s.flush()
        s.add(Message(conversation_id=conv.id, role="user", status="ready", text="Quiz me", created_at=NOW))
        s.add(Message(conversation_id=conv.id, role="assistant", status="running", text="", created_at=NOW))
        return conv.id


def revalidate(client: TestClient, conv_id: int, etag: str) -> int:
    return client.get(f"/api/conversations/{conv_id}", headers={"If-None-Match": etag}).status_code


def test_unchanged_session_is_not_sent_again(client):
    conv_id = start(client)
    first = client.get(f"/api/conversations/{conv_id}")
    assert first.status_code == 200 and len(first.json()["messages"]) == 2
    etag = first.headers["etag"]
    assert etag.startswith('W/"') and first.headers["cache-control"] == "private, no-cache"

    again = client.get(f"/api/conversations/{conv_id}", headers={"If-None-Match": etag})
    assert again.status_code == 304 and again.content == b""
    assert again.headers["etag"] == etag and again.headers["cache-control"] == "private, no-cache"
    # A strong copy of the same tag, or one in a list, matches too (weak comparison).
    assert revalidate(client, conv_id, etag.removeprefix("W/")) == 304
    assert revalidate(client, conv_id, f'W/"other", {etag}') == 304
    assert revalidate(client, conv_id, 'W/"other"') == 200
    assert client.get("/api/conversations/99999", headers={"If-None-Match": etag}).status_code == 404


def test_every_change_a_page_shows_changes_the_etag(client):
    conv_id = start(client)
    seen = [client.get(f"/api/conversations/{conv_id}").headers["etag"]]

    def changed() -> str:
        etag = client.get(f"/api/conversations/{conv_id}").headers["etag"]
        assert etag not in seen and revalidate(client, conv_id, seen[-1]) == 200
        seen.append(etag)
        return etag

    with client.app.state.Session.begin() as s:  # the answer lands
        answer = s.query(Message).filter_by(conversation_id=conv_id, role="assistant").one()
        answer.status, answer.text = "ready", "What does the TLB cache?"
    changed()
    with client.app.state.Session.begin() as s:  # a new message, and its answer starts
        later = NOW + timedelta(minutes=1)
        s.add(Message(conversation_id=conv_id, role="user", status="ready", text="Translations", created_at=later))
        s.add(Message(conversation_id=conv_id, role="assistant", status="running", text="", created_at=later))
        s.get(Conversation, conv_id).updated_at = later
    assert len(client.get(f"/api/conversations/{conv_id}").json()["messages"]) == 4
    changed()
    with client.app.state.Session.begin() as s:  # another model from the next message on
        s.get(Conversation, conv_id).model = "anthropic/claude-opus-5-5"
    changed()
    with client.app.state.Session.begin() as s:  # its canvas, opened the first time
        s.add(Canvas(title="Page tables", course_id="cse410", conversation_id=conv_id, created_at=NOW, updated_at=NOW))
    assert client.get(f"/api/conversations/{conv_id}").json()["canvas_id"] is not None
    changed()
    with client.app.state.Session.begin() as s:  # an idea it practises taken off the map
        s.get(Conversation, conv_id).concept_ids = [3]
    changed()
    # Nothing new since: a revalidation is a 304 again.
    assert revalidate(client, conv_id, seen[-1]) == 304


def test_the_list_carries_no_validator(client):
    start(client)
    listed = client.get("/api/conversations")
    assert listed.status_code == 200 and "etag" not in listed.headers
