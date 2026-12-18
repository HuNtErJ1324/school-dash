"""The agent's jobs, run in the background so pages can poll them: the morning's briefs and plan,
re-plans, briefs on demand, and answers in conversations. One job talks to the agent at a time."""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Callable, Coroutine
from datetime import datetime, time, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from pydantic import ValidationError
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session, sessionmaker

from .. import quarters
from ..config import AppConfig
from ..grades import course_grades
from ..models import Brief, Concept, Conversation, Course, Document, Item, Message, Plan
from ..views import ItemOut, live_items, merged_items
from . import prompts
from .assessments import collect_results
from .choices import AMPERSAND, Picks, choices, engine, find, problem
from .client import AgentClient, AgentError, AgentReply
from .context import is_open, items_between, latest_plans, ready_briefs, write_snapshot
from .review import next_review, updated_status
from .schemas import Answers, Evidence, PlanTask, Resource

MAX_EVIDENCE = 30  # tests kept per idea on the map, newest

log = logging.getLogger(__name__)
BRIEF_KINDS = {"assignment", "exam"}


class Assistant:
    def __init__(
        self,
        client: AgentClient,
        Session: sessionmaker[Session],
        config: AppConfig,
        db_path: Path,
        snapshot_dir: Path,
        configured: Callable[[], list[str]],
        now: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
        shared_dir: Path | None = None,  # the folders the agent container sees (Settings.shared_dir)
        demo: bool = False,  # made-up courses (app.demo): every request tells the agent to keep nothing from them
    ):
        self.client = client
        self.demo = demo
        self.Session = Session
        self.config = config
        self.db_path = db_path
        self.snapshot_dir = snapshot_dir
        self.configured = configured
        self.now = now
        self.tz = ZoneInfo(config.timezone)
        self.lock = asyncio.Lock()
        self.next_morning_at: datetime | None = None
        self._jobs: set[asyncio.Task[None]] = set()
        self._loop_task: asyncio.Task[None] | None = None
        self._loop = asyncio.get_running_loop()  # made in the app's lifespan; jobs run on this loop
        data = db_path.parent
        shared = shared_dir or data
        self.picks = Picks(data / "models.json", config.agent)  # the dashboard's model menu
        self.library_dir = shared / "library"
        self.notes_dir = shared / "agent-workspace" / "notes"  # the agent's notes per course (runner.py)

    # -- lifecycle -------------------------------------------------------------------------------

    def start(self) -> None:
        self.recover()
        if self.client.enabled and self.config.planner.auto:
            self._loop_task = asyncio.create_task(self._mornings(), name="agent:mornings")

    async def stop(self) -> None:
        tasks = [t for t in [self._loop_task, *self._jobs] if t]
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    def recover(self) -> None:
        """Jobs that were running when the server stopped won't finish now."""
        now = self.now()
        with self.Session.begin() as s:
            for model in (Plan, Brief):
                for row in s.scalars(select(model).where(model.status == "running")):
                    row.status, row.error, row.finished_at = "error", "Interrupted by a restart.", now
            for m in s.scalars(select(Message).where(Message.status == "running")):
                m.status, m.error = "error", "Interrupted by a restart."

    def today(self) -> str:
        return self.now().astimezone(self.tz).date().isoformat()

    def _spawn(self, coro: Coroutine[Any, Any, None]) -> None:
        """Run a job on the server's event loop, from it or from a sync endpoint's worker thread."""

        def create() -> None:
            task = self._loop.create_task(coro)
            self._jobs.add(task)
            task.add_done_callback(self._jobs.discard)

        try:
            here = asyncio.get_running_loop()
        except RuntimeError:
            here = None
        if here is self._loop:
            create()
        else:
            self._loop.call_soon_threadsafe(create)

    async def _ask(self, thread: str, prompt: str, model: str | None = None) -> AgentReply:
        """Ask prime-agent (Claude or ChatGPT: `model`, the plans pick by default), one request at a time, with a
        fresh snapshot of the database."""
        async with self.lock:
            now = self.now()
            await asyncio.to_thread(
                write_snapshot, self.Session, self.db_path, self.snapshot_dir, self.configured(), self.config, now
            )  # fmt: skip
            system = prompts.system(now, self.tz, demo=self.demo)
            return await self.client.ask(thread, prompt, system, model=model or self.picks.agent)

    async def status(self) -> dict[str, Any]:
        health = await self.client.health()
        start = self.now().astimezone(self.tz).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
        with self.Session() as s:
            spent = sum(
                s.scalar(select(func.coalesce(func.sum(m.cost), 0)).where(m.created_at >= start)) or 0
                for m in (Plan, Brief, Message)
            )  # fmt: skip
            in_use = set(s.scalars(select(Conversation.model).distinct()))
        models = []
        agent = self.config.agent
        # Claude, what config.yaml lists on purpose, the picks and the models sessions are on are in the menu even
        # when they can't run, with what to set up. The backup comes with every config, so it's offered only once it
        # could stand in (signed in), or once something uses it.
        wanted = {f"anthropic/{agent.model}", agent.tutor, *agent.extra, self.picks.agent, self.picks.tutor, *in_use}
        for c in choices(agent):
            error = problem(health, agent.backup, c.id)
            if error and c.id == agent.backup and c.id not in wanted:
                continue
            fallback = agent.backup if not error and c.provider == "anthropic" and not health.get("api_key") else None
            models.append({"id": c.id, "label": c.label, "text_only": c.text_only,
                           "available": error is None, "problem": error, "fallback": fallback})  # fmt: skip
        ampersand = any(m["available"] and m["id"].startswith(AMPERSAND + "/") for m in models)
        return {
            "enabled": self.client.enabled,
            "ready": usable(health, self.config.agent.backup, self.picks.agent),
            "problem": problem(health, self.config.agent.backup, self.picks.agent) if self.client.enabled else None,
            "model": self.picks.agent,
            "models": models,
            "agent_model": self.picks.agent,
            "tutor_model": self.picks.tutor,
            "ampersand_credit": await self.client.ampersand_credit() if ampersand else None,
            "busy": self.lock.locked() or bool(health.get("busy")),
            "next_plan_at": self.next_morning() if self.client.enabled and self.config.planner.auto else None,
            "spent_this_month": round(spent, 2),
        }

    # -- items -----------------------------------------------------------------------------------

    def item(self, s: Session, item_id: int) -> ItemOut | None:
        row = s.get(Item, item_id)
        if row is None:
            return None
        group = row.group_id or row.id
        rows = s.scalars(live_items(self.configured()).where(or_(Item.id == item_id, Item.group_id == group))).unique().all()
        merged = merged_items(s, rows, self.configured())
        return merged[0] if merged else None

    def _items(self, s: Session) -> list[ItemOut]:
        now = self.now()
        return items_between(s, self.configured(), now - timedelta(days=14), now + timedelta(days=120))

    # -- plans -----------------------------------------------------------------------------------

    def new_plan(self, note: str | None) -> int:
        with self.Session.begin() as s:
            plan = Plan(date=self.today(), status="running", note=note, tasks=[], heads_up=[], created_at=self.now())
            s.add(plan)
            s.flush()
            return plan.id

    def start_plan(self, note: str | None) -> int:
        plan_id = self.new_plan(note)
        self._spawn(self.run_plan(plan_id))
        return plan_id

    async def run_plan(self, plan_id: int) -> None:
        try:
            date, prompt = await asyncio.to_thread(self._plan_prompt, plan_id)
            reply = await self._ask(f"plan:{date}", prompt)
            await asyncio.to_thread(self._finish_plan, plan_id, reply)
        except Exception as e:
            self._fail(Plan, plan_id, e)

    def _plan_prompt(self, plan_id: int) -> tuple[str, str]:
        with self.Session() as s:
            plan = s.get(Plan, plan_id)
            items = self._items(s)
            courses = {c.id: c for c in s.scalars(select(Course))}
            rows = s.scalars(live_items(self.configured()).where(Item.course_id.is_not(None))).unique().all()
            grades = course_grades(merged_items(s, rows, self.configured()), courses, self.config.courses)
            previous = next(iter(latest_plans(s, before=plan.date, limit=1)), None)
            done_today = [
                t["title"] for p in s.scalars(select(Plan).where(Plan.date == plan.date, Plan.status == "ready"))
                for t in p.tasks if t.get("done")
            ]  # fmt: skip
            now = self.now()
            today = now.astimezone(self.tz).date()
            terms = quarters.course_terms(s, self.tz)
            current = quarters.current(terms, today)
            active = {r.course_id for r in rows if terms.get(r.course_id) == current}
            due = []
            for idea in s.scalars(select(Concept).where(Concept.course_id.in_(active))):
                review = next_review(idea, self.tz)
                if review.due_on <= today:
                    line = f"{courses[idea.course_id].code} · {review.reason} · {idea.title}"
                    due.append((review.priority, review.due_on, idea.id, line))
            prompt = prompts.plan_prompt(now, self.tz, self.config.planner, items, set(ready_briefs(s)), grades,
                                         previous, list(dict.fromkeys(done_today)), plan.note,
                                         [line for *_, line in sorted(due)[:6]])  # fmt: skip
            return plan.date, prompt

    def _finish_plan(self, plan_id: int, reply: AgentReply) -> None:
        with self.Session.begin() as s:
            self._save_briefs(s, reply)
            plan = s.get(Plan, plan_id)
            _record(plan, reply, self.now())
            op = next((o for o in reversed(reply.ops) if o.get("op") == "plan"), None)
            if op is None:
                plan.status, plan.error = "error", "The agent finished without saving a plan."
                return
            try:
                tasks = [PlanTask.model_validate(t).model_dump() for t in op.get("tasks") or []]
            except ValidationError as e:
                plan.status, plan.error = "error", f"The agent's plan didn't fit the format: {e.errors()[0]['msg']}"
                return
            plan.summary, plan.tasks = op.get("summary") or None, tasks
            plan.heads_up = [str(h) for h in op.get("heads_up") or []]
            plan.status = "ready"

    def set_task_done(self, plan_id: int, index: int, done: bool) -> Plan | None:
        with self.Session.begin() as s:
            plan = s.get(Plan, plan_id)
            if plan is None or not 0 <= index < len(plan.tasks):
                return None
            tasks = [dict(t) for t in plan.tasks]
            tasks[index]["done"] = done
            plan.tasks = tasks  # a new list, so the JSON column is saved
            return plan

    # -- briefs ----------------------------------------------------------------------------------

    def new_brief(self, item_id: int) -> int:
        with self.Session.begin() as s:
            item = self.item(s, item_id)
            if item is None:
                raise LookupError(f"no item {item_id}")
            title = f"{item.course.code} · {item.title}" if item.course else item.title
            brief = Brief(item_id=item.id, title=title, status="running", resources=[], created_at=self.now())
            s.add(brief)
            s.flush()
            return brief.id

    def start_brief(self, item_id: int) -> int:
        brief_id = self.new_brief(item_id)
        self._spawn(self.run_brief(brief_id))
        return brief_id

    async def run_brief(self, brief_id: int) -> None:
        try:
            item_id, prompt = await asyncio.to_thread(self._brief_prompt, brief_id)
            reply = await self._ask(f"brief:{item_id}", prompt)
            await asyncio.to_thread(self._finish_brief, brief_id, reply)
        except Exception as e:
            self._fail(Brief, brief_id, e)

    def _brief_prompt(self, brief_id: int) -> tuple[int, str]:
        with self.Session() as s:
            brief = s.get(Brief, brief_id)
            item = self.item(s, brief.item_id)
            if item is None:
                raise AgentError("That item isn't on the dashboard anymore.")
            ids = s.scalars(select(Item.source_id).where(or_(Item.id == item.id, Item.group_id == item.id))).all()
            docs = s.scalars(
                select(Document).where(Document.item_source_id.in_(ids), Document.removed_at.is_(None))
            ).all()  # fmt: skip
            return item.id, prompts.brief_prompt(item, self.tz, docs)

    def _finish_brief(self, brief_id: int, reply: AgentReply) -> None:
        with self.Session.begin() as s:
            brief = s.get(Brief, brief_id)
            saved = self._save_briefs(s, reply, into=brief)
            _record(brief, reply, self.now())
            if brief.id not in saved:
                brief.status, brief.error = "error", "The agent finished without saving the brief."

    def _save_briefs(self, s: Session, reply: AgentReply, into: Brief | None = None) -> set[int]:
        """Store every brief the agent saved. One for `into`'s item fills `into`; others become new briefs."""
        saved: set[int] = set()
        for op in reply.ops:
            if op.get("op") != "brief":
                continue
            row = s.get(Item, int(op.get("item_id") or 0))
            if row is None:
                log.warning("the agent saved a brief for unknown item %s", op.get("item_id"))
                continue
            group = row.group_id or row.id
            if into is not None and into.item_id == group:
                brief = into
            else:
                item = self.item(s, group)
                title = (f"{item.course.code} · {item.title}" if item and item.course else row.title)
                brief = Brief(item_id=group, title=title, created_at=self.now())
                s.add(brief)
            brief.markdown = op.get("markdown")
            brief.minutes = op.get("minutes")
            brief.resources = [Resource.model_validate(r).model_dump() for r in op.get("resources") or []]
            brief.status, brief.error, brief.finished_at = "ready", None, self.now()
            s.flush()
            saved.add(brief.id)
        return saved

    def briefs_wanted(self) -> list[int]:
        """Upcoming assignments and exams without a brief, soonest first."""
        now, horizon = self.now(), timedelta(days=self.config.planner.brief_days)
        with self.Session() as s:
            have = set(s.scalars(select(Brief.item_id).where(Brief.status.in_(("ready", "running")))))
            items = [
                i for i in self._items(s)
                if i.kind in BRIEF_KINDS and is_open(i) and i.at and now <= i.at <= now + horizon and i.id not in have
            ]  # fmt: skip
        items.sort(key=lambda i: i.at)
        return [i.id for i in items[: self.config.planner.max_briefs]]

    # -- conversations ---------------------------------------------------------------------------

    def start_conversation(
        self, text: str, item_id: int | None, course_id: str | None = None, mode: str = "ask",
        photos: list[str] | None = None, canvas: dict[str, Any] | None = None, model: str | None = None,
        concept_ids: list[int] | None = None, document_id: int | None = None,
    ) -> int:  # fmt: skip
        """Start a conversation on `model`, the tutor pick by default. A Practice session can start on ideas from
        the concept map (`concept_ids`), which then also say its course."""
        if model is not None and find(self.config.agent, model) is None:
            raise ValueError(f"{model!r} isn't one of the models in config.yaml")
        model = model or self.picks.tutor
        now = self.now()
        with self.Session.begin() as s:
            if document_id is not None:
                doc = s.get(Document, document_id)
                if doc is None or doc.removed_at is not None:
                    raise ValueError("that document is no longer in the library")
                if item_id is not None or (course_id and course_id != doc.course_id):
                    raise ValueError("choose a single study source from this course")
                course_id = doc.course_id
            if item_id is not None:
                item = self.item(s, item_id)
                if item is None:
                    raise ValueError("that item is no longer on the dashboard")
                if item.course:
                    if course_id and course_id != item.course.id:
                        raise ValueError("choose an item from this course")
                    course_id = item.course.id
            if concept_ids:
                found = s.scalars(select(Concept).where(Concept.id.in_(concept_ids))).all()
                if len(found) != len(set(concept_ids)):
                    raise ValueError("an idea with that id isn't on the map")
                if course_id is None and document_id is None:
                    course_id = found[0].course_id
                if any(c.course_id != course_id for c in found):
                    raise ValueError("choose ideas from a single course")
            conv = Conversation(title=" ".join(text.split())[:80], item_id=item_id, course_id=course_id, mode=mode,
                                document_id=document_id,
                                model=model, concept_ids=list(dict.fromkeys(concept_ids)) if concept_ids else None,
                                created_at=now, updated_at=now)  # fmt: skip
            s.add(conv)
            s.flush()
            conv_id = conv.id
        self.add_message(conv_id, text, photos, canvas)
        return conv_id

    def add_message(
        self, conv_id: int, text: str, photos: list[str] | None = None, canvas: dict[str, Any] | None = None,
        answers: Answers | None = None,
    ) -> int:  # fmt: skip
        """Add the student's message and start the answer. Answers to the cards in a tutor's message come as
        `answers`, written out as the message's text (with any `text` typed beside them after it). An answer worked
        on the canvas is in the snapshot `canvas` carries, so it can't come without one."""
        now = self.now()
        with self.Session.begin() as s:
            conv = s.get(Conversation, conv_id)
            if conv is None:
                raise LookupError(f"no conversation {conv_id}")
            if s.scalar(select(Message.id).where(Message.conversation_id == conv_id, Message.status == "running")):
                raise RuntimeError("The agent is still answering the last message.")
            if answers is not None:
                asked = s.get(Message, answers.message_id)
                if asked is None or asked.conversation_id != conv_id or asked.role != "assistant":
                    raise ValueError("those answers aren't to a message of this session's tutor")
                if any(c.on_canvas for c in answers.cards) and not (canvas or {}).get("snapshot"):
                    raise ValueError("an answer on the canvas needs a snapshot of the canvas")
                text = "\n\n".join(t for t in (prompts.answers_text(answers), text.strip()) if t)
            if not text.strip():
                raise ValueError("the message is empty")
            s.add(Message(conversation_id=conv_id, role="user", status="ready", text=text, photos=photos or None,
                          canvas=canvas, answers=answers.model_dump() if answers else None,
                          created_at=now))  # fmt: skip
            answer = Message(conversation_id=conv_id, role="assistant", status="running", text="", created_at=now)
            s.add(answer)
            conv.updated_at = now
            s.flush()
            answer_id = answer.id
        self._spawn(self.run_answer(answer_id, now))
        return answer_id

    def set_model(self, conv_id: int, model: str) -> None:
        """Switch a conversation to another model from its next message on. The new model is told what was said."""
        if find(self.config.agent, model) is None:
            raise ValueError(f"{model!r} isn't one of the models in config.yaml")
        with self.Session.begin() as s:
            conv = s.get(Conversation, conv_id)
            if conv is None:
                raise LookupError(f"no conversation {conv_id}")
            conv.model = model

    def answer_model(self, conv: Conversation, last: Message) -> str:
        """Who answers `last`: the conversation's model, unless that one can't see and the message has pictures
        (photos, a canvas): those go to the plans pick."""
        choice = find(self.config.agent, conv.model) or find(self.config.agent, self.picks.tutor)
        if choice.text_only and (last.photos or last.canvas):
            return self.picks.agent
        return choice.id

    async def run_answer(self, message_id: int, created_at: datetime) -> None:
        try:
            with self.Session() as s:
                answer = s.get(Message, message_id)
                if answer is None or answer.created_at != created_at:
                    return
                conv = s.get(Conversation, answer.conversation_id)
                history = s.scalars(
                    select(Message).where(Message.conversation_id == conv.id, Message.id < message_id).order_by(Message.id)
                ).all()  # fmt: skip
                last = next(m for m in reversed(history) if m.role == "user")
                before = [m for m in history if m.id < last.id]
                model = self.answer_model(conv, last)
                side = engine(model)  # prime-agent's session (Claude and ChatGPT share it), or Ampersand's
                # What this side hasn't seen: everything since it last answered, when another model answered since.
                mine = [m.id for m in before if m.role == "assistant" and m.status == "ready" and engine(m.model) == side]
                since = [m for m in before if not mine or m.id > mine[-1]]
                others = any(m.role == "assistant" and m.status == "ready" and engine(m.model) != side for m in since)
                gap = prompts.transcript(since) if others else ""
                first = not mine
                item = self.item(s, conv.item_id) if conv.item_id else None
                course = s.get(Course, conv.course_id) if conv.course_id else None
                code = course.code if course else None
                source = s.get(Document, conv.document_id) if conv.document_id is not None else None
                if source and (source.removed_at is not None or source.course_id != conv.course_id):
                    source = None
                selected = conv.concept_ids or []
                found = s.scalars(select(Concept).where(Concept.id.in_(selected), Concept.course_id == conv.course_id))
                by_id = {c.id: c for c in found}
                focus = [by_id[k] for k in selected if k in by_id]
                if side != "prime":
                    ideas = s.scalars(select(Concept).where(Concept.course_id == conv.course_id)).all()
                    instructions = prompts.ampersand_instructions(self.now(), self.tz, conv.mode, course, item,
                                                                  self._notes(code), self._docs(s, item, source), ideas,
                                                                  focus)  # fmt: skip
                    # Ampersand's chats don't wait behind plans: they don't use the workspace or its snapshot.
                    asking = self.client.ask(f"chat:{conv.id}", last.text, instructions, model=model,
                                             history=prompts.transcript(before), catch_up=prompts.handover(gap, False))  # fmt: skip
                else:
                    text = prompts.handover(gap, first) + last.text
                    if first and source:
                        text = (f"[Study source: library doc {source.id}. Read it with school.read before "
                                "asking questions. Cite the relevant page after the student tries. If unavailable, "
                                "ask for an excerpt.]\n\n" + text)
                    if last.canvas:  # with the session's canvas: open beside the chat, or closed (canvas["where"])
                        prompt = prompts.session_canvas_prompt(text, last.canvas, item, self.tz, first, conv.mode, code,
                                                               focus)  # fmt: skip
                    else:
                        prompt = prompts.chat_prompt(text, item, self.tz, first=first, mode=conv.mode, course=code,
                                                     focus=focus)  # fmt: skip
                        prompt = prompts.with_photos(prompt, last.photos or [])
                    asking = self._ask(f"chat:{conv.id}", prompt, model)
            reply = await asking
            if side != "prime":
                collect_results(reply, conv, last, {c.key for c in ideas}, {c.key for c in focus})
            with self.Session.begin() as s:
                # A session may have been deleted and the id reused while waiting for the tutor.
                answer = s.get(Message, message_id)
                if answer is None or answer.created_at != created_at or answer.conversation_id != conv.id:
                    return
                self._save_briefs(s, reply)
                self._save_concepts(s, reply, s.get(Conversation, conv.id))
                answer.text, answer.cost, answer.status = reply.text or "(no answer)", reply.cost, "ready"
                answer.model = reply.model or model
        except Exception as e:
            self._fail(Message, message_id, e, created_at)

    def _save_concepts(self, s: Session, reply: AgentReply, conv: Conversation | None) -> None:
        """Store what the agent saved to the concept map (school.save_concepts), adding new ideas and updating
        others by key. school.py checked the fields; this keeps what still fits if it changed under it."""
        ops = [op for op in reply.ops if op.get("op") == "concepts"]
        if not ops:
            return
        now = self.now()
        courses = set(s.scalars(select(Course.id)))
        for op in ops:
            course_id = op.get("course")
            if conv and conv.course_id and course_id != conv.course_id:
                log.warning("ignoring concept changes outside the session's course")
                continue
            if course_id is not None and course_id not in courses:
                log.warning("the agent saved ideas for unknown course %s", course_id)
                continue
            rows = s.scalars(select(Concept).where(
                Concept.course_id.is_(None) if course_id is None else Concept.course_id == course_id
            )).all()  # fmt: skip
            by_key = {k.key: k for k in rows}
            for c in op.get("concepts") or []:
                key = str(c.get("key") or "")
                row = by_key.get(key)
                if row is None:
                    if not key or not c.get("title"):
                        continue
                    row = Concept(course_id=course_id, key=key, title=c["title"], requires=[], evidence=[],
                                  status="taught", created_at=now)  # fmt: skip
                    s.add(row)
                    by_key[key] = row
                for field in ("title", "detail", "covered"):
                    if field in c:
                        setattr(row, field, c[field])
                if "requires" in c:
                    row.requires = [str(r) for r in c["requires"] if r != key]
                tests = []
                for e in c.get("evidence") or []:
                    try:
                        tests.append(Evidence.model_validate(e).model_copy(
                            update={"at": now, "session": conv.id if conv else None}
                        ).model_dump(mode="json"))  # fmt: skip
                    except ValidationError:
                        log.warning("the agent saved evidence that doesn't fit: %s", e)
                if tests:
                    row.evidence = [*row.evidence, *tests][-MAX_EVIDENCE:]  # a new list, so the JSON column is saved
                row.status = updated_status(row.status, c.get("status"), tests)
                row.conversation_id = conv.id if conv else row.conversation_id
                row.updated_at = now

    def _notes(self, course_code: str | None) -> str:
        """The agent's notes on this student for a course (notes/<course>.md in its workspace), if it has any."""
        if not course_code or not self.notes_dir.is_dir():
            return ""
        want = re.sub(r"[^a-z0-9]", "", course_code.lower())
        for path in sorted(self.notes_dir.glob("*.md")):
            if re.sub(r"[^a-z0-9]", "", path.stem.lower()) == want:
                return path.read_text(encoding="utf-8", errors="replace")
        return ""

    def _docs(self, s: Session, item: ItemOut | None, source: Document | None = None) -> list[tuple[Document, str]]:
        """Only the selected document or documents tied to the selected item, for Ampersand."""
        if source is not None:
            match = Document.id == source.id
        elif item is not None:
            ids = s.scalars(select(Item.source_id).where(or_(Item.id == item.id, Item.group_id == item.id))).all()
            match = Document.item_source_id.in_(ids)
            if item.course:
                match &= Document.course_id == item.course.id
        else:
            return []
        docs = s.scalars(
            select(Document).where(match, Document.removed_at.is_(None), Document.text_path.is_not(None))
        ).all()  # fmt: skip
        out = []
        for d in docs:
            path = (self.library_dir / d.text_path).resolve()
            if path.is_relative_to(self.library_dir.resolve()) and path.is_file():
                out.append((d, path.read_text(encoding="utf-8", errors="replace")))
        return out

    # -- mornings --------------------------------------------------------------------------------

    async def morning(self) -> None:
        health = await self.client.health()
        if not usable(health, self.config.agent.backup, self.picks.agent):
            log.info("no morning plan: %s", problem(health, self.config.agent.backup, self.picks.agent))
            return
        for item_id in await asyncio.to_thread(self.briefs_wanted):
            await self.run_brief(self.new_brief(item_id))
        await self.run_plan(self.new_plan(None))

    def _plan_time(self, day: datetime) -> datetime:
        h, m = (int(x) for x in self.config.planner.time.split(":"))
        return datetime.combine(day.date(), time(h, m), tzinfo=self.tz)

    def next_morning(self) -> datetime:
        local = self.now().astimezone(self.tz)
        at = self._plan_time(local)
        return at if at > local else self._plan_time(local + timedelta(days=1))

    def missed_today(self) -> bool:
        """Past today's planning time with no plan made (the server was down, or just started)."""
        if self.now().astimezone(self.tz) < self._plan_time(self.now().astimezone(self.tz)):
            return False
        with self.Session() as s:
            return s.scalar(select(Plan.id).where(Plan.date == self.today()).limit(1)) is None

    async def _mornings(self) -> None:
        await asyncio.sleep(120)  # let the first syncs land
        while True:
            if self.missed_today():
                try:
                    await self.morning()
                except Exception:
                    log.exception("the morning plan crashed")
            self.next_morning_at = self.next_morning()
            await asyncio.sleep(max(1.0, (self.next_morning_at - self.now()).total_seconds()))

    def _fail(self, model: type[Plan] | type[Brief] | type[Message], row_id: int, e: Exception,
              created_at: datetime | None = None) -> None:
        if not isinstance(e, AgentError):
            log.exception("agent job failed")
        message = str(e) if isinstance(e, AgentError) else f"{type(e).__name__}: {e}"
        with self.Session.begin() as s:
            row = s.get(model, row_id)
            if row is not None and (created_at is None or row.created_at == created_at):
                row.status, row.error = "error", message
                if hasattr(row, "finished_at"):
                    row.finished_at = self.now()


def _record(row: Plan | Brief, reply: AgentReply, now: datetime) -> None:
    row.answer, row.model, row.cost, row.seconds, row.finished_at = reply.text, reply.model, reply.cost, reply.seconds, now


def usable(health: dict[str, Any], backup: str = "", model: str | None = None) -> bool:
    return problem(health, backup, model) is None
