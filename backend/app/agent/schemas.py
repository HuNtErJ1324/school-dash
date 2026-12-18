"""Plans, briefs and conversations as the agent saves them and the API shows them."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .review import Review


class Resource(BaseModel):
    title: str
    doc_id: int | None = None  # a library document
    pages: str | None = None
    url: str | None = None  # or a web page


class PlanTask(BaseModel):
    title: str
    minutes: int | None = None
    course: str | None = None
    item_id: int | None = None  # the item it moves forward
    when: str | None = None
    why: str | None = None
    steps: list[str] = Field(default_factory=list)
    resources: list[Resource] = Field(default_factory=list)
    done: bool = False


class PlanOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    date: str
    status: str  # running, ready, error
    note: str | None
    summary: str | None
    tasks: list[PlanTask]
    heads_up: list[str]
    answer: str | None
    error: str | None
    model: str | None
    cost: float | None
    seconds: float | None
    created_at: datetime
    finished_at: datetime | None


class BriefOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    item_id: int
    title: str
    status: str
    markdown: str | None
    minutes: int | None
    resources: list[Resource]
    answer: str | None
    error: str | None
    cost: float | None
    created_at: datetime
    finished_at: datetime | None


class CardAnswer(BaseModel):
    """The student's answer to one question card (a ```check block in the tutor's reply)."""

    index: int = Field(ge=0, lt=12)  # which of the reply's cards, in order
    question: str = Field(max_length=4000)
    choice: int | None = Field(None, ge=0, lt=12)  # the picked choice, for multiple choice
    answer: str = Field("", max_length=8000)  # the picked choice's text, or what they wrote; "" skipped it
    thinking: str = Field("", max_length=8000)  # why: the tutor's main evidence
    confidence: int | None = Field(None, ge=0, le=100)  # their chance of being right, as they judge it
    on_canvas: bool = False  # worked on the session's canvas: the message carries its snapshot


class RoadmapAnswer(BaseModel):
    """Taking the tutor's proposed roadmap (a ```roadmap block), or asking for a change."""

    accepted: bool
    note: str = Field("", max_length=4000)


class Answers(BaseModel):
    """A reply to the cards in one tutor message: what goes in a message instead of typed text."""

    message_id: int  # the tutor's message the cards are in
    cards: list[CardAnswer] = Field(default_factory=list, max_length=12)
    roadmap: RoadmapAnswer | None = None
    reading: str = Field("", max_length=4000)  # what they thought while reading the reply

    @field_validator("cards")
    @classmethod
    def _one_each(cls, cards: list[CardAnswer]) -> list[CardAnswer]:
        if len({c.index for c in cards}) != len(cards):
            raise ValueError("one answer per card")
        return sorted(cards, key=lambda c: c.index)


class Evidence(BaseModel):
    """One time an idea on the concept map was tested: how it went, and how sure the student was."""

    kind: Literal["probe", "teach", "practice", "review"] = "teach"
    correct: bool | None = None
    independent: bool | None = None  # None for older evidence or an unjudged attempt
    confidence: int | None = Field(None, ge=0, le=100)
    note: str | None = Field(None, max_length=600)
    at: datetime | None = None  # set by the dashboard
    session: int | None = None  # the conversation, set by the dashboard


class ConceptOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    course_id: str | None
    key: str
    title: str
    detail: str | None
    requires: list[str]
    status: str  # taught, shown, shaky
    covered: str | None
    evidence: list[Evidence]
    review: Review
    conversation_id: int | None
    created_at: datetime
    updated_at: datetime


class MessageOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    role: str
    status: str
    text: str
    photos: list[str] = Field(default_factory=list)  # ids: /api/uploads/<id>
    canvas: dict[str, Any] | None = None  # with the session's canvas: {"kind", "where", "snapshot", "size", "note"}
    answers: Answers | None = None  # a reply to the cards in the tutor's message before it
    error: str | None
    model: str | None = None  # an answer's: the "provider/model" that wrote it
    cost: float | None
    created_at: datetime

    @field_validator("photos", mode="before")
    @classmethod
    def _none_is_empty(cls, v: list[str] | None) -> list[str]:
        return v or []


class ConversationOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    title: str
    item_id: int | None
    course_id: str | None
    mode: str
    model: str | None = None  # "provider/model" it answers with
    canvas_id: int | None = None  # its canvas (api_canvas.py), if it has opened one
    concept_ids: list[int] = Field(default_factory=list)  # the map's ideas a Practice session started on
    created_at: datetime
    updated_at: datetime
    messages: list[MessageOut] = Field(default_factory=list)

    @field_validator("concept_ids", mode="before")
    @classmethod
    def _none_is_empty(cls, v: list[int] | None) -> list[int]:
        return v or []
