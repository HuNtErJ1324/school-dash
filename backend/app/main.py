"""App factory. Run with: uvicorn app.main:create_app --factory"""

from __future__ import annotations

import logging
import mimetypes
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from zoneinfo import ZoneInfo

import httpx
from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from starlette.datastructures import Headers
from starlette.exceptions import HTTPException
from starlette.middleware.gzip import GZipMiddleware
from starlette.responses import FileResponse, Response
from starlette.staticfiles import NotModifiedResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from .agent.client import AgentClient
from .agent.jobs import Assistant
from .api import router
from .api_agent import router as agent_router
from .api_canvas import router as canvas_router
from .api_canvas import sessions as session_canvas_router
from .api_library import router as library_router
from .config import Settings, load_config
from .cookies import CookieStore
from .courses import sync_config_courses
from .db import make_engine, make_sessionmaker
from .dedupe import regroup
from .library import Library, LibrarySync, term_canvas_courses
from .migrate import upgrade
from .scheduler import Scheduler
from .sources import build_sources, cookie_logins
from .sources.base import SourceContext
from .sync import run_source

USER_AGENT = "school-dashboard/0.1 (personal, self-hosted)"
mimetypes.add_type("font/woff2", ".woff2")  # the canvas's fonts; slim images and Windows don't know it

# What the build (precompress in vite.config.ts) writes beside each text file, best first.
ENCODINGS = (("br", ".br"), ("gzip", ".gz"))
IMMUTABLE = "public, max-age=31536000, immutable"  # /assets/: every name there carries a hash of the content
REVALIDATE = "no-cache"  # index.html: asked for every time, so a deploy shows at once
# The canvas's fonts, the diagrams' libraries, the icon: their names stay the same until a package changes them.
STABLE = "public, max-age=604800, stale-while-revalidate=2592000"
# What the agent container mounts (docker-compose.yml): its home and workspace, and read-only, the database snapshot,
# the course library and the photos attached to messages.
AGENT_FOLDERS = ("agent-home", "agent-workspace", "snapshot", "library", "uploads")


def accepted_encodings(scope: Scope) -> set[str]:
    """The content codings a request takes (one it gives q=0, it refuses)."""
    accepted: set[str] = set()
    for part in Headers(scope=scope).get("accept-encoding", "").lower().split(","):
        name, *params = (p.strip() for p in part.split(";"))
        q = next((p[2:] for p in params if p.startswith("q=")), "1")
        if q.replace(".", "", 1).isdigit() and float(q) > 0:
            accepted.add(name)
    return accepted


class WebApp(StaticFiles):
    """The built UI. Page addresses it has no file for (/tutor, /tutor/12) get index.html, and the
    page routes itself; missing files and API paths stay 404s.

    Text files go out as the brotli or gzip copies the build made. Vite's hashed /assets/ may be cached for good,
    the page only after asking again (a 304 when unchanged), so a load after a deploy never runs an old page whose
    chunks are gone, and the rest for a week.

    /viz/ holds the libraries the agent's diagrams load. A diagram runs in a frame with no origin of its own,
    so its module scripts and fonts are cross-origin requests, which need the CORS header."""

    async def get_response(self, path: str, scope: Scope) -> Response:
        parts = path.replace("\\", "/").strip("/").split("/")  # StaticFiles hands over an OS path
        try:
            response = await super().get_response(path, scope)
        except HTTPException as e:
            if e.status_code != 404 or parts[0] == "api" or "." in parts[-1]:
                raise
            response = await super().get_response("index.html", scope)
            parts = ["index.html"]
        if parts[0] == "viz":
            response.headers["Access-Control-Allow-Origin"] = "*"
        response.headers["Cache-Control"] = (
            IMMUTABLE if parts[0] == "assets" else REVALIDATE if parts[-1] in (".", "index.html") else STABLE
        )
        return response

    def file_response(
        self, full_path: str | os.PathLike[str], stat_result: os.stat_result, scope: Scope, status_code: int = 200
    ) -> Response:
        accepted = accepted_encodings(scope)
        response: Response | None = None
        varies = False
        for encoding, suffix in ENCODINGS:
            encoded = f"{os.fspath(full_path)}{suffix}"
            try:
                encoded_stat = os.stat(encoded)
            except OSError:
                continue
            if encoded_stat.st_mtime < stat_result.st_mtime:
                continue  # left over from an older build: never send it for this file
            varies = True
            if encoding in accepted:
                # Each copy has its own size and time, so its own ETag: a cached br copy never answers a gzip request.
                media_type = mimetypes.guess_type(os.fspath(full_path))[0] or "application/octet-stream"
                response = FileResponse(encoded, status_code, media_type=media_type, stat_result=encoded_stat)
                response.headers["Content-Encoding"] = encoding
                break
        if response is None:
            response = FileResponse(full_path, status_code, stat_result=stat_result)
        if varies:
            response.headers["Vary"] = "Accept-Encoding"
        if self.is_not_modified(response.headers, Headers(scope=scope)):
            return NotModifiedResponse(response.headers)
        return response


def sends_file(path: str) -> bool:
    """Whether an API address answers with a file: a photo (/api/uploads/<id>), a canvas image
    (/api/canvases/<id>/files/<id>) or a library document (/api/library/<id>/file). test_webapp.py checks it
    against every route that returns a FileResponse, so a new one has to be added here."""
    return path.startswith("/api/uploads/") or "/files/" in path or path.endswith("/file")


class ApiGZip(GZipMiddleware):
    """Gzips the API's answers, which are JSON and text: a long chat's 140 KB goes out as about 30 KB, for about
    2 ms. Files it sends go out as they are, so a PDF keeps its length and byte ranges; the built UI comes
    compressed from the build (WebApp). Level 6 rather than 9: nearly as small for half the CPU, which matters
    when the board's 16 requests at once share one process."""

    def __init__(self, app: ASGIApp) -> None:
        super().__init__(app, minimum_size=1024, compresslevel=6)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        path: str = scope.get("path", "")
        if scope["type"] == "http" and path.startswith("/api/") and not sends_file(path):
            await super().__call__(scope, receive, send)
        else:
            await self.app(scope, receive, send)


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    # httpx logs every request URL at INFO, and feed URLs carry secrets.
    logging.getLogger("httpx").setLevel(logging.WARNING)

    shared = settings.shared

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        config = load_config(settings.config_path)
        if settings.agent_url:
            # The agent container's folders, made here so they're yours: Docker would make missing ones as root.
            for name in AGENT_FOLDERS:
                (shared / name).mkdir(parents=True, exist_ok=True)
        engine = make_engine(settings.data_dir / "dashboard.db")
        upgrade(engine)
        Session = make_sessionmaker(engine)
        cookies = CookieStore(settings.data_dir / "cookies.json")
        sources, problems = build_sources(config.sources, cookies.pasted)
        live = [s.name for s in sources] + [p.name for p in problems]
        sync_config_courses(Session, config.courses, live)
        with Session.begin() as s:
            regroup(s)
        for p in problems:
            logging.getLogger(__name__).warning("source %s not started: %s", p.name, p.error)

        async with httpx.AsyncClient(timeout=30, follow_redirects=True, headers={"User-Agent": USER_AGENT}) as http:
            ctx = SourceContext(tz=ZoneInfo(config.timezone), http=http)
            scheduler = Scheduler(sources, lambda source: run_source(source, ctx, Session, live))
            canvas = next((s.config for s in sources if s.type == "canvas"), None)
            library = Library(shared / "library", Session)
            library_sync = LibrarySync(library, config, http, Session, canvas, lambda: term_canvas_courses(Session, live))
            assistant = Assistant(
                AgentClient(settings.agent_url, config.agent, http, namespace="demo:" if settings.demo else ""),
                Session, config, db_path=settings.data_dir / "dashboard.db", snapshot_dir=shared / "snapshot",
                configured=lambda: live, shared_dir=shared, demo=settings.demo,
            )  # fmt: skip
            app.state.settings = settings
            app.state.config = config
            app.state.Session = Session
            app.state.scheduler = scheduler
            app.state.problems = problems
            app.state.source_ctx = ctx
            app.state.cookies = cookies
            app.state.logins = cookie_logins(config.sources)
            app.state.library = library
            app.state.library_sync = library_sync
            app.state.assistant = assistant
            app.state.background = set()
            app.state.uploads_dir = shared / "uploads"
            app.state.canvases_dir = settings.data_dir / "canvases"
            if settings.sync_on_start:
                scheduler.start()
                library_sync.start()
                assistant.start()
            else:
                assistant.recover()
            try:
                yield
            finally:
                await assistant.stop()
                await library_sync.stop()
                await scheduler.stop()
        engine.dispose()

    app = FastAPI(title="School dashboard", lifespan=lifespan)
    app.add_middleware(ApiGZip)
    app.include_router(router)
    app.include_router(agent_router)
    app.include_router(canvas_router)
    app.include_router(session_canvas_router)
    app.include_router(library_router)
    if settings.static_dir and settings.static_dir.is_dir():
        app.mount("/", WebApp(directory=settings.static_dir, html=True), name="web")
    return app
