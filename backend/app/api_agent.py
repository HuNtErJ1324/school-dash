"""The agent's API: the day's plan, assignment briefs, conversations, and photos for them. Jobs run in
the background; their rows say `running` until they're done, so pages poll."""

from __future__ import annotations

import asyncio
import hashlib
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import select
from sqlalchemy.orm import selectinload

from .agent.jobs import Assistant
from .agent.review import next_review
from .agent.schemas import Answers, BriefOut, ConceptOut, ConversationOut, PlanOut
from .api import SessionDep
from .canvases import remove_all as remove_canvas_files
from .models import Brief, Canvas, Concept, Conversation, Course, Plan
from .uploads import MAX_BYTES, PhotoError, photo_path, save_photo

router = APIRouter(prefix="/api")


def _assistant(request: Request) -> Assistant:
    return request.app.state.assistant


class ModelChoice(BaseModel):
    id: str  # "provider/model"
    label: str  # "Claude Opus 5.5"
    text_only: bool  # chats only: can't read the library, see photos or save plans (Ampersand)
    available: bool  # has its key or login
    problem: str | None  # what to set up when it isn't available
    fallback: str | None  # if this model is currently served by the subscription backup


class AgentStatus(BaseModel):
    enabled: bool  # an agent container is configured
    ready: bool  # it answers with the plans model: prime-agent installed, and that model's key or login
    problem: str | None  # what to fix when it isn't ready
    model: str  # the plans model, as agent_model
    models: list[ModelChoice]  # the model menu
    agent_model: str  # plans, briefs, and messages with photos or a canvas when the chat's model can't see them
    tutor_model: str  # what new tutoring chats start on
    ampersand_credit: float | None  # dollars left on the Ampersand account, when it has a key
    busy: bool
    next_plan_at: datetime | None
    spent_this_month: float  # dollars, as prime-agent and Ampersand report them


@router.get("/agent", response_model=AgentStatus)
async def agent_status(request: Request) -> Any:
    return await _assistant(request).status()


class ModelPicks(BaseModel):
    agent: str | None = None
    tutor: str | None = None


@router.put("/agent/models", response_model=AgentStatus)
async def pick_models(body: ModelPicks, request: Request) -> Any:
    assistant = _assistant(request)
    try:
        assistant.picks.set(agent=body.agent, tutor=body.tutor)
    except ValueError as e:
        raise HTTPException(422, str(e)) from e
    return await assistant.status()


def _require_agent(request: Request) -> Assistant:
    assistant = _assistant(request)
    if not assistant.client.enabled:
        raise HTTPException(503, "There's no agent container: AGENT_URL isn't set.")
    return assistant


class TodayPlan(BaseModel):
    plan: PlanOut | None  # the newest finished plan for today
    pending: PlanOut | None  # a newer attempt that's still running or failed


@router.get("/plans/today", response_model=TodayPlan)
def today_plan(request: Request, s: SessionDep) -> Any:
    date = _assistant(request).today()
    rows = s.scalars(select(Plan).where(Plan.date == date).order_by(Plan.id.desc())).all()
    ready = next((p for p in rows if p.status == "ready"), None)
    newest = rows[0] if rows else None
    return TodayPlan(plan=ready, pending=newest if newest is not None and newest is not ready else None)


class PlanRequest(BaseModel):
    note: str | None = Field(None, max_length=1000)  # "I only have two hours", "focus on the midterm"


@router.post("/plans", response_model=PlanOut, status_code=202)
def make_plan(body: PlanRequest, request: Request, s: SessionDep) -> Any:
    plan_id = _require_agent(request).start_plan((body.note or "").strip() or None)
    return s.get(Plan, plan_id)


class TaskPatch(BaseModel):
    done: bool


@router.patch("/plans/{plan_id}/tasks/{index}", response_model=PlanOut)
def patch_task(plan_id: int, index: int, body: TaskPatch, request: Request) -> Any:
    plan = _assistant(request).set_task_done(plan_id, index, body.done)
    if plan is None:
        raise HTTPException(404, f"no task {index} in plan {plan_id}")
    return plan


class ItemBrief(BaseModel):
    brief: BriefOut | None  # the newest finished brief
    pending: BriefOut | None  # a newer attempt that's still running or failed


@router.get("/briefs", response_model=list[BriefOut])
def list_briefs(s: SessionDep) -> Any:
    """The newest finished brief for every item that has one."""
    latest: dict[int, Brief] = {}
    for b in s.scalars(select(Brief).where(Brief.status == "ready").order_by(Brief.id)):
        latest[b.item_id] = b
    return list(latest.values())


@router.get("/items/{item_id}/brief", response_model=ItemBrief)
def item_brief(item_id: int, request: Request, s: SessionDep) -> Any:
    item = _assistant(request).item(s, item_id)
    if item is None:
        raise HTTPException(404, f"no item {item_id}")
    rows = s.scalars(select(Brief).where(Brief.item_id == item.id).order_by(Brief.id.desc())).all()
    ready = next((b for b in rows if b.status == "ready"), None)
    newest = rows[0] if rows else None
    return ItemBrief(brief=ready, pending=newest if newest is not None and newest is not ready else None)


@router.post("/items/{item_id}/brief", response_model=BriefOut, status_code=202)
def write_brief(item_id: int, request: Request, s: SessionDep) -> Any:
    try:
        brief_id = _require_agent(request).start_brief(item_id)
    except LookupError as e:
        raise HTTPException(404, str(e)) from e
    return s.get(Brief, brief_id)


class Ask(BaseModel):
    text: str = Field("", max_length=8000)  # may be empty beside answers
    item_id: int | None = None  # asked from an item's menu, or the exam a review session is for
    photos: list[str] = Field(default_factory=list, max_length=4)  # ids from POST /api/uploads
    answers: Answers | None = None  # to the question cards in one of the tutor's messages

    @model_validator(mode="after")
    def _says_something(self) -> Ask:
        if not self.text.strip() and self.answers is None:
            raise ValueError("the message is empty")
        return self


def _photos(request: Request, ids: list[str]) -> list[str]:
    folder = request.app.state.uploads_dir
    if any(photo_path(folder, p) is None for p in ids):
        raise HTTPException(422, "a photo with that id hasn't been uploaded")
    return list(dict.fromkeys(ids))


class PhotoOut(BaseModel):
    id: str
    width: int
    height: int
    size: int


@router.post("/uploads", response_model=PhotoOut, status_code=201)
async def upload_photo(request: Request, file: Annotated[UploadFile, File()]) -> Any:
    """A photo for a tutoring session: your work on a problem, a diagram."""
    content = await file.read(MAX_BYTES + 1)
    try:
        return (await asyncio.to_thread(save_photo, content, request.app.state.uploads_dir)).__dict__
    except PhotoError as e:
        raise HTTPException(413 if len(content) > MAX_BYTES else 422, str(e)) from e


@router.get("/uploads/{photo_id}")
def get_photo(photo_id: str, request: Request) -> FileResponse:
    path = photo_path(request.app.state.uploads_dir, photo_id)
    if path is None:
        raise HTTPException(404, "no such photo")
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=31536000, immutable"})


class StartConversation(Ask):
    course_id: str | None = None
    document_id: int | None = None
    mode: Literal["ask", "explain", "practice", "review", "quiz"] = "ask"  # tutoring modes (agent/prompts.py)
    model: str | None = None  # "provider/model" from the model menu; the tutor pick if None
    concept_ids: list[int] = Field(default_factory=list, max_length=20)  # ideas from the map to practice


@router.get("/conversations", response_model=list[ConversationOut])
def list_conversations(s: SessionDep, limit: int = 50) -> Any:
    rows = s.scalars(select(Conversation).order_by(Conversation.updated_at.desc()).limit(limit)).all()
    return [ConversationOut(id=c.id, title=c.title, item_id=c.item_id, course_id=c.course_id, mode=c.mode,
                            model=c.model, canvas_id=c.canvas_id, concept_ids=c.concept_ids or [],
                            created_at=c.created_at, updated_at=c.updated_at)
            for c in rows]  # fmt: skip


def _conversation(s: SessionDep, conv_id: int) -> Conversation:
    conv = s.scalars(
        select(Conversation).options(selectinload(Conversation.messages)).where(Conversation.id == conv_id)
    ).one_or_none()  # fmt: skip
    if conv is None:
        raise HTTPException(404, f"no conversation {conv_id}")
    return conv


def _version(conv: Conversation) -> str:
    """A weak ETag for a conversation as get_conversation sends it. Messages are only ever added, and only the newest
    (a running answer) changes after that, so its id and status stand for all of them."""
    last = conv.messages[-1] if conv.messages else None
    parts = (conv.id, conv.title, conv.item_id, conv.course_id, conv.mode, conv.model, conv.canvas_id,
             conv.concept_ids, conv.created_at, conv.updated_at, len(conv.messages), last and last.id,
             last and last.status)  # fmt: skip
    return f'W/"{hashlib.blake2b(repr(parts).encode(), digest_size=12).hexdigest()}"'


@router.get("/conversations/{conv_id}", response_model=ConversationOut)
def get_conversation(conv_id: int, request: Request, response: Response, s: SessionDep) -> Any:
    conv = _conversation(s, conv_id)
    # A poll while the tutor answers, or a look at a session that hasn't changed, gets a 304 instead of every message
    # again. no-cache, so the browser always asks first: without it, it could reuse a stale copy by itself.
    headers = {"ETag": _version(conv), "Cache-Control": "private, no-cache"}
    seen = request.headers.get("if-none-match", "")
    if any(tag.strip().removeprefix("W/") == headers["ETag"].removeprefix("W/") for tag in seen.split(",")):
        return Response(status_code=304, headers=headers)
    response.headers.update(headers)
    return conv


@router.post("/conversations", response_model=ConversationOut, status_code=202)
def start_conversation(body: StartConversation, request: Request, s: SessionDep) -> Any:
    if body.course_id is not None and s.get(Course, body.course_id) is None:
        raise HTTPException(422, f"no course {body.course_id!r}")
    if not body.text.strip():
        raise HTTPException(422, "say what the session is about")
    photos = _photos(request, body.photos)
    try:
        conv_id = _require_agent(request).start_conversation(
            body.text.strip(), body.item_id, body.course_id, body.mode, photos, model=body.model,
            concept_ids=body.concept_ids, document_id=body.document_id,
        )  # fmt: skip
    except ValueError as e:
        raise HTTPException(422, str(e)) from e
    return _conversation(s, conv_id)


class ConversationPatch(BaseModel):
    model: str  # "provider/model" from the model menu: it answers from the next message on


@router.patch("/conversations/{conv_id}", response_model=ConversationOut)
def patch_conversation(conv_id: int, body: ConversationPatch, request: Request, s: SessionDep) -> Any:
    try:
        _assistant(request).set_model(conv_id, body.model)
    except LookupError as e:
        raise HTTPException(404, str(e)) from e
    except ValueError as e:
        raise HTTPException(422, str(e)) from e
    return _conversation(s, conv_id)


@router.post("/conversations/{conv_id}/messages", response_model=ConversationOut, status_code=202)
def send_message(conv_id: int, body: Ask, request: Request, s: SessionDep) -> Any:
    photos = _photos(request, body.photos)
    try:
        _require_agent(request).add_message(conv_id, body.text.strip(), photos, answers=body.answers)
    except LookupError as e:
        raise HTTPException(404, str(e)) from e
    except RuntimeError as e:
        raise HTTPException(409, str(e)) from e
    except ValueError as e:
        raise HTTPException(422, str(e)) from e
    return _conversation(s, conv_id)


@router.delete("/conversations/{conv_id}", status_code=204)
async def delete_conversation(conv_id: int, request: Request) -> None:
    """Deletes a session, and its canvas if it opened one."""
    with request.app.state.Session.begin() as s:
        conv = _conversation(s, conv_id)
        canvas = s.scalars(select(Canvas).where(Canvas.conversation_id == conv_id)).first()
        if canvas is not None:
            s.delete(canvas)
        # Keep the learning history, but remove links to a chat id SQLite could reuse.
        for idea in s.scalars(select(Concept)):
            if idea.conversation_id == conv_id:
                idea.conversation_id = None
            if any(e.get("session") == conv_id for e in idea.evidence):
                idea.evidence = [{**e, "session": None} if e.get("session") == conv_id else e for e in idea.evidence]
        s.delete(conv)
    if canvas is not None:
        await asyncio.to_thread(remove_canvas_files, request.app.state.canvases_dir, canvas.id)
    await _assistant(request).client.reset(f"chat:{conv_id}")


# -- the concept map: what the tutor has taught and what you've shown (agent/runner.py, "The concept map") -------


def _concept_out(c: Concept, assistant: Assistant) -> ConceptOut:
    return ConceptOut.model_validate({**vars(c), "review": next_review(c, assistant.tz)})


@router.get("/concepts", response_model=list[ConceptOut])
def list_concepts(request: Request, s: SessionDep, course_id: str | None = None) -> Any:
    """Every idea on the map, or one course's (`course_id=general` for those outside any course)."""
    q = select(Concept).order_by(Concept.course_id, Concept.id)
    if course_id == "general":
        q = q.where(Concept.course_id.is_(None))
    elif course_id is not None:
        q = q.where(Concept.course_id == course_id)
    return [_concept_out(c, _assistant(request)) for c in s.scalars(q)]


class ConceptPatch(BaseModel):
    status: Literal["taught", "shown", "shaky"]  # your own call: the tutor reads it next time


@router.patch("/concepts/{concept_id}", response_model=ConceptOut)
def patch_concept(concept_id: int, body: ConceptPatch, request: Request) -> Any:
    with request.app.state.Session.begin() as s:
        concept = s.get(Concept, concept_id)
        if concept is None:
            raise HTTPException(404, f"no idea {concept_id} on the map")
        concept.status = body.status
        concept.updated_at = _assistant(request).now()
        return _concept_out(concept, _assistant(request))


@router.delete("/concepts/{concept_id}", status_code=204)
def delete_concept(concept_id: int, request: Request) -> None:
    """Takes an idea off the map, and out of what the ideas built on it require."""
    with request.app.state.Session.begin() as s:
        concept = s.get(Concept, concept_id)
        if concept is None:
            raise HTTPException(404, f"no idea {concept_id} on the map")
        same_course = Concept.course_id.is_(None) if concept.course_id is None else Concept.course_id == concept.course_id
        for other in s.scalars(select(Concept).where(same_course, Concept.id != concept.id)):
            if concept.key in other.requires:
                other.requires = [k for k in other.requires if k != concept.key]
        # SQLite may reuse the id. Never focus an old session on the replacement idea.
        for conv in s.scalars(select(Conversation).where(Conversation.course_id == concept.course_id,
                                                        Conversation.concept_ids.is_not(None))):
            if concept_id in (conv.concept_ids or []):
                conv.concept_ids = [i for i in conv.concept_ids if i != concept_id] or None
        s.delete(concept)
