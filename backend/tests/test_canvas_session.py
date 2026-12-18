"""A session's canvas read without making one, saves of its drawing gzipped by the page, and saves that go only over
the revision the page has."""

from __future__ import annotations

import gzip
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from typing import Any

from sqlalchemy import text
from test_agent import client, wait  # noqa: F401

from app import api_canvas
from app.agent.client import AgentReply
from app.db import Base, make_engine, make_sessionmaker
from app.migrate import upgrade
from app.models import Canvas

STROKE = {"id": "a1", "type": "freedraw", "x": 10, "y": 20, "version": 3, "points": [[0, 0], [5, 5]]}


def session(client) -> int:
    client.fake.script = lambda thread, prompt: AgentReply(text="What have you tried?")
    conv = client.post("/api/conversations", json={"text": "HW 3 #2", "course_id": "cse410"}).json()
    wait(client, f"/api/conversations/{conv['id']}", lambda c: c["messages"][-1]["status"] != "running")
    return conv["id"]


def scene(strokes: int = 1) -> dict[str, Any]:
    elements = [{**STROKE, "id": f"a{i}", "points": [[j, j * 2] for j in range(40)]} for i in range(strokes)]
    return {"elements": elements, "appState": {"scrollX": 4, "scrollY": 8}, "state": {"applied": [], "sent": "1:x:y"}}


def put_gzipped(client, canvas_id: int, body: bytes, encoding: str = "gzip", base: int | None = None):
    headers = {"Content-Type": "application/json", "Content-Encoding": encoding}
    params = {} if base is None else {"base": base}
    return client.put(f"/api/canvases/{canvas_id}/scene", content=body, headers=headers, params=params)


def test_a_session_canvas_can_be_read_without_making_one(client):
    conv = session(client)
    url = f"/api/conversations/{conv}/canvas"
    missing = client.get(url)
    assert missing.status_code == 404 and missing.json()["detail"] == "this session has no canvas yet"
    assert client.get(f"/api/conversations/{conv}").json()["canvas_id"] is None  # reading made nothing
    assert client.get("/api/conversations/999/canvas").status_code == 404

    made = client.post(url).json()
    assert client.put(f"/api/canvases/{made['id']}/scene", json=scene()).status_code == 204
    read = client.get(url)
    assert read.status_code == 200
    assert read.json()["id"] == made["id"] and read.json()["scene"]["elements"][0]["id"] == "a0"
    assert read.json()["state"] == scene()["state"] and read.json()["files"] == []
    assert client.post(url).json() == read.json()  # the POST still gives back the same one


def test_the_drawing_can_be_saved_gzipped(client):
    conv = session(client)
    canvas = client.post(f"/api/conversations/{conv}/canvas").json()
    body = json.dumps(scene(200)).encode()
    zipped = gzip.compress(body)
    assert len(zipped) < len(body) / 3
    assert put_gzipped(client, canvas["id"], zipped).status_code == 204
    back = client.get(f"/api/conversations/{conv}/canvas", headers={"Accept-Encoding": "gzip"})
    assert back.headers["content-encoding"] == "gzip"  # and it comes back down gzipped too (main.py's ApiGZip)
    assert back.json()["scene"]["elements"] == scene(200)["elements"]

    # Plain JSON still works, and a body that isn't a scene is turned away either way.
    assert client.put(f"/api/canvases/{canvas['id']}/scene", json=scene(1)).status_code == 204
    assert len(client.get(f"/api/conversations/{conv}/canvas").json()["scene"]["elements"]) == 1
    assert put_gzipped(client, canvas["id"], gzip.compress(b'{"elements": "no"}')).status_code == 422
    assert put_gzipped(client, canvas["id"], gzip.compress(b"not json")).status_code == 422
    assert put_gzipped(client, canvas["id"], b"not gzip at all").status_code == 400
    assert put_gzipped(client, canvas["id"], zipped[: len(zipped) // 2]).status_code == 400
    assert put_gzipped(client, canvas["id"], body, encoding="br").status_code == 415
    assert put_gzipped(client, 999, zipped).status_code == 404
    assert len(client.get(f"/api/conversations/{conv}/canvas").json()["scene"]["elements"]) == 1  # none of those saved


def test_a_scene_is_capped_as_it_unzips(client, monkeypatch):
    conv = session(client)
    canvas = client.post(f"/api/conversations/{conv}/canvas").json()
    monkeypatch.setattr(api_canvas, "MAX_SCENE_BYTES", 64 * 1024)
    small = json.dumps(scene(1)).encode()
    assert put_gzipped(client, canvas["id"], gzip.compress(small)).status_code == 204
    # A few KB that unzip to megabytes are stopped at the cap, as is plain JSON over it.
    bomb = gzip.compress(b'{"elements": [], "state": {"pad": "' + b"0" * 4_000_000 + b'"}}')
    assert len(bomb) < 8 * 1024
    too_big = put_gzipped(client, canvas["id"], bomb)
    assert too_big.status_code == 413 and too_big.json()["detail"].startswith("a scene can be up to")
    plain = json.dumps(scene(400)).encode()
    assert len(plain) > 64 * 1024
    assert client.put(f"/api/canvases/{canvas['id']}/scene", content=plain,
                      headers={"Content-Type": "application/json"}).status_code == 413  # fmt: skip
    assert client.get(f"/api/conversations/{conv}/canvas").json()["scene"]["elements"][0]["id"] == "a0"


def test_a_save_goes_only_over_the_revision_the_page_has(client):
    conv = session(client)
    made = client.post(f"/api/conversations/{conv}/canvas").json()
    assert made["revision"] == 0
    url = f"/api/canvases/{made['id']}/scene"
    first = client.put(url, params={"base": 0}, json=scene(1))
    assert first.status_code == 200 and first.json() == {"revision": 1}

    # A page still on revision 0 (another tab, a phone) doesn't write over that: it hears where the drawing is now.
    stale = client.put(url, params={"base": 0}, json=scene(3))
    assert stale.status_code == 409 and stale.json()["revision"] == 1 and stale.json()["detail"]
    assert len(client.get(f"/api/canvases/{made['id']}").json()["scene"]["elements"]) == 1
    seen = client.get(f"/api/canvases/{made['id']}/revision")
    assert seen.json() == {"revision": 1} and seen.headers["cache-control"] == "no-store"

    # Gzipped the same way; the next save goes over the revision the last one answered with.
    zipped = gzip.compress(json.dumps(scene(2)).encode())
    assert put_gzipped(client, made["id"], zipped, base=1).json() == {"revision": 2}
    assert put_gzipped(client, made["id"], zipped, base=1).status_code == 409
    # Without a base (a page from before revisions, open across a deploy) it saves as it always did, and counts.
    assert client.put(url, json=scene(4)).status_code == 204
    back = client.get(f"/api/conversations/{conv}/canvas").json()
    assert back["revision"] == 3 and len(back["scene"]["elements"]) == 4
    assert client.get(f"/api/canvases/{made['id']}").json() == back
    assert client.put("/api/canvases/999/scene", json=scene()).status_code == 404

    for missing in (client.put("/api/canvases/999/scene", params={"base": 0}, json=scene()),
                    client.get("/api/canvases/999/revision"), client.get("/api/canvases/999")):  # fmt: skip
        assert missing.status_code == 404


def test_a_save_without_a_base_over_a_drawing_is_noted_through_the_saves_after_it(client):
    """What a page from before revisions saved lacks may be strokes it never saw, not ones erased: the revision it
    made is kept as blind_at, so a page whose drawing is older brings those back, even after another page saved."""
    made = client.post(f"/api/conversations/{session(client)}/canvas").json()
    url = f"/api/canvases/{made['id']}/scene"

    def read() -> dict[str, Any]:
        return client.get(f"/api/canvases/{made['id']}").json()

    assert made["blind_at"] is None
    assert client.put(url, params={"base": 0}, json=scene(3)).json() == {"revision": 1}
    assert read()["blind_at"] is None  # a save with a base went over what it had
    assert client.put(url, json=scene(2)).status_code == 204
    assert read()["blind_at"] == 2 and "blind" not in read()["scene"]
    assert client.get(f"/api/conversations/{made['conversation_id']}/canvas").json()["blind_at"] == 2
    # A page that saves over that after it doesn't make it any less so, however many times.
    assert client.put(url, params={"base": 2}, json=scene(4)).json() == {"revision": 3}
    assert client.put(url, params={"base": 3}, json=scene(1)).json() == {"revision": 4}
    assert [read()["revision"], read()["blind_at"]] == [4, 2]
    # The next save without a base is the one noted.
    assert client.put(url, json=scene(1)).status_code == 204
    assert [read()["revision"], read()["blind_at"]] == [5, 5]

    # Over a canvas never drawn on, a save without a base can't have missed a stroke.
    fresh = client.post(f"/api/conversations/{session(client)}/canvas").json()
    assert client.put(f"/api/canvases/{fresh['id']}/scene", json=scene(1)).status_code == 204
    again = client.get(f"/api/canvases/{fresh['id']}").json()
    assert again["revision"] == 1 and again["blind_at"] is None
    # A drawing saved before revisions is at revision 0 after the upgrade, and a save without a base can miss its
    # strokes just the same.
    drawn = client.post(f"/api/conversations/{session(client)}/canvas").json()
    with client.app.state.Session.begin() as s:
        s.get(Canvas, drawn["id"]).scene = {"elements": scene(2)["elements"], "appState": {}}
    assert client.get(f"/api/canvases/{drawn['id']}").json()["revision"] == 0
    assert client.put(f"/api/canvases/{drawn['id']}/scene", json=scene(1)).status_code == 204
    over = client.get(f"/api/canvases/{drawn['id']}").json()
    assert over["revision"] == 1 and over["blind_at"] == 1
    assert client.put(f"/api/canvases/{drawn['id']}/scene", params={"base": 1}, json=scene(3)).status_code == 200
    assert client.get(f"/api/canvases/{drawn['id']}").json()["blind_at"] == 1


def test_saves_over_the_same_revision_at_once_let_only_one_through(client):
    conv = session(client)
    made = client.post(f"/api/conversations/{conv}/canvas").json()
    url = f"/api/canvases/{made['id']}/scene"

    def put(strokes: int) -> int:
        return client.put(url, params={"base": 0}, json=scene(strokes)).status_code

    with ThreadPoolExecutor(8) as pool:
        codes = sorted(pool.map(put, range(1, 9)))
    assert codes == [200] + [409] * 7
    back = client.get(f"/api/canvases/{made['id']}").json()
    assert back["revision"] == 1  # one save, and the drawing is that one's, whole
    assert len(back["scene"]["elements"]) == len({e["id"] for e in back["scene"]["elements"]})


def test_erased_strokes_are_kept_as_saved_and_each_canvas_says_when_it_was_made(client):
    """A page saves what you erase as tombstones (deleted, a version up), so the erase reaches the other devices:
    they're kept as they are. SQLite gives a deleted session's canvas id to the next canvas made, so a page tells the
    two apart by session and by when each was made, which reads as the same time from the POST that made it and
    from a GET after."""
    conv = session(client)
    made = client.post(f"/api/conversations/{conv}/canvas").json()
    erased = {**STROKE, "id": "gone", "isDeleted": True, "version": 4, "updated": 1_797_271_200_123}
    body = {**scene(), "elements": [*scene()["elements"], erased]}
    assert client.put(f"/api/canvases/{made['id']}/scene", params={"base": 0}, json=body).status_code == 200
    read = client.get(f"/api/conversations/{conv}/canvas").json()
    assert read["scene"]["elements"] == body["elements"]
    assert datetime.fromisoformat(read["created_at"]) == datetime.fromisoformat(made["created_at"])

    assert client.delete(f"/api/conversations/{conv}").status_code == 204
    again = client.post(f"/api/conversations/{session(client)}/canvas").json()
    assert again["id"] == made["id"] and again["scene"] == {}
    assert datetime.fromisoformat(again["created_at"]) != datetime.fromisoformat(made["created_at"])


def test_upgrade_gives_old_canvases_a_revision(tmp_path):
    engine = make_engine(tmp_path / "old.db")
    Base.metadata.create_all(engine)
    with engine.begin() as conn:  # a database from before revisions
        conn.execute(text("ALTER TABLE canvases DROP COLUMN blind_at"))
        conn.execute(text("ALTER TABLE canvases DROP COLUMN revision"))
        conn.execute(text(
            "INSERT INTO canvases (title, scene, state, created_at, updated_at) "
            "VALUES ('HW 3', '{\"elements\": [{\"id\": \"a\"}]}', '{}', '2026-12-01', '2026-12-01')"
        ))  # fmt: skip
    upgrade(engine)
    with make_sessionmaker(engine)() as s:
        canvas = s.get(Canvas, 1)
        assert canvas.revision == 0 and canvas.blind_at is None
    engine.dispose()


def test_upgrade_keeps_a_save_without_a_base_marked_in_its_scene(tmp_path):
    """Before blind_at had a column, a save without a base was marked in the scene, till the next save wrote over
    it: the upgrade notes those at the revision they're at, and leaves a scene that isn't JSON be."""
    engine = make_engine(tmp_path / "marked.db")
    Base.metadata.create_all(engine)
    with engine.begin() as conn:
        conn.execute(text("ALTER TABLE canvases DROP COLUMN blind_at"))
        for scene_json, revision in [('{"elements": [], "blind": true}', 3), ('{"elements": []}', 4), ("not json", 5)]:
            conn.execute(text(
                "INSERT INTO canvases (title, scene, state, revision, created_at, updated_at) "
                "VALUES ('HW 3', :scene, '{}', :revision, '2026-12-01', '2026-12-01')"
            ), {"scene": scene_json, "revision": revision})  # fmt: skip
    upgrade(engine)
    upgrade(engine)  # and again, as every start does: nothing more
    with engine.connect() as conn:
        rows = conn.execute(text("SELECT revision, blind_at FROM canvases ORDER BY id")).all()
    assert [tuple(r) for r in rows] == [(3, 3), (4, None), (5, None)]
    engine.dispose()
