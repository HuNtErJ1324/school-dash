"""A look around without any accounts: made-up courses, deadlines and grades, a day's plan, tutoring sessions
(one with question cards), a concept map and a whiteboard, in a throwaway folder.

    cd backend && python -m app.demo     # then open http://localhost:8765 (or run the frontend's npm run dev)

Every course, deadline, grade and message is invented. It reads no .env and no config.yaml and makes no requests
(the only source is the demo one). Without an agent the planner and tutor say they aren't set up; set AGENT_URL
to a running agent runner and they work on the made-up data. Its data goes to a temp folder that's deleted when
you stop it with Ctrl+C; set SCHOOL_DEMO_DATA to keep it somewhere else (the demo refuses a folder that already
holds other data). It serves frontend/dist if you've built it (or STATIC_DIR), on HOST and PORT (127.0.0.1:8765).

The Docker image runs it too, while there's no config/config.yaml (app.serve), keeping it in data/demo.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import tempfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import uvicorn
from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from .config import Settings, load_config
from .courses import sync_config_courses
from .db import make_engine, make_sessionmaker
from .migrate import upgrade
from .agent.prompts import answers_text
from .agent.schemas import Answers
from .models import Canvas, Concept, Conversation, Message, Plan

CONFIG = """# The demo: made-up courses only (see app/sources/demo.py).
timezone: {timezone}
planner:
  auto: false  # plans only when you ask: never spend on made-up courses unasked
courses:
  - code: DEMO 101
    grading:
      categories:
        - name: Problem sets
          weight: 60
          match: problem set
        - name: Reading
          weight: 25
        - name: Final
          weight: 15
          match: final exam
  - code: DEMO 202
    grading:
      categories:
        - name: Labs
          weight: 70
        - name: Quizzes
          weight: 30
sources:
  - type: demo
"""
STATIC = Path(__file__).resolve().parents[2] / "frontend" / "dist"
# The agent's notes on the demo's courses, by file or folder name: "DEMO 101.md", "demo202.md", "demo-303-labs/".
NOTES = re.compile(r"demo[\W_]*(101|202|303)", re.I)


def zone() -> str:
    """The demo's time zone: TZ (docker-compose.yml passes yours on) if it names one, else Seattle's."""
    name = os.environ.get("TZ", "")
    try:
        ZoneInfo(name)
    except (KeyError, ValueError, OSError):  # not a zone's name (ZoneInfoNotFoundError is a KeyError)
        return "America/Los_Angeles"
    return name


def prepare(folder: Path) -> Path:
    """The demo's config.yaml and data in `folder`, seeded the first time. A demo kept from an earlier day gets
    today's plan again. Returns the config's path."""
    data_dir = folder / "data"
    fresh = not (data_dir / "dashboard.db").exists()
    data_dir.mkdir(parents=True, exist_ok=True)
    config_path = folder / "config.yaml"
    config_path.write_text(CONFIG.format(timezone=zone()), encoding="utf-8")
    engine = make_engine(data_dir / "dashboard.db")
    upgrade(engine)
    Session = make_sessionmaker(engine)
    config = load_config(config_path)
    now = datetime.now(timezone.utc)
    today = now.astimezone(ZoneInfo(config.timezone)).date()
    if fresh:
        sync_config_courses(Session, config.courses)
        seed(Session, now, today)
    else:
        with Session.begin() as s:
            if s.scalar(select(Plan.id).where(Plan.date == today.isoformat()).limit(1)) is None:
                s.add(plan(now, today))
    engine.dispose()
    return config_path


def plan(now: datetime, today: date) -> Plan:
    """Today's plan, as the agent would have made it."""
    return Plan(
        date=today.isoformat(), status="ready", created_at=now, finished_at=now, model="demo",
        summary="Problem set 3 is due tonight, so it comes first. Then a start on the shell lab while "
                "Thursday's lecture is fresh.",
        tasks=[
            {"title": "Problem set 3: finish problems 4-6, then check each base case by hand", "minutes": 75,
             "course": "DEMO 101", "when": "morning", "why": "Due tonight at 11:59pm.", "resources": []},
            {"title": "Lab 2: read the spec and sketch how the shell parses a pipeline", "minutes": 60,
             "course": "DEMO 202", "when": "afternoon", "resources": [],
             "why": "Due tomorrow at 6pm, and the parser is the long part."},
            {"title": "Midterm: redo two problems from last year's exam without notes", "minutes": 40,
             "course": "DEMO 303", "when": "evening", "resources": [],
             "why": "The midterm is in four days; this shows what to review first."},
        ],
        heads_up=["DEMO 303's midterm is on " + (today + timedelta(days=4)).strftime("%A") + ": start "
                  "reviewing this weekend.", "Quiz 2 for DEMO 202 is marked missing."],
    )  # fmt: skip


def seed(Session: sessionmaker[Session], now: datetime, today: date) -> None:
    """Today's plan and tutoring sessions: what the agent would have made, written by hand."""
    with Session.begin() as s:
        s.add(plan(now, today))
        conv = Conversation(title="Why does my recursive sum never stop?", mode="explain", course_id="demo101",
                            created_at=now - timedelta(minutes=20), updated_at=now - timedelta(minutes=5))  # fmt: skip
        s.add(conv)
        s.flush()
        turns = [
            ("user", "Why does my recursive sum never stop? It works for small inputs and then crashes."),
            ("assistant", "Before we look at the code: what should `sum(n)` return when $n = 0$?\n\n"
                          "Then write the calls for $n = 3$ by hand, one line each:\n\n"
                          "$$\n\\operatorname{sum}(3) = 3 + \\operatorname{sum}(2)\n$$\n\n"
                          "Where does your version stop?"),
            ("user", "It should be 0. But mine never checks for 0, so it keeps going to -1, -2, ..."),
            ("assistant", "That's it: the check you're missing is the **base case**. Add it and try $n = 0$ "
                          "and $n = 3$ yourself.\n\nThen a harder one: what should happen for a negative $n$, "
                          "and does your fix handle it?"),
        ]  # fmt: skip
        for i, (role, text) in enumerate(turns):
            s.add(Message(conversation_id=conv.id, role=role, status="ready", text=text,
                          created_at=now - timedelta(minutes=20 - 5 * i)))  # fmt: skip
        seed_canvas(s, now)
        seed_learning(s, now)


# Colors as a canvas stores them: Excalidraw's dark mode inverts the drawing, so the student's ink shows
# as the page's text color and the tutor's as foam on a dark note (frontend/src/canvas/).
PEN, INK, NOTE_FILL = "#0f0d26", "#003b46", "#e8e5ff"
HAND, NOTE_FONT = 5, 6  # Excalidraw's Excalifont and Nunito
VIEW = {"scrollX": 290, "scrollY": 290, "zoom": {"value": 1}}  # clear of the style panel and the pinned problem


def _text(id: str, x: float, y: float, text: str, size: int = 28, **extra) -> dict:
    lines = text.split("\n")
    return {"type": "text", "id": id, "x": x, "y": y, "text": text, "originalText": text, "fontSize": size,
            "fontFamily": HAND, "textAlign": "left", "verticalAlign": "top", "strokeColor": PEN, "lineHeight": 1.25,
            "width": max(map(len, lines)) * size * 0.52, "height": len(lines) * size * 1.25, **extra}  # fmt: skip


def seed_canvas(s, now: datetime) -> None:
    """A Tutor session's whiteboard partway through a proof: the problem pinned, the tutor's note by the stuck line."""
    conv = Conversation(title="Induction proofs", mode="explain", course_id="demo101",
                        created_at=now - timedelta(minutes=12), updated_at=now - timedelta(minutes=2))  # fmt: skip
    s.add(conv)
    s.flush()
    problem = ("**Problem set 3, problem 5.** Prove by induction that for every $n \\ge 1$,\n\n"
               "$$\n1 + 2 + \\cdots + n = \\frac{n(n+1)}{2}.\n$$")  # fmt: skip
    pin = "\n\n```canvas\n" + json.dumps([{"problem": problem}]) + "\n```"  # pinned over the canvas (CardPin)
    turns = [
        ("user", "Let's do PS3 problem 5 on the canvas", {"kind": "chat"}),
        ("assistant", "It's pinned at the top: an induction proof. Start with the base case, and press Help "
                      "when you want a nudge." + pin, None),
        ("user", "Help", {"kind": "help"}),
        ("assistant", "Your base case and the setup of the step are right. The last line is where it stalls: "
                      "look at the two terms you're adding. I left a note there.", None),
    ]  # fmt: skip
    replies = []
    for i, (role, text, sent) in enumerate(turns):
        m = Message(conversation_id=conv.id, role=role, status="ready", text=text, canvas=sent,
                    created_at=now - timedelta(minutes=12 - 3 * i))  # fmt: skip
        s.add(m)
        s.flush()
        if role == "assistant":
            replies.append(m.id)
    mark = {"groupIds": [f"tutor-{replies[-1]}-0"], "customData": {"tutor": replies[-1]}}
    note = "Both terms share a factor.\nWhich one? Pull it out\nand see what's left."
    elements = [
        _text("work-1", 0, 0, "Base case: n = 1\n    1 = 1(1+1)/2 = 1   ✓"),
        _text("work-2", 0, 120, "Step: assume 1 + 2 + ... + k = k(k+1)/2"),
        _text("work-3", 0, 190, "1 + 2 + ... + k + (k+1) = k(k+1)/2 + (k+1)\n                        = ?"),
        {"type": "rectangle", "id": "note", "x": 600, "y": 232, "width": 270, "height": 92, "strokeColor": INK,
         "backgroundColor": NOTE_FILL, "fillStyle": "solid", "strokeWidth": 1, "roughness": 0,
         "roundness": {"type": 3}, "boundElements": [{"type": "text", "id": "note-text"}], **mark},
        _text("note-text", 605, 237, note, 18, fontFamily=NOTE_FONT, strokeColor=INK, containerId="note", **mark),
        {"type": "arrow", "id": "note-arrow", "x": 600, "y": 262, "width": 240, "height": 12,
         "points": [[0, 0], [-240, -12]], "strokeColor": INK, "strokeWidth": 2, "roughness": 0,
         "startArrowhead": None, "endArrowhead": "arrow", **mark},
    ]  # fmt: skip
    s.add(Canvas(title=conv.title, course_id="demo101", conversation_id=conv.id, scene={"elements": elements, "appState": VIEW},
                 state={"applied": replies, "frames": {}}, created_at=conv.created_at,
                 updated_at=conv.updated_at))  # fmt: skip


def seed_learning(s, now: datetime) -> None:
    """DEMO 101's concept map, and an Explain session partway through: the probe's cards answered, the roadmap
    taken, and the first step's prediction waiting for an answer."""
    ago = lambda days: (now - timedelta(days=days)).isoformat()  # noqa: E731
    ideas = [
        ("base-case", "A recursive function needs a base case that returns without recursing", [], "shown",
         [{"kind": "probe", "correct": True, "confidence": 90, "note": "Named n = 0 for sum right away"}]),
        ("progress", "Each recursive call must move toward the base case", ["base-case"], "shown",
         [{"kind": "teach", "correct": True, "confidence": 60}, {"kind": "practice", "correct": True, "confidence": 85}]),
        ("stack-frames", "Every call gets its own stack frame, kept until it returns", [], "taught",
         [{"kind": "teach", "correct": None, "confidence": None, "note": "Explained with the step-through diagram"}]),
        ("stack-overflow", "Recursion that never reaches its base case runs out of stack", ["stack-frames", "progress"],
         "shaky", [{"kind": "probe", "correct": False, "confidence": 80,
                    "note": "Thought the program loops forever instead of crashing"}]),
        ("induction-base", "An induction proof starts by checking the smallest case", [], "shown",
         [{"kind": "practice", "correct": True, "confidence": 95}]),
        ("induction-step", "The inductive step assumes P(k) and proves P(k+1) from it", ["induction-base"], "taught",
         [{"kind": "teach", "correct": False, "confidence": 40, "note": "Stalled factoring out (k+1)"}]),
        ("recursion-is-induction", "A recursive function is right if its base case is, and each call is right "
         "whenever the smaller calls are", ["base-case", "progress", "induction-step"], "taught", []),
    ]  # fmt: skip
    for i, (key, title, requires, status, evidence) in enumerate(ideas):
        s.add(Concept(course_id="demo101", key=key, title=title, requires=requires, status=status,
                      evidence=[{**e, "at": ago(6 - i * 0.7), "session": None} for e in evidence],
                      covered="[Lecture 6: recursion, slide 12](https://example.com/demo101/lecture6)" if i < 4 else None,
                      created_at=now - timedelta(days=7 - i), updated_at=now - timedelta(days=6 - i * 0.7)))  # fmt: skip

    conv = Conversation(title="Why does deep recursion crash?", mode="explain", course_id="demo101",
                        created_at=now - timedelta(minutes=9), updated_at=now - timedelta(minutes=1))  # fmt: skip
    s.add(conv)
    s.flush()
    probe = [
        {"label": "Probe 1 of 2", "question": "`sum(3)` calls `sum(2)`, which calls `sum(1)`. While `sum(1)` runs, "
         "which calls have a stack frame?", "choices": ["Only `sum(1)`", "`sum(1)` and `sum(2)`",
         "`sum(1)`, `sum(2)` and `sum(3)`", "None: frames are made when a call returns"], "ideas": ["stack-frames"]},
        {"label": "Probe 2 of 2", "question": "A recursive `sum(n)` has no base case. What happens on `sum(5)`?",
         "choices": ["It loops forever", "It crashes when the stack runs out", "It returns 0",
         "It's a compile error"], "ideas": ["stack-overflow"]},
    ]  # fmt: skip
    plan = {"goal": "why deep recursion crashes", "known": ["base cases", "progress toward them"], "steps": [
        {"title": "A frame per call", "detail": "What a call keeps on the stack while it waits for the next."},
        {"title": "The stack has a limit", "detail": "How deep 1 MB of stack goes for a small function."},
        {"title": "No base case: overflow", "detail": "Why it crashes rather than looping forever."},
    ]}  # fmt: skip
    block = lambda kind, o: f"```{kind}\n{json.dumps(o)}\n```"  # noqa: E731
    turns: list[tuple[str, str, dict | None]] = [
        ("user", "Why does deep recursion crash? My sum works for small n and dies for big ones.", None),
        ("assistant", "Two quick questions first, so I start from what you already have.\n\n"
                      + "\n\n".join(block("check", c) for c in probe), None),
        ("user", "", {"cards": [
            {"index": 0, "question": probe[0]["question"], "choice": 2, "answer": probe[0]["choices"][2],
             "thinking": "Each one is still waiting for the one it called", "confidence": 70},
            {"index": 1, "question": probe[1]["question"], "choice": 0, "answer": probe[1]["choices"][0],
             "thinking": "Nothing stops it, so it keeps calling", "confidence": 80},
        ], "reading": "Is the stack the same as the heap?"}),
        ("assistant", "You've got the frames: all three are waiting. The second one is the interesting miss: you "
                      "were 80% sure it loops forever, and that's the idea we'll take apart. (The heap is a "
                      "different region: we'll come to it in step 2.)\n\nHere's the plan:\n\n"
                      + block("roadmap", plan), None),
        ("user", "", {"roadmap": {"accepted": True, "note": ""}}),
        ("assistant", "Step 1. Before I say anything about frames, a prediction.\n\n"
                      + block("check", {"label": "Predict", "question": "`sum(n)` adds `n` to `sum(n - 1)`. When "
                                        "`sum(4)` is called, what does its frame have to keep until `sum(3)` "
                                        "returns?", "placeholder": "What would be lost if the frame didn't keep it?",
                                        "ideas": ["stack-frames"]})
                      + "\n\n" + block("roadmap", {**plan, "at": 1}), None),
    ]  # fmt: skip
    asked = None
    for i, (role, text, answers) in enumerate(turns):
        sent = Answers.model_validate({"message_id": asked, **answers}) if answers else None
        m = Message(conversation_id=conv.id, role=role, status="ready", text=answers_text(sent) if sent else text,
                    answers=sent.model_dump() if sent else None, created_at=now - timedelta(minutes=9 - i))  # fmt: skip
        s.add(m)
        s.flush()
        asked = m.id


def app(folder: Path, static_dir: Path | None, agent_url: str | None, shared_dir: Path | None = None):
    """The demo kept in `folder`, as an app to serve. `shared_dir`: where the agent container's folders are, if
    not in it."""
    settings = Settings(config_path=prepare(folder), data_dir=folder / "data", shared_dir=shared_dir,
                        static_dir=static_dir if static_dir and static_dir.is_dir() else None, sync_on_start=True,
                        agent_url=agent_url, demo=True, docker=bool(os.environ.get("SCHOOL_DOCKER")))  # fmt: skip
    from .main import create_app

    return create_app(settings)


def forget(shared: Path) -> list[str]:
    """Deletes the agent's notes on the demo's courses from its workspace (`shared`/agent-workspace/notes), which
    your own dashboard's agent shares, so it never takes them for yours. The demo tells the agent to keep nothing
    (prompts.DEMO); this is for anything it kept anyway. Returns the names deleted."""
    notes = shared / "agent-workspace" / "notes"
    gone = []
    for path in sorted(notes.iterdir()) if notes.is_dir() else []:
        if not NOTES.search(path.name):
            continue
        try:
            if path.is_dir() and not path.is_symlink():
                shutil.rmtree(path)
            else:
                path.unlink()
        except OSError:
            continue  # then it stays, as it would have without this
        gone.append(path.name)
    return gone


def run(folder: Path, host: str, port: int, static_dir: Path | None, agent_url: str | None) -> None:
    """Serve the demo kept in `folder`."""
    uvicorn.run(app(folder, static_dir, agent_url), host=host, port=port)


def main() -> None:
    chosen = os.environ.get("SCHOOL_DEMO_DATA")
    root = Path(chosen) if chosen else Path(tempfile.mkdtemp(prefix="school-demo-"))
    if chosen and root.exists() and any(p.name != "demo" for p in root.iterdir()):
        raise SystemExit(f"{root} already holds other data; point SCHOOL_DEMO_DATA at an empty folder.")
    static = Path(os.environ["STATIC_DIR"]) if os.environ.get("STATIC_DIR") else STATIC
    port = int(os.environ.get("PORT") or 8765)
    print(f"The demo, on made-up data: http://localhost:{port}" + ("" if static.is_dir() else
          "  (build the frontend first, or run npm run dev in frontend/ and open http://localhost:5173)"))  # fmt: skip
    try:
        run(root / "demo", os.environ.get("HOST") or "127.0.0.1", port, static, os.environ.get("AGENT_URL") or None)
    finally:
        if not chosen:
            shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    main()
