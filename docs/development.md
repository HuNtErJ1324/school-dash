# How it's built

The architecture, the demo, running from source, and how to add a source or a widget. To just run it, see
the [quick start](../README.md#quick-start).

## How it works

```
canvas feed ──┐                     ┌─────────────── docker compose ───────────────┐
gradescope ───┤                     │                                              │
cse calendars ┼──▶ source adapters ─┼▶ SQLite ◀─ FastAPI ─ React UI                │
any .ics ─────┘   (backend/app/     │  (dedupe,   │   ▲                          │
                   sources/)        │   grades)   │   └─ tailscale serve (HTTPS) ┼──▶ laptop / phone
course sites ─┐                     │             │                              │
canvas files ─┼──▶ library ─────────┼▶ data/library    snapshot, /ask            │
your uploads ─┘   (backend/app/     │      │              │                      │
                   library/)        │      ▼              ▼                      │
                                    │   agent container: prime-agent, read-only  │
                                    └──────────────────────────────────────────────┘
```

- **Sources** (`backend/app/sources/`) each fetch one place and return items in one shape:
  `kind`, `title`, `due_at` or `starts_at`, `course`, `status`. Sync upserts them by
  `(source, source_id)` and marks anything that disappeared inside the fetched window as removed.
- **Widgets** (`frontend/src/widgets/`) each send the same item query (time window, kinds,
  courses, sources, status) and differ only in how they draw the results.
- **Your state** lives apart from synced data, so syncs never overwrite it. That covers
  per-item done/hidden/pinned/note (`overlays` table) and the board's widgets, options
  and layout (`boards` table).
- **The agent** (`backend/app/agent/`): the app asks the agent runner (`runner.py`, the `agent` service) for
  plans, briefs and answers; the runner runs prime-agent in its workspace and hands back what it saved.

One image runs both services ([Dockerfile](../Dockerfile)): the web UI built with Node, prime-agent from its
installer at a pinned version, and the Python app. Its entrypoint, [docker/run-as-owner](../docker/run-as-owner),
runs each service as the owner of `data/`. The app's command, `python -m app.serve`
([serve.py](../backend/app/serve.py)), serves your dashboard on `config/config.yaml`, or the demo while there's
none, kept in `data/demo` (its config, database and model picks) and sharing the agent's folders in `data/`.
Its requests tell the agent to keep nothing from it (`DEMO` in [prompts.py](../backend/app/agent/prompts.py)), and
your dashboard deletes any notes on the demo's courses when it starts (`demo.forget`). The demo looks for your
config every two seconds and makes way for it once it's there.

## The demo, without Docker

With Python 3.12+ and Node 22+:

```bash
cd frontend && npm install && npm run build && cd ..
cd backend
python -m venv .venv
.venv/bin/pip install -e .           # Windows: .venv\Scripts\pip
.venv/bin/python -m app.demo         # http://localhost:8765
```

Every course, deadline, grade and message in the demo is made up: three courses (DEMO 101, 202 and
303), a day's plan, tutoring sessions (one with answered question cards and a roadmap), a concept map,
and a whiteboard partway through a proof. It reads no `.env` or config, never contacts Canvas or
Gradescope, and runs without the agent unless you set `AGENT_URL` to a running agent runner, so planning,
questions and new tutoring messages say the agent isn't set up. Its data goes to a temp folder that's deleted
when you stop it with Ctrl+C; set `SCHOOL_DEMO_DATA` to keep it somewhere else (the demo refuses a folder that
already holds other data). `PORT` and `HOST` change where it listens. Skip the frontend build and it serves the
API only; run `npm run dev` in `frontend/` and open http://localhost:5173 instead.

## Run from source

```bash
cd backend
python -m venv .venv
.venv/bin/pip install -e ".[dev]"     # Windows: .venv\Scripts\pip
.venv/bin/python dev.py               # API on :8765
```

```bash
cd frontend
npm install
npm run dev                           # http://localhost:5173
```

`dev.py` uses your `config/config.yaml` (with secrets from `.env`) if you've made one. Otherwise it falls back
to `config/config.dev.yaml`: made-up demo items, no accounts needed. Unlike the demo above, it keeps its data
(in `data/dev/`) and reloads when you edit the code. There's no agent locally unless you set `AGENT_URL` to a
running runner (`python -m app.agent.runner`, which needs prime-agent and `ANTHROPIC_API_KEY`); the Docker
setup is the easy way to have one.

Port 8765 taken? Put `DEV_PORT=8766` in `.env`: `dev.py` listens there, and `npm run dev` sends `/api` there.
(`PORT` in `.env` is the Docker dashboard's port, which neither of them uses.)

## Tests

```bash
(cd backend && .venv/bin/python -m pytest)
(cd frontend && npm test && npm run build)
```

[CI](../.github/workflows/ci.yml) runs both, and builds the image and starts it as a fresh clone would: the
demo comes up, and the agent waits for a key.

## Adding a source

Write a module in `backend/app/sources/` and import it in `sources/__init__.py`:

```python
class MyConfig(BaseModel):
    url: str

@register
class MySource(Source[MyConfig]):
    type = "my_source"          # what the config's `type:` refers to
    Config = MyConfig           # validated from that entry's other keys
    default_interval = timedelta(hours=1)

    async def fetch(self, ctx: SourceContext) -> FetchResult:
        ...
        return FetchResult(items=[ItemIn(source_id=..., kind="assignment", title=..., due_at=...)])
```

`source_id` must stay the same across syncs: it's how the dashboard recognizes an item it has
seen before, and later how your done/notes state stays attached to it.

## Adding a widget

Write a component in `frontend/src/widgets/` that takes `{ options }`, then add an entry to
`widgets/registry.tsx` with its defaults, default size, and `fields`, the list its settings
form is generated from. It then shows up under Add widget. Overlay actions (`DoneToggle`,
`ItemMenu`, `NoteLine` in `frontend/src/items/`) work in any widget.

## Built with

- **Backend:** Python, [FastAPI](https://fastapi.tiangolo.com) and Uvicorn, SQLAlchemy on SQLite, Pydantic,
  httpx, [icalendar](https://github.com/collective/icalendar) and recurring-ical-events for the calendar
  feeds, Beautiful Soup and markdownify for course sites, [PyMuPDF](https://pymupdf.readthedocs.io) for PDFs
  and page images, Pillow for photos.
- **Frontend:** React and TypeScript on Vite, TanStack Query, react-grid-layout for the board,
  react-markdown with [KaTeX](https://katex.org) for math, [Excalidraw](https://github.com/excalidraw/excalidraw)
  for the shared canvas, and [D3](https://d3js.org), [p5.js](https://p5js.org) and
  [three.js](https://threejs.org) for the agent's interactive diagrams.
- **The agent:** prime-agent, an agent harness, running Claude (Opus) with a Python kernel and the
  course library, and optionally [Serper](https://serper.dev) for web search.
- **Hosting:** Docker Compose and [Tailscale](https://tailscale.com) (`tailscale serve`, no open ports).
- **Look:** the [Rosé Pine](https://rosepinetheme.com) palette, Departure Mono and CommitMono.
- **Evaluation:** [TutorMoments](https://github.com/allenai/tutormoments) (Allen AI) replays.

## Roadmap

1. **Skeleton:** Canvas feed, CSE calendars, Up next, Today, Docker + Tailscale. *(done)*
2. **Your state and the grid:** mark done/hide/pin/notes, drag-and-drop layouts saved on
   the server, week view, course cards. *(done)*
3. **Grades and Gradescope:** Gradescope adapter (session cookie, since login is NetID-only),
   dedupe across sources, grade estimates from course weights. *(done)*
4. **The agent:** course library, daily plan, assignment briefs, questions. *(done)*
5. **Tutoring:** Tutor sessions, the shared canvas, and a [replay evaluation](../eval/tutoring/) of
   the tutoring guidance against TutorMoments. *(done)*
6. **One command:** `docker compose up` brings up the demo, the planner and tutor, with a Setup sheet for the
   rest. *(done)*
7. **Later:** Ed announcements, notifications, workload heatmap.
