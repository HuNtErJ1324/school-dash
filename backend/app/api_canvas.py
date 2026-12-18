"""The whiteboard a Tutor session opens beside its chat, shared with the tutor. The page owns the drawing (an
Excalidraw scene, saved as you go); asking the tutor sends a snapshot of it with the message, and the tutor's
reply says what to add to it (agent/runner.py, "The shared canvas"). Deleting the session deletes its canvas
(api_agent.py)."""

from __future__ import annotations

import asyncio
import zlib
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import func, select, update

from .agent.prompts import HELP_TEXT
from .agent.schemas import Answers, ConversationOut
from .api import SessionDep
from .api_agent import _assistant, _conversation, _photos, _require_agent
from .canvases import MAX_FILE_BYTES, CanvasFileError, file_path, list_files, save_file
from .models import Canvas, Conversation

router = APIRouter(prefix="/api/canvases")
sessions = APIRouter(prefix="/api/conversations")


class CanvasFileOut(BaseModel):
    id: str
    mime_type: str


class CanvasOut(BaseModel):
    id: int
    title: str
    course_id: str | None
    conversation_id: int | None
    created_at: datetime
    updated_at: datetime
    revision: int  # what a save of this drawing is based on (save_scene's `base`)
    blind_at: int | None  # the last revision saved without a base over a drawing (save_scene)
    scene: dict[str, Any]
    state: dict[str, Any]
    files: list[CanvasFileOut]  # fetch each from /api/canvases/<id>/files/<file id>


def _root(request: Request):
    return request.app.state.canvases_dir


def _canvas(s: SessionDep, canvas_id: int) -> Canvas:
    canvas = s.get(Canvas, canvas_id)
    if canvas is None:
        raise HTTPException(404, f"no canvas {canvas_id}")
    return canvas


def _out(request: Request, canvas: Canvas) -> CanvasOut:
    files = [CanvasFileOut(id=f.id, mime_type=f.mime_type) for f in list_files(_root(request), canvas.id)]
    return CanvasOut(
        id=canvas.id, title=canvas.title, course_id=canvas.course_id, conversation_id=canvas.conversation_id,
        created_at=canvas.created_at, updated_at=canvas.updated_at, revision=canvas.revision, blind_at=canvas.blind_at,
        scene=canvas.scene or {}, state=canvas.state or {}, files=files,
    )


@sessions.post("/{conv_id}/canvas", response_model=CanvasOut)
def session_canvas(conv_id: int, request: Request, s: SessionDep) -> Any:
    """A Tutor session's canvas, made the first time it's opened. The replies already in the session count as
    drawn, so opening it doesn't replay them."""
    conv = _conversation(s, conv_id)
    canvas = s.scalars(select(Canvas).where(Canvas.conversation_id == conv_id)).first()
    if canvas is None:
        now = _assistant(request).now()
        replies = [m.id for m in conv.messages if m.role == "assistant"]
        canvas = Canvas(title=conv.title, course_id=conv.course_id, conversation_id=conv_id, scene={},
                        state={"applied": replies}, created_at=now, updated_at=now)  # fmt: skip
        s.add(canvas)
        s.commit()
    return _out(request, canvas)


@sessions.get("/{conv_id}/canvas", response_model=CanvasOut)
def saved_session_canvas(conv_id: int, request: Request, s: SessionDep) -> Any:
    """A Tutor session's canvas as saved, without making one: 404 when it has none yet. The page fetches it ahead
    of opening the canvas, which mustn't make one for a session that never opens it."""
    if s.get(Conversation, conv_id) is None:
        raise HTTPException(404, f"no conversation {conv_id}")
    canvas = s.scalars(select(Canvas).where(Canvas.conversation_id == conv_id)).first()
    if canvas is None:
        raise HTTPException(404, "this session has no canvas yet")
    return _out(request, canvas)


class Scene(BaseModel):
    elements: list[dict[str, Any]] = Field(max_length=50_000)
    appState: dict[str, Any] = Field(default_factory=dict)  # noqa: N815 (Excalidraw's name)
    state: dict[str, Any] = Field(default_factory=dict)


MAX_SCENE_BYTES = 32 * 2**20  # a scene's JSON, unzipped; its images go up on their own (put_file)


async def _scene(request: Request) -> Scene:
    """The drawing in a save's body: JSON, gzipped or not. The page gzips it (a scene is mostly numbers, so it goes
    up at about a third of the size), and nothing else unzips request bodies, so it's done here, capped as it
    unzips: a small body can't grow into a big one."""
    encoding = request.headers.get("content-encoding", "identity").strip().lower()
    if encoding not in ("identity", "gzip"):
        raise HTTPException(415, "a scene can be sent as JSON, or JSON gzipped")
    unzip = zlib.decompressobj(16 + zlib.MAX_WBITS) if encoding == "gzip" else None  # 16+: a gzip header
    body = bytearray()
    too_big = HTTPException(413, f"a scene can be up to {MAX_SCENE_BYTES // 2**20} MB")
    try:
        async for chunk in request.stream():
            if unzip is not None:
                chunk = unzip.decompress(chunk, MAX_SCENE_BYTES + 1 - len(body))
                if unzip.unconsumed_tail:  # it stopped at the cap with more to unzip
                    raise too_big
            body += chunk
            if len(body) > MAX_SCENE_BYTES:
                raise too_big
    except zlib.error as e:
        raise HTTPException(400, f"the scene isn't valid gzip: {e}") from e
    if unzip is not None and not unzip.eof:
        raise HTTPException(400, "the scene's gzip stream ends early")
    try:
        return await asyncio.to_thread(Scene.model_validate_json, bytes(body))
    except ValidationError as e:
        raise RequestValidationError(e.errors(include_url=False), body=None) from e


@router.get("/{canvas_id}", response_model=CanvasOut)
def get_canvas(canvas_id: int, request: Request, s: SessionDep) -> Any:
    """A canvas as saved: what a page brings in when its drawing was saved elsewhere since it loaded it."""
    return _out(request, _canvas(s, canvas_id))


def _revision(s: SessionDep, canvas_id: int) -> int:
    revision = s.scalars(select(Canvas.revision).where(Canvas.id == canvas_id)).first()
    if revision is None:
        raise HTTPException(404, f"no canvas {canvas_id}")
    return revision


@router.get("/{canvas_id}/revision")
def canvas_revision(canvas_id: int, s: SessionDep) -> JSONResponse:
    """Only the drawing's revision: a page that kept the canvas mounted out of sight checks it in a few bytes before
    it shows the canvas again or draws a reply on it, and fetches the drawing only when it changed."""
    return JSONResponse({"revision": _revision(s, canvas_id)}, headers={"Cache-Control": "no-store"})


class Saved(BaseModel):
    revision: int  # the drawing's revision now: the next save's base


@router.put("/{canvas_id}/scene", response_model=Saved)
def save_scene(
    canvas_id: int, body: Annotated[Scene, Depends(_scene)], request: Request, s: SessionDep, base: int | None = None
) -> Any:
    """Save the drawing over revision `base`, the one the page loaded or last saved, and answer with the new one. If
    it was saved since (another tab or device), nothing is written: 409 with the revision it's at, and the page
    brings that in, merges it with its own and saves again. Without a base (a page from before revisions, open across
    a deploy) it saves over whatever is there, as it always did, and answers 204. Over a saved drawing, the revision
    it makes is noted as `blind_at`, and kept through the saves after it: what it lacks may be strokes it never saw,
    not ones erased, so a page whose drawing is from before it brings those back. A save with a base leaves it be."""
    scene = {"elements": body.elements, "appState": body.appState}
    while True:
        values: dict[str, Any] = {"revision": Canvas.revision + 1}
        if base is None:
            # Over the revision it's at now, so the mark can't miss a save that got in between. SQLite counts the
            # elements, so the drawing isn't read in just to see whether there is one.
            elements = func.json_array_length(Canvas.scene, "$.elements")
            found = s.execute(select(Canvas.revision, elements).where(Canvas.id == canvas_id)).first()
            if found is None:
                raise HTTPException(404, f"no canvas {canvas_id}")
            over, drawn = found
            # Revision 0 isn't "never saved": every canvas drawn before revisions is at 0 after the upgrade.
            if over > 0 or drawn:
                values["blind_at"] = Canvas.revision + 1
        else:
            over = base
        # The check and the write in one statement, so two saves over the same revision can't both get through.
        saved = s.execute(
            update(Canvas)
            .where(Canvas.id == canvas_id, Canvas.revision == over)
            .values(scene=scene, state=body.state, updated_at=_assistant(request).now(), **values)
            .returning(Canvas.revision)
            .execution_options(synchronize_session=False)
        ).scalar_one_or_none()  # fmt: skip
        if saved is not None:
            break
        if base is not None:
            current = _revision(s, canvas_id)  # 404 when there's no such canvas
            detail = "the canvas was saved elsewhere since"
            return JSONResponse({"detail": detail, "revision": current}, status_code=409)
    s.commit()
    return Response(status_code=204) if base is None else Saved(revision=saved)


@router.put("/{canvas_id}/files/{file_id}", response_model=CanvasFileOut, status_code=201)
async def put_file(canvas_id: int, file_id: str, request: Request, s: SessionDep) -> Any:
    _canvas(s, canvas_id)
    mime = request.headers.get("content-type", "").split(";")[0].strip()
    content = bytearray()
    async for chunk in request.stream():
        content += chunk
        if len(content) > MAX_FILE_BYTES:
            raise HTTPException(413, f"canvas images can be up to {MAX_FILE_BYTES // 2**20} MB")
    try:
        saved = await asyncio.to_thread(save_file, _root(request), canvas_id, file_id, mime, bytes(content))
    except CanvasFileError as e:
        raise HTTPException(422, str(e)) from e
    return CanvasFileOut(id=saved.id, mime_type=saved.mime_type)


@router.get("/{canvas_id}/files/{file_id}")
def get_file(canvas_id: int, file_id: str, request: Request) -> FileResponse:
    found = file_path(_root(request), canvas_id, file_id)
    if found is None:
        raise HTTPException(404, "no such file")
    path, mime = found
    headers = {"Cache-Control": "private, max-age=31536000, immutable"}
    if mime == "image/svg+xml":
        headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox"
    return FileResponse(path, media_type=mime, headers=headers)


class Snapshot(BaseModel):
    """The picture of the canvas sent with a message: an upload, its size, and how much of it a note takes."""

    id: str
    width: int = Field(gt=0, le=4000)
    height: int = Field(gt=0, le=4000)
    note: tuple[int, int]


class CanvasAsk(BaseModel):
    kind: Literal["help", "chat"]
    text: str = Field("", max_length=8000)
    snapshot: Snapshot | None = None
    answers: Answers | None = None  # to the question cards in one of the tutor's messages
    where: Literal["canvas", "chat"] = "canvas"  # sent from the canvas, or from the chat with the canvas closed


@router.post("/{canvas_id}/ask", response_model=ConversationOut, status_code=202)
def ask(canvas_id: int, body: CanvasAsk, request: Request, s: SessionDep) -> Any:
    """Ask the tutor from a session's canvas: press Help, or chat. It goes into the session. The chat sends here
    too, with the canvas closed, when a message carries its snapshot (an answer to a card worked on the canvas)."""
    assistant = _require_agent(request)
    canvas = _canvas(s, canvas_id)
    if canvas.conversation_id is None or s.get(Conversation, canvas.conversation_id) is None:
        raise HTTPException(409, "this canvas isn't a Tutor session's")
    text = body.text.strip() or (HELP_TEXT if body.kind == "help" and body.answers is None else "")
    if not text and body.answers is None:
        raise HTTPException(422, "say what you'd like help with")
    photos = _photos(request, [body.snapshot.id] if body.snapshot else [])
    meta: dict[str, Any] = {"kind": body.kind, "where": body.where}
    if body.snapshot:
        meta |= {"snapshot": body.snapshot.id, "size": [body.snapshot.width, body.snapshot.height],
                 "note": list(body.snapshot.note)}  # fmt: skip
    try:
        assistant.add_message(canvas.conversation_id, text, photos, meta, answers=body.answers)
    except RuntimeError as e:
        raise HTTPException(409, str(e)) from e
    except ValueError as e:
        raise HTTPException(422, str(e)) from e
    s.expire_all()
    return _conversation(s, canvas.conversation_id)
