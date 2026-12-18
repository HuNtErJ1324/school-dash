"""What goes over the wire: the build's brotli and gzip copies, how long each file may be cached, and gzip for the
API's JSON but never for the files it sends."""

from __future__ import annotations

import gzip
import inspect
import io
import json
import os
import re
import typing
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pymupdf
import pytest
from fastapi import FastAPI
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from starlette.responses import FileResponse

from app.canvases import save_file
from app.config import Settings
from app.main import IMMUTABLE, REVALIDATE, STABLE, create_app, sends_file

BR = {"Accept-Encoding": "gzip, deflate, br, zstd"}  # what browsers send over HTTPS
GZIP = {"Accept-Encoding": "gzip, deflate"}
IDENTITY = {"Accept-Encoding": "identity"}
JS = b"export const answer = () => 42;\n" * 2000
APP_JS = "/assets/index-Bx9kQ2aZ.js"


def built(path: Path, raw: bytes, br: bytes | None = None, gz: bool = True) -> None:
    """A file as the build leaves it: the file, then its compressed copies (a second later, as precompress writes
    them after the bundle). The brotli copy's bytes only need to differ; nothing here decodes them."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(raw)
    when = path.stat().st_mtime
    for suffix, content in ((".br", br), (".gz", gzip.compress(raw, mtime=0) if gz else None)):
        if content is not None:
            path.with_name(path.name + suffix).write_bytes(content)
            os.utime(path.with_name(path.name + suffix), (when + 1, when + 1))


@pytest.fixture
def client(tmp_path) -> Iterator[TestClient]:
    web = tmp_path / "web"
    built(web / "index.html", b"<!doctype html><div id=root></div>" + b" " * 2000, br=b"br:index")
    built(web / APP_JS[1:], JS, br=b"br:js")
    built(web / "assets" / "CommitMonoNF-Regular-BM5MxQil.woff2", b"\0" * 3000, gz=False)  # fonts get no copies
    built(web / "assets" / "plain-C1a2b3c4.css", b"a { color: red }\n" * 500, gz=False)
    built(web / "viz" / "d3.js", JS, br=b"br:d3")
    built(web / "excalidraw" / "fonts" / "Virgil" / "Virgil-Regular.woff2", b"\0" * 3000, gz=False)
    built(web / "icon.svg", b"<svg xmlns='http://www.w3.org/2000/svg'/>", gz=False)  # under 1 KB
    (tmp_path / "config.yaml").write_text("courses:\n  - code: CSE 410\nsources:\n  - type: demo\n", encoding="utf-8")
    settings = Settings(config_path=tmp_path / "config.yaml", data_dir=tmp_path / "data", static_dir=web,
                        sync_on_start=False)  # fmt: skip
    with TestClient(create_app(settings)) as c:
        yield c


def raw(client: TestClient, url: str, headers: dict[str, str]) -> tuple[Any, bytes]:
    """The response and its body as sent, before the client undoes any Content-Encoding."""
    with client.stream("GET", url, headers=headers) as r:
        return r, b"".join(r.iter_raw())


def test_text_files_go_out_as_the_builds_copies(client, tmp_path):
    copies = {}
    sends = ((BR, "br", b"br:js"), (GZIP, "gzip", gzip.compress(JS, mtime=0)), (IDENTITY, None, JS))
    for accept, encoding, body in sends:
        r, sent = raw(client, APP_JS, accept)
        assert r.status_code == 200
        assert r.headers.get("content-encoding") == encoding
        assert sent == body and r.headers["content-length"] == str(len(body))
        assert "javascript" in r.headers["content-type"]  # the original's type, not the copy's
        assert r.headers["vary"] == "Accept-Encoding"
        copies[encoding] = r.headers["etag"]
    assert len(set(copies.values())) == 3  # a cached br copy can't answer a request that takes only gzip

    # A refused coding isn't sent, whatever its order.
    assert raw(client, APP_JS, {"Accept-Encoding": "br;q=0, gzip"})[0].headers["content-encoding"] == "gzip"
    assert "content-encoding" not in raw(client, APP_JS, {"Accept-Encoding": "gzip;q=0"})[0].headers

    # Files with no copies (fonts, images) go out as they are, with no Vary.
    r, _ = raw(client, "/assets/CommitMonoNF-Regular-BM5MxQil.woff2", BR)
    assert r.headers["content-type"] == "font/woff2"
    assert "content-encoding" not in r.headers and "vary" not in r.headers

    # A copy older than its file is left over from another build, and never sent.
    js = tmp_path / "web" / APP_JS[1:]
    os.utime(js.with_name(js.name + ".br"), (js.stat().st_mtime - 60, js.stat().st_mtime - 60))
    assert raw(client, APP_JS, BR)[0].headers["content-encoding"] == "gzip"


def test_each_copy_has_its_own_304(client):
    etag = client.get(APP_JS, headers=BR).headers["etag"]
    r = client.get(APP_JS, headers={**BR, "If-None-Match": etag})
    assert r.status_code == 304
    assert (r.headers["cache-control"], r.headers["vary"]) == (IMMUTABLE, "Accept-Encoding")
    assert client.get(APP_JS, headers={**IDENTITY, "If-None-Match": etag}).status_code == 200


def test_head_answers_like_get(client):
    r = client.head(APP_JS, headers=BR)
    assert r.status_code == 200 and r.content == b""
    assert (r.headers["content-encoding"], r.headers["content-length"]) == ("br", str(len(b"br:js")))


def test_how_long_each_file_may_be_cached(client):
    assert client.get(APP_JS, headers=BR).headers["cache-control"] == IMMUTABLE
    for page in ("/", "/index.html", "/tutor", "/tutor/41", "/tutor/41/canvas"):
        r = client.get(page, headers=BR)
        assert r.status_code == 200 and r.headers["content-type"].startswith("text/html"), page
        assert r.headers["cache-control"] == REVALIDATE, page
        assert r.headers["content-encoding"] == "br", page
    etag = client.get("/tutor/41", headers=BR).headers["etag"]
    r = client.get("/tutor/41", headers={**BR, "If-None-Match": etag})
    assert (r.status_code, r.headers["cache-control"]) == (304, REVALIDATE)
    for stable in ("/excalidraw/fonts/Virgil/Virgil-Regular.woff2", "/viz/d3.js", "/icon.svg"):
        assert client.get(stable, headers=BR).headers["cache-control"] == STABLE, stable


def test_missing_files_stay_404s(client):
    for missing in ("/assets/missing.js", "/viz/missing.js", "/api/nothing-here", "/icon.png"):
        r = client.get(missing, headers=BR)
        assert r.status_code == 404, missing
        assert "cache-control" not in r.headers, missing


def test_diagram_libraries_answer_cross_origin_compressed(client):
    r, sent = raw(client, "/viz/d3.js", {**BR, "Origin": "null"})
    assert (r.headers["access-control-allow-origin"], r.headers["content-encoding"], sent) == ("*", "br", b"br:d3")
    assert "access-control-allow-origin" not in client.get(APP_JS, headers=BR).headers


def test_the_built_ui_is_never_compressed_on_the_fly(client):
    """Only the API's answers are gzipped as they go; a UI file without a copy goes out as it is."""
    r, sent = raw(client, "/assets/plain-C1a2b3c4.css", GZIP)
    assert "content-encoding" not in r.headers and len(sent) == len(b"a { color: red }\n" * 500)


def test_api_json_is_gzipped(client):
    assert client.post("/api/sync").status_code == 200
    r, sent = raw(client, "/api/items", GZIP)
    assert r.headers["content-encoding"] == "gzip" and r.headers["vary"] == "Accept-Encoding"
    items = json.loads(gzip.decompress(sent))
    assert items and len(sent) < len(json.dumps(items)) / 3
    assert r.headers["content-length"] == str(len(sent))

    r, sent = raw(client, "/api/items", IDENTITY)
    assert "content-encoding" not in r.headers and json.loads(sent) == items
    r, _ = raw(client, "/api/meta", GZIP)  # under 1 KB: not worth it
    assert r.status_code == 200 and "content-encoding" not in r.headers


def test_api_answers_are_never_reused_without_asking(client):
    """A running answer is polled every 2.5 s, and a browser may reuse a response with a validator by itself
    unless it says no-cache."""
    for url in ("/api/items", "/api/conversations", "/api/meta", "/api/agent"):
        headers = client.get(url, headers=GZIP).headers
        if {"etag", "last-modified"} & set(headers):
            assert "no-cache" in headers.get("cache-control", ""), url


def api_routes(app: FastAPI) -> list[Any]:
    """Every API route, with its full path. FastAPI 0.16x keeps included routers nested in app.routes."""
    try:
        from fastapi.routing import iter_route_contexts
    except ImportError:  # older FastAPI: app.routes is already flat
        return [r for r in app.routes if isinstance(r, APIRoute)]
    return [r for r in iter_route_contexts(app.routes) if isinstance(r.original_route, APIRoute)]


def answers_with_a_file(route: Any) -> bool:
    """By its return type, its response class, or a FileResponse made in its body."""
    response_class = getattr(route.response_class, "value", route.response_class)  # DefaultPlaceholder
    try:
        returns = typing.get_type_hints(route.endpoint).get("return")
    except Exception:
        returns = None
    return any(
        (
            inspect.isclass(returns) and issubclass(returns, FileResponse),
            inspect.isclass(response_class) and issubclass(response_class, FileResponse),
            "FileResponse(" in inspect.getsource(route.endpoint),
        )
    )


def test_no_file_the_api_sends_is_gzipped(client):
    """A route that answers with a file must match sends_file (main.py), or ApiGZip would compress it on the way
    out: a PDF would lose its Content-Length and its byte ranges. Adding a file route means adding it there."""
    routes = api_routes(client.app)
    files = [r for r in routes if answers_with_a_file(r)]
    assert {r.endpoint.__name__ for r in files} >= {"get_photo", "get_file", "file"}
    for route in routes:
        example = re.sub(r"\{[^}]+\}", "7", route.path)
        if route in files:
            assert sends_file(example), f"{route.path} sends a file: add it to sends_file in main.py"
        elif "GET" in route.methods:
            assert not sends_file(example), f"{route.path} answers with JSON but sends_file keeps it uncompressed"


def test_files_go_out_as_they_are(client):
    # A library PDF keeps its length and its byte ranges, which the browser's viewer loads it with.
    from PIL import Image

    scan = io.BytesIO()
    Image.frombytes("L", (300, 300), os.urandom(300 * 300)).save(scan, "PNG")
    book = pymupdf.open()
    page = book.new_page()
    page.insert_text((72, 72), "Chapter 8: Address translation")
    page.insert_image(pymupdf.Rect(72, 100, 372, 400), stream=scan.getvalue())
    pdf = book.tobytes()
    assert len(pdf) > 64 * 1024  # more than one chunk, which ApiGZip would have streamed without a length
    doc = client.post("/api/library/upload", files={"file": ("ospp.pdf", pdf, "application/pdf")},
                      data={"course_id": "cse410", "kind": "textbook", "title": "OSPP"}).json()  # fmt: skip
    r, sent = raw(client, f"/api/library/{doc['id']}/file", GZIP)
    assert "content-encoding" not in r.headers and sent == pdf
    assert (r.headers["content-length"], r.headers["accept-ranges"]) == (str(len(pdf)), "bytes")
    r = client.get(f"/api/library/{doc['id']}/file", headers={**GZIP, "Range": "bytes=0-99"})
    assert (r.status_code, r.content, r.headers.get("content-encoding")) == (206, pdf[:100], None)

    # A canvas's SVG: a text type that GZipMiddleware would otherwise compress.
    svg = b"<svg xmlns='http://www.w3.org/2000/svg'>" + b"<rect width='1' height='1'/>" * 200 + b"</svg>"
    save_file(client.app.state.canvases_dir, 3, "sketch", "image/svg+xml", svg)
    r, sent = raw(client, "/api/canvases/3/files/sketch", GZIP)
    assert "content-encoding" not in r.headers and sent == svg and r.headers["content-length"] == str(len(svg))

    # A photo.
    jpeg = io.BytesIO()
    Image.new("RGB", (400, 300), "white").save(jpeg, "JPEG")
    photo = client.post("/api/uploads", files={"file": ("work.jpg", jpeg.getvalue(), "image/jpeg")}).json()
    r, sent = raw(client, f"/api/uploads/{photo['id']}", GZIP)
    assert "content-encoding" not in r.headers and r.headers["content-length"] == str(len(sent))
