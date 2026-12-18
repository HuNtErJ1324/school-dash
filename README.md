# School dashboard

What's due across Canvas, Gradescope and UW CSE course calendars, on one self-hosted page
that's reachable only over Tailscale. An agent that has read your course materials makes a
plan for each day, writes briefs for upcoming assignments, and tutors you, in chat or on a
whiteboard you share with it.

I built it for my own courses at the University of Washington, so the sources speak UW's Canvas,
Gradescope and CSE course sites, but any iCalendar feed works, and a new source is one module.

## Screenshots

All from the demo (made-up courses and data, see below).

![The board: today's plan, what's due next with a countdown, and today's calendar](docs/board.webp)

| | |
|---|---|
| ![A tutoring session: the tutor asks for the base case before looking at the code](docs/tutor.webp) | ![A session's canvas: an induction proof in handwriting, the problem pinned at the top right, and the tutor's note pointing at the stuck line, with the chat beside it](docs/canvas.webp) |

## Try the demo

```bash
cd frontend && npm install && npm run build && cd ..
cd backend
python -m venv .venv
.venv/bin/pip install -e .           # Windows: .venv\Scripts\pip
.venv/bin/python -m app.demo         # http://localhost:8765
```

Every course, deadline, grade and message in the demo is made up: three courses (DEMO 101, 202 and
303), a day's plan, a tutoring session, and a whiteboard partway through a proof. It reads no `.env` or `config.yaml`, never contacts
Canvas or Gradescope, and runs without the agent, so planning, questions and new tutoring messages
say the agent isn't set up. Its data goes to a temp folder that's deleted when you stop it with
Ctrl+C; set `SCHOOL_DEMO_DATA` to keep it somewhere else (the demo refuses a folder that already
holds other data). Skip the frontend build and it serves the API only; run `npm run dev` in
`frontend/` and open http://localhost:5173 instead.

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

## Using the board

- Tick the circle next to anything due to mark it done. The **⋯** menu pins it to the top
  of Up next, adds a note, or hides it ("Show hidden items" at the bottom brings them back).
- Past due lists assignments you haven't ticked off. Canvas's feed doesn't say what you've
  submitted, so ticking is how you tell it.
- **Edit board** lets you drag widgets by their title bar, resize them from the corner, add
  more (the same widget can appear twice with different filters, such as one Up next per
  course), change each one's settings, or remove it. Changes save to the server, so
  your laptop and phone show the same board. On a phone, widgets stack in the desktop
  board's reading order.

## Today's plan, briefs and questions

The `agent` container runs prime-agent, an agent harness, with its own persistent
home (sessions and memory), a workspace with instructions (`AGENTS.md`) and helpers
(`school.py`), a read-only snapshot of the dashboard's database, and the course library,
read-only. It gets the Claude API key (and a ChatGPT sign-in and an Ampersand key, if you give it
them) and nothing else: no cookies, no `.env`. The dashboard asks it for three things:

- **Today's plan**, every morning at `planner.time` and whenever you press **Plan again** (where
  you can add a note: "only two hours today"). Two to six concrete tasks sized to the hours you
  have (`planner.hours`), each with why it's today's, steps, and links to the spec section,
  slides or textbook pages that help. Tick tasks off as you go; a re-plan knows what you've done.
- **Briefs**, from any assignment's **⋯** menu (**Brief and questions**), and each morning for
  assignments and exams due within `planner.brief_days` that don't have one: what it asks, what
  to read first (with pages), a plan of attack with time estimates, what to watch out for, and
  what to ask in office hours.
- **Questions**, in the **Ask** widget, or about one item from its menu.
- **Tutoring**, on the **Tutor** page (`/tutor`): sessions for one course and, optionally, one exam or
  assignment, in one of four modes: Ask, Explain (step by step, checking you follow), Quiz me (practice
  questions one at a time, with feedback) and Exam review (what it covers, a plan, practice on weak spots).
  Sessions are kept, so you can pick one up again later; math renders properly ($\LaTeX$). The camera
  button attaches photos of your handwritten work (up to four a message; on a phone it offers the camera),
  and the agent looks at them and gives feedback on your work. Photos are stored upright, at most
  1600 px, without their metadata (no location), in `data/uploads/`.
- **Working a problem by hand**, on the **Canvas** page (`/canvas`): an [Excalidraw](https://excalidraw.com)
  whiteboard you share with the tutor. Name the problem ("HW 3 problem 2") and it finds it in your course
  materials and pins it over the canvas, or attach a photo of it. Write your work with a pen or stylus;
  **Help** (or the chat beside the canvas) sends the tutor a snapshot of the whole canvas, and it answers
  with notes in teal next to the step in question, arrows and circles, plus a line in the chat. Notes are
  hints and questions, never the next step done for you. Canvases save as you draw (`data/canvases/` holds
  their images) and keep their conversations. Excalidraw's fonts are served from the dashboard itself.
  Any Tutor session can open a canvas too: the canvas button, above the camera in the reply box, opens it full
  screen with the session's chat beside it (`/tutor/<id>/canvas`; ✕ goes back), so you can work a quiz
  question or an example by hand. The session keeps its
  mode; Help and messages sent from there carry a snapshot, and the tutor can pin a problem over the
  canvas for you to work. Deleting the session deletes its canvas.
- **Talking instead of typing**, in any reply box once the `speech` container (or Hex, below) is running. The mic
  beside **Send** records you (tap it again when you're done) and puts what you said in the box, for you to check and
  send. Whisper is told your course names and the session's topic first, so it spells "semaphore" and "Riemann" the
  way your courses do. The speaker in a reply's corner reads it aloud, and the headphones button reads every reply as
  it arrives (on that device, until you turn it off), so you can work on the canvas, pen in hand, and listen. Math is
  said the way a teacher would say it ("the limit as n goes to infinity of 1 over n"); diagrams and code are
  mentioned, not read. The voice and its speed are `voice:` in config.yaml. When nothing can take dictation, the mic
  hides; when the speech container isn't answering, replies are read in the browser's own voice. Recordings go to
  the speech container or Hex, both on your server, and nowhere else, and nothing keeps them.

  If you run [Hex](https://github.com/anomalyco/hex) on the server's desktop, it can write down what you say
  instead: it's about four times as fast, and it uses the model Hex dictates with, so the GPU holds one copy of it.
  Run Hex once, `mkdir data/hex`, and set `COMPOSE_PROFILES=hex` in .env to turn on the `hex` service. Hex can't be
  told your course names, and it runs only while you're logged in to the desktop. Whisper writes down what you say
  only while Hex isn't running, and never while it is, even when Hex is busy; `voice.stt_model: ""` in config.yaml
  turns Whisper off, and then the mic hides while Hex isn't running. The page sends recordings as 16 kHz WAV, which
  Hex needs.
- **Diagrams**, in any answer or brief, without your asking: when a picture would carry an idea better than a
  paragraph (a page table, a recursion tree, a region of integration), the agent draws one, and when watching it
  move would teach more (a page-table walk, rectangles narrowing under a Riemann sum), it's interactive, with
  buttons and sliders. They're plain SVG or use D3, p5.js, three.js or KaTeX, which the dashboard serves itself
  (`/viz/`). Each runs sealed in a frame of its own: it can't read the dashboard or reach the network, and loads
  nothing but those libraries. If one breaks, it shows the error and its code. **Full screen** opens it larger.
  To offer the agent another library, add it to `VIZ` in `frontend/vite.config.ts` and to "Diagrams" in its
  instructions (`runner.py`).

How it tutors follows TutorMoments ([Zhang et al., 2026](https://tutormoments.allen.ai/static/paper/tutormoments-preview.pdf)),
which found that LLM tutors left to their defaults over-scaffold (do the student's thinking) and rarely
push for rigor, and that spelling out the trade-off fixes most of it. So the agent's instructions put every
reply on one dial: scaffold, lightest support first, when you're stuck or holding a misconception; push for
rigor (why, a harder version, do it alone) when you're getting it right. It says plainly when an answer is
right, and once you've shown you understand what you came for, it sums up the takeaway and stops asking.
Explain sessions start from what you already know, quizzes get harder as you get them right, and exam reviews
test you before explaining anything. In a session, **I'm stuck**, **Harder one** and **Let me try alone** tell it
where you are in one tap. Briefs give a ready check and a work plan.

Homework, labs, psets and other assignments get the same help as practice material: the tutor works
through them with you, checks your answers and reasoning, and reviews and debugs your code. Its citations
(`doc:41#page=12`) open the document at that page. Each plan, brief and answer records what it cost, and
`/api/agent` totals the month.

It can also search the web, for what the library doesn't cover (tool docs, error messages, background),
if you give prime-agent a [Serper](https://serper.dev) key: run
`docker compose exec -w /workspace agent /opt/prime-agent/bin/prime-agent`, type `/mcp`, choose
**Serper (web search)** and paste the key, then `/quit`. The key stays in prime-agent's own settings in
`data/agent-home/`. The course library comes first.

**When the Claude credits run out**, a ChatGPT Plus/Pro subscription can stand in (`agent.backup`, GPT-6.2
Sol unless you pick another). Sign in once on the server's own desktop, since ChatGPT's sign-in returns to
`localhost:1455` on the machine with the browser: run `PRIME_AGENT_CODING_AGENT_DIR=~/chatgpt-login
prime-agent --no-session`, type `/login`, choose ChatGPT Plus/Pro, sign in, and `/quit`. Then copy the
`openai-codex` entry of `~/chatgpt-login/auth.json` into `data/agent-home/.prime/agent/auth.json` (keep it
mode 600) and delete `~/chatgpt-login`. From then on, when Claude says the account is out of credit, the backup
answers in the same conversation, and Claude is tried again half an hour later. The subscription's usage
limits apply, and its answers count as free in the month's total.

**Picking a model.** The model name at the top right opens the Models menu. It has two picks: one for
**tutor chats** (what new Ask and Tutor sessions start on) and one for **plans and briefs**. Both can be
Claude or ChatGPT (GPT-6.2 Sol or GPT-6.2 Astra: `agent.backup` and `agent.extra`), and tutor chats can
also be [Ampersand's tutor](https://ampersand.humansand.ai/docs/) (Humans&). Each Tutor session shows its model under its title and can switch it there. The model you
switch to gets the conversation so far, and once a session has used more than one model, each answer is
labelled with the one that wrote it. Picks are kept in `data/models.json`.

Ampersand's tutor (`agent.ampersand`, `ampersand-tutor-v0.1`) only reads and writes text, through
Ampersand's own sessions API. It can't open the library, search the web, look at photos, or save plans.
Instead, each new session gets the dashboard's tutoring guidance, the session's mode, course and item, the
agent's notes on you for that course (`notes/<course>.md`), and the text of the item's documents (up to
about 30k tokens) in its instructions. Messages with photos or a canvas snapshot go to the plans model and
say so. To set it up, put your key in `.env` as `AMPERSAND_API_KEY` and run `docker compose up -d agent`.
Its prices (per million tokens: $1 input, $0.20 cached input, $5.20 output) go into each answer's cost,
and the Models menu shows the credit left on the account. `agent.ampersand_effort` (`low`, `high`, `max`)
sets how much it thinks per reply.

## The library

What the agent reads, under `data/library/`, with a text version of each file (PDF pages marked
`--- page N ---`) and an `INDEX.md` it starts from:

- **Course sites:** every course's `links.site` in config.yaml, plus any `library.sites`: the
  pages, the PDFs and text files they link (lecture slides prefer the inked versions), and the
  Google Slides and Docs they link, when those are shared publicly.
- **Canvas** (with the `canvas` source set up): syllabi, assignment descriptions, pages, and the
  files that modules, pages and descriptions link to. It uses the canvas source's session
  cookie, so it stops when that expires, like the source does.
- **Yours:** **Add to library** in the Library widget takes PDF, Word, PowerPoint and text files,
  several at once or a whole folder (each titled by its path in it; hidden folders like `.git` are
  left out), or pasted text: your textbook, lab specs from the course repository, notes on what an
  exam covers.

The library is read a minute after the server starts and every `library.interval_hours`;
unchanged files aren't downloaded again.

## Run it locally

```bash
cd backend
python -m venv .venv
.venv/bin/pip install -e ".[dev]"     # Windows: .venv\Scripts\pip
.venv/bin/python dev.py               # API on :8765, using config.dev.yaml
```

```bash
cd frontend
npm install
npm run dev                           # http://localhost:5173
```

`dev.py` uses your `config.yaml` (with secrets from `.env`) if you've made one. Otherwise it
falls back to `config.dev.yaml`: made-up demo items, no accounts needed. Run the tests with `.venv/bin/python -m pytest` in `backend/`. There's no agent locally
unless you set `AGENT_URL` to a running runner (`python -m app.agent.runner`, which needs
prime-agent and `ANTHROPIC_API_KEY`).

## Deploy on a home server

1. In the Tailscale admin console, turn on MagicDNS and HTTPS certificates (the DNS page),
   then create an auth key (Settings → Keys → Generate auth key; not reusable, not
   ephemeral). The key is required: without one the container prints a login link but
   gives up on it after about a minute and starts over with a new one.
2. `cp .env.example .env` and fill in `TS_AUTHKEY` and `CANVAS_FEED_URL`, and for the agent
   `ANTHROPIC_API_KEY`, `PRIME_AGENT_DIR` (where prime-agent is installed) and your `PUID`/`PGID`.
3. `cp config.example.yaml config.yaml` and edit it (your section, course colors, your hours).
4. For voice, the `speech` container needs the server's NVIDIA GPU (4 GB of video memory is enough): install the
   NVIDIA driver, 575 or newer, and the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)
   (then `sudo nvidia-ctk runtime configure --runtime=docker` and `sudo systemctl restart docker`). Check that
   containers see the GPU with `docker run --rm --gpus all ubuntu nvidia-smi`. On an older driver, use the image
   tag `0.9.0-rc.3-cuda-12.4.1`. With no GPU, see the `speech` service's comment in `docker-compose.yml`. For
   dictation through Hex, see "Talking instead of typing" above.
5. `mkdir -p data/agent-home data/agent-workspace data/snapshot data/library data/uploads` (so these are
   yours, not root's; add `data/hex` for Hex), then `docker compose up -d --build`. The speech container downloads its models (about
   2 GB) the first time; `docker compose logs -f speech` shows when it's ready.
6. Open `https://school.<your-tailnet>.ts.net`. On your phone, use Share → Add to Home
   Screen to get it as an app.

After editing `config.yaml`, run `docker compose restart app`. After changing `.env`, run
`docker compose up -d` (a restart doesn't re-read it). To update, pull and run
`docker compose up -d --build`. No port is published on the host: if a device isn't on
your tailnet, it can't reach the dashboard. In the admin console, turn off key expiry for
the `school` machine, or it drops off your tailnet after 180 days.

Everything the dashboard keeps is in `data/`: the database (`dashboard.db`), the library, pasted
session cookies (`cookies.json`), and the agent's home and workspace. That's the folder to back up.

## Where the data comes from

| Source type | What it reads | Notes |
|---|---|---|
| `canvas_feed` | Canvas → Calendar → **Calendar Feed** link | Every course's due dates. No token needed. No submission status. |
| `cse_calendar` | A CSE course's `calendar/calendar-<name>.ics` feeds (linked from `subscribe.html`) | Understands createcal's event types. Builds IDs from content because createcal regenerates UIDs on every rebuild. |
| `ics` | Any iCalendar URL or file | Use `id_from: content` for feeds whose UIDs change between rebuilds. |
| `gradescope` | Your Gradescope course pages | Scores, submitted/missing, and exact due and late-due times. Login is NetID-only, so it uses a browser `Cookie` header, which expires. |
| `canvas` | Canvas REST API | Every assignment with your score, status and assignment group. UW doesn't issue tokens, so it accepts a browser `Cookie` header, which expires. |
| `demo` | Nothing | Made-up items, some graded, for trying the UI. |

The sync status in the header shows each source's last run and any error.

### Getting a session cookie (Gradescope, Canvas API)

Sessions expire (Canvas's after a few days). When one does, a notice at the top of the dashboard says
so, with a box to paste a fresh cookie; the header's source list has the same box for each source at
any time. Open the site logged in, press F12, open **Network** and reload, then right-click the
request for the page itself (`www.gradescope.com`) → **Copy → Copy as cURL**, and paste that. The
request's **Request Headers → cookie** value works too, alone or as the whole `Cookie:` line.

The dashboard checks it with one request to the site, keeps it in `data/cookies.json` (readable only
by the app's user, and not in the database the agent gets a copy of), and syncs with it right away,
Canvas's documents too. It never shows a cookie back. A cookie is as powerful as your login; the
dashboard only reads pages with it. Anyone on your tailnet can paste one, since the dashboard has no
login of its own, but nobody can read one out.

`.env` works too (`GRADESCOPE_COOKIE=...`, `CANVAS_COOKIE=...`, then `docker compose up -d`). A
pasted cookie wins over the one in `.env` until that one changes; then the newer `.env` one wins.

## The same assignment from several sites

Canvas, Gradescope and a course calendar often list the same homework. The dashboard shows one
item when they're in the same course and either share an id (Canvas's API and its calendar feed
do), or have titles naming the same work ("HW3" and "Homework 3"; not "Lab 2 Part 1" and "Lab 2
Part 2") due within a day and a half of each other. The merged item takes the most informative
status (graded beats submitted beats missing), the timed due date over a calendar's all-day one,
and the score from whoever has it. Its **⋯** menu links to each site's copy, and offers
**Keep these separate** when two things were wrongly merged. Marking a merged item done, pinned
or hidden applies to every copy, so the mark survives if the match changes later.

## Grade estimates

Give a course `grading.categories` in `config.yaml` (see `config.example.yaml`). Each graded item
goes to the category matching its title (or its Canvas assignment group), and the **Grades**
widget weights the categories that have grades so far. It says how much of the course grade
that covers, since early in the quarter an estimate can rest on a small share. Courses
without weights get a plain points total. Scores come from Gradescope and the Canvas API source.

## Quarters

Every course belongs to a quarter: Canvas's term ("Autumn 2026"), Gradescope's ("Fall 2026") or a
course site's address (`.../cse410/26au/`) says which, and for a course none of them place, its
dates do. The dashboard opens on today's quarter. Between quarters, before the next quarter's
courses appear anywhere, it stays on the last one.

The picker under the date shows another quarter for the rest of that browser tab: its courses,
grades, library and tutoring sessions. Deadlines, the calendar and today's plan are always about
now, so a past quarter leaves them empty. A notice says which quarter you're looking at, with a
way back.

When a new quarter starts, Canvas and Gradescope pick up the new courses on their own. In
config.yaml, add each new course's links and grading weights, and a `cse_calendar` source for
each new course site; last quarter's entries can stay. Give a course `quarter: 27wi` only if
nothing else places it. Course colors go to the current quarter's courses first.

## Adding a source

Write a module in `backend/app/sources/` and import it in `sources/__init__.py`:

```python
class MyConfig(BaseModel):
    url: str

@register
class MySource(Source[MyConfig]):
    type = "my_source"          # what config.yaml's `type:` refers to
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

## Roadmap

1. **Skeleton:** Canvas feed, CSE calendars, Up next, Today, Docker + Tailscale. *(done)*
2. **Your state and the grid:** mark done/hide/pin/notes, drag-and-drop layouts saved on
   the server, week view, course cards. *(done)*
3. **Grades and Gradescope:** Gradescope adapter (session cookie, since login is NetID-only),
   dedupe across sources, grade estimates from course weights. *(done)*
4. **The agent:** course library, daily plan, assignment briefs, questions. *(done)*
5. **Tutoring:** Tutor sessions, the shared canvas, and a [replay evaluation](eval/tutoring/) of
   the tutoring guidance against TutorMoments. *(done)*
6. **Later:** Ed announcements, notifications, workload heatmap.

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

## License

MIT, see [LICENSE](LICENSE). The bundled fonts are under the SIL Open Font License 1.1
([frontend/src/fonts/](frontend/src/fonts/)); the whiteboard is [Excalidraw](https://github.com/excalidraw/excalidraw) (MIT).
