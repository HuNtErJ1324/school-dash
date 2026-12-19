# The planner and tutor

Turning it on is one line in `.env` (`ANTHROPIC_API_KEY=...`, then `docker compose up -d`; see [Set it up for
your own courses](setup.md#the-planner-and-tutor)). This page is what it does, and the optional extras.

The `agent` container runs prime-agent, an agent harness, built into the image, with its own persistent
home (sessions and memory, in `data/agent-home/`), a workspace with instructions (`AGENTS.md`) and helpers
(`school.py`), a read-only snapshot of the dashboard's database, and the course library, read-only. It gets
the Claude API key (and a ChatGPT sign-in and an Ampersand key, if you give it them). It has no access to your
cookies or `.env` file. Without a key it waits: its log says so (`docker compose logs agent`), and so does
**Setup** in the dashboard. With one, the log says when it starts and finishes setting up its Python (the first
time, a minute or two), and has a line for each request: who answered and how long it took, or why it failed. If
Claude rejects the key, **Setup** and **Models** say so for the next ten minutes, or until you fix it in `.env`
and run `docker compose up -d`.

The demo uses the same home and workspace, so each of its requests tells the agent that the courses and the
student are made up and to save nothing to its memory or `notes/`. Any notes on the demo's courses it keeps anyway
are deleted when your own dashboard starts.

- **Today's plan**, every morning at `planner.time` and whenever you press **Plan again** (where
  you can add a note: "only two hours today"). Two to six concrete tasks sized to the hours you
  have (`planner.hours`), each with why it's today's, steps, and links to the spec section,
  slides or textbook pages that help. Tick tasks off as you go; a re-plan knows what you've done.
  `planner.auto: false` makes plans and briefs only when you ask (the demo does this).
- **Briefs**, from any assignment's **⋯** menu (**Brief and questions**), and each morning for
  assignments and exams due within `planner.brief_days` that don't have one: what it asks, what
  to read first (with pages), a plan of attack with time estimates, what to watch out for, and
  what to ask in office hours.
- **Questions**, in the **Ask** widget, or about one item from its menu.
- **Tutoring** on the **Tutor** page (`/tutor`) offers five modes. **Ask** answers a question.
  **Explain** checks what you know and teaches in small steps. **Practice** gives you problems
  with hints on request. **Quiz me** asks up to three questions from memory, one at a time.
  **Exam review** checks what you can do and builds a plan around gaps.
  You can start a check from a course, a plan task, a brief, a grade with points lost or a library
  document with extracted text. On a question card, send an answer or just your thinking.
  Optionally say how confident you are or add a question. Concept keys stay hidden until you answer.
  The session recap uses the latest recorded check for each idea to show what you got right
  alone, what took help and what to revisit. Sessions are saved and math renders in $\LaTeX$. The camera
  button attaches photos of your handwritten work (up to four a message; on a phone it offers the camera),
  and the agent looks at them and gives feedback on your work. Photos are stored upright, at most
  1600 px, without their metadata (no location), in `data/uploads/`.
- **The concept map**, at `/tutor/map`: per course, the ideas you've worked on with the tutor, as short claims
  with arrows from what each builds on. Each is *shown* (you used it on your own), *taught* (explained, not yet
  used alone) or *shaky* (missed, or right for reasons that don't hold up), with every check's result and how
  sure you were. A wrong answer at 70% confidence or higher is flagged as a confident miss.
  Pick ideas to practice, ask for an explanation or override a status.
- **Due for review** on Today's plan, Tutor and the map offers up to three ideas per course at a
  time, starting with confident misses. A new idea, a miss or a guided answer comes back the next
  day. Independent successes on distinct local days increase the gap to 1, 3, 7, 14 and then 30
  days. These intervals are practical defaults. Repeating the same problem today, leaving a card
  ungraded or a past result with unknown assistance can't increase the gap.
- **Working a problem by hand**, on a Tutor session's canvas: an [Excalidraw](https://excalidraw.com) whiteboard
  you share with the tutor. The canvas button, above the camera in the reply box, opens it full screen with the
  session's chat beside it (`/tutor/<id>/canvas`; ✕ goes back). Write your work with a pen or stylus; **Help**
  (or the chat beside the canvas) sends the tutor a snapshot of the whole canvas, and it answers with notes in
  teal next to the step in question, marks, arrows and circles, plus a line in the chat. Notes are hints and
  questions, never the next step done for you. The session keeps its mode, and the tutor can pin a problem over
  the canvas for you to work (name one, like "HW 3 problem 2", and it finds it in your course materials).
  Canvases save as you draw (`data/canvases/` holds their images), and deleting the session deletes its canvas.
  Excalidraw's fonts are served from the dashboard itself.
- **Diagrams**, in any answer or brief, without your asking: when a picture would carry an idea better than a
  paragraph (a page table, a recursion tree, a region of integration), the agent draws one, and when watching it
  move would teach more (a page-table walk, rectangles narrowing under a Riemann sum), it's interactive, with
  buttons and sliders. They're plain SVG or use D3, p5.js, three.js or KaTeX, which the dashboard serves itself
  (`/viz/`). Each runs sealed in a frame of its own: it can't read the dashboard or reach the network, and loads
  nothing but those libraries. If one breaks, it shows the error and its code. **Full screen** opens it larger.
  To offer the agent another library, add it to `VIZ` in `frontend/vite.config.ts` and to "Diagrams" in its
  instructions (`backend/app/agent/runner.py`).

| | |
|---|---|
| ![A tutoring session: the tutor asks for the base case before looking at the code](tutor.webp) | ![A session's canvas: an induction proof in handwriting, the problem pinned at the top right, and the tutor's note pointing at the stuck line, with the chat beside it](canvas.webp) |

## How the tutor gives feedback

Try a step from memory before opening your notes. **Hint** asks for the smallest useful cue.
**Similar example** asks for a worked example on a different problem so you can finish yours.
The tutor is prompted to identify the first error, let you retry and then explain a correction
if you still need it. **Wrap up** asks for a recap of what you did alone, where you needed help
and what to try next.

The design draws on [research on retrieval and spacing](https://www.nature.com/articles/s44159-022-00089-1),
[the IES practice guide on worked examples and self-explanation](https://ies.ed.gov/ncee/WWC/Docs/PracticeGuide/20072004.pdf)
and [TutorMoments](https://tutormoments.allen.ai/) on adapting support. Separating guided
corrections from independent recall responds to [Bastani et al.'s study of performance with
and without AI help](https://pmc.ncbi.nlm.nih.gov/articles/PMC12232635/). The short steps,
question cards and map also draw on Eero Alvar's LearnHarness. The tutor judges answers and
can make mistakes. The review dates are suggestions, and you can edit the map.

Homework, labs, psets and other assignments get the same help as practice material: the tutor works
through them with you, checks your answers and reasoning, and reviews and debugs your code. Its citations
(`doc:41#page=12`) open the document at that page. Each plan, brief and answer records what it cost, and
`/api/agent` totals the month.

## The library

What the agent reads, under `data/library/`, with a text version of each file (PDF pages marked
`--- page N ---`) and an `INDEX.md` it starts from:

- **Course sites:** every course's `links.site` in the config, plus any `library.sites`: the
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

## Web search

The agent can also search the web, for what the library doesn't cover (tool docs, error messages, background),
if you give prime-agent a [Serper](https://serper.dev) key: run
`docker compose exec -w /workspace agent prime-agent`, type `/mcp`, choose **Serper (web search)** and paste
the key, then `/quit`. The key stays in prime-agent's own settings in `data/agent-home/`. The course library
comes first.

## Models and sign-in

**Claude** (`agent.model`, your `ANTHROPIC_API_KEY`) runs everything out of the box: plans, briefs and
new Ask and Tutor chats. **Models** in the header picks the model for tutor chats and the one for plans
and briefs separately. Saved picks in `data/models.json` take precedence over config. With `agent.tutor`
left at `""`, new chats follow the plans model. Existing sessions keep their model. Change it under the
session title to hand the conversation so far to another model.

**ChatGPT** (a Plus or Pro subscription) is opt-in. It's the backup that answers in the same conversation
when Claude runs out of credit or there's no key (`agent.backup`, GPT-6.2 Sol by default; Claude is tried
again half an hour later), and you can pick it on purpose in **Models**. Set `agent.tutor:
openai-codex/gpt-6.3-astra` to start new chats on [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra),
or list more models in `agent.extra`. It needs prime-agent signed in to ChatGPT, and ChatGPT's sign-in
returns to `localhost:1455` on the machine with the browser, so sign in outside the container, on a computer
with a browser and prime-agent ([its installer](https://app.primeintellect.ai/prime-agent/install.sh)): run
`PRIME_AGENT_CODING_AGENT_DIR=~/chatgpt-login prime-agent --no-session`, type `/login`, choose ChatGPT
Plus/Pro, sign in, and `/quit`. Then copy the `openai-codex` entry of `~/chatgpt-login/auth.json` into
`data/agent-home/.prime/agent/auth.json` (keep it mode 600) and delete `~/chatgpt-login`. Until then the
backup never stands in and isn't in **Models**, and a ChatGPT model you list or pick says it needs signing in. The subscription's usage limits apply,
and its answers count as free in the month's total.

**[&Tutor v0.2](https://ampersand.humansand.ai/docs/)** and **&Tutor v0.1** (Humans& Ampersand) are
opt-in too, through Ampersand's text-only sessions API. Set `agent.ampersand: ampersand-tutor-v0.2`
in the config (it offers both versions in **Models**), put `AMPERSAND_API_KEY` in `.env` and run
`docker compose up -d`. The menu shows remaining credit when available. `agent.ampersand_effort` accepts
`low`, `high` or `max`.

Each version keeps a separate session. Ampersand receives the tutoring instructions, course
and item context, relevant map entries, course notes and extracted text from the selected
document or linked assignment documents. It can report results for submitted question cards
to the dashboard, which validates them before updating the map. It can't browse the library
or web, save plans, or see pictures. The plans model handles photos and canvas messages.

## prime-agent's version

The image installs prime-agent with its official installer, at the version the dashboard is tested with
(`PRIME_AGENT_VERSION` in the [Dockerfile](../Dockerfile)); the installer checks the download against the
release's checksums. To try another, rebuild with
`docker compose build --build-arg PRIME_AGENT_VERSION=x.y.z`, then `docker compose up -d`.
`docker compose exec agent prime-agent --version` says which one is running. On a Linux server that has
prime-agent installed already, [docker-compose.override.example.yml](../docker-compose.override.example.yml)
runs the agent on that one instead.
