"""The whiteboard a Tutor session opens beside its chat, shared with the tutor. The page owns the drawing (an
Excalidraw scene, saved as you go); asking the tutor sends a snapshot of it with the message, and the tutor's
reply says what to add to it (agent/runner.py, "The shared canvas"). Deleting the session deletes its canvas
(api_agent.py)."""

from __future__ import annotations

import asyncio
from datetime import datetime
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy import select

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
        created_at=canvas.created_at, updated_at=canvas.updated_at, scene=canvas.scene or {}, state=canvas.state or {},
        files=files,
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


class Scene(BaseModel):
    elements: list[dict[str, Any]] = Field(max_length=50_000)
    appState: dict[str, Any] = Field(default_factory=dict)  # noqa: N815 (Excalidraw's name)
    state: dict[str, Any] = Field(default_factory=dict)


@router.put("/{canvas_id}/scene", status_code=204)
def save_scene(canvas_id: int, body: Scene, request: Request, s: SessionDep) -> None:
    canvas = _canvas(s, canvas_id)
    canvas.scene = {"elements": body.elements, "appState": body.appState}
    canvas.state = body.state
    canvas.updated_at = _assistant(request).now()
    s.commit()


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


@router.post("/{canvas_id}/ask", response_model=ConversationOut, status_code=202)
def ask(canvas_id: int, body: CanvasAsk, request: Request, s: SessionDep) -> Any:
    """Ask the tutor from a session's canvas: press Help, or chat. It goes into the session."""
    assistant = _require_agent(request)
    canvas = _canvas(s, canvas_id)
    if canvas.conversation_id is None or s.get(Conversation, canvas.conversation_id) is None:
        raise HTTPException(409, "this canvas isn't a Tutor session's")
    text = body.text.strip() or (HELP_TEXT if body.kind == "help" and body.answers is None else "")
    if not text and body.answers is None:
        raise HTTPException(422, "say what you'd like help with")
    photos = _photos(request, [body.snapshot.id] if body.snapshot else [])
    meta: dict[str, Any] = {"kind": body.kind}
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
