# School dashboard

What's due across Canvas, Gradescope and course calendars, on one self-hosted page. An agent that
has read your course materials makes a plan for each day, writes briefs for upcoming assignments,
and tutors you, in chat or on a whiteboard you share with it.

I built it for my own courses at the University of Washington, so the sources speak UW's Canvas,
Gradescope and CSE course sites, but any iCalendar feed works, and a new source is one module.

![The board as it first opens, in the demo: a banner saying the courses are made up with a link to set up your own, the Setup button, today's plan, and what's due next with a countdown](docs/board.webp)

## Quick start

You need [Docker](https://docs.docker.com/get-docker/): Docker Desktop on Windows and macOS, or on Linux,
Docker Engine 25 or newer with the Compose plugin (2.24 or newer). Then:

```bash
git clone https://github.com/HuNtErJ1324/school-dash.git
cd school-dash
docker compose up
```

Open http://localhost:8000. The first start builds the image, which takes a few minutes; later starts
take seconds. Ctrl+C stops it; `docker compose up -d` runs it in the background instead (and
`docker compose down` stops that).

It starts as the demo: three made-up courses (DEMO 101, 202 and 303) with deadlines and grades, a day's
plan, tutoring sessions, a concept map and a whiteboard partway through a proof. Nothing in it is real, and
it reads none of your accounts. **Setup**, in the header, says what's connected and the next step for each part; the
rest of this page is the same steps.

<img src="docs/setup.webp" width="420" alt="The Setup sheet in the demo: your courses and the planner and tutor not set up yet, each with its steps, the time zone, and the optional logins and Tailscale">

Two services come up: `app` (the dashboard, its scheduler and syncs) and `agent` (the planner and tutor,
with prime-agent built in); a third, `tailscale`, only if you turn it on. Everything they keep is in `data/`,
owned by you. The dashboard has no login of its own, so it's published on this computer only
(`127.0.0.1`); to reach it from your phone, see [Tailscale](#on-your-phone-over-tailscale) below.

- Port 8000 taken? Put `PORT=8001` in a `.env` file (`cp .env.example .env`) and run `docker compose up`
  again.
- Not on Pacific time? Put yours in `.env` the same way (`TZ=Europe/Berlin`), and in `config/config.yaml`'s
  `timezone` once you make it. **Setup** says if the dashboard's differs from your computer's.
- On Linux, the containers run as whoever owns `data/` (you, on a fresh clone). If it says `data/` isn't
  writable, set `PUID` and `PGID` in `.env` to your `id -u` and `id -g`.

## Connect your courses

One link is enough to start: your Canvas calendar feed, which has every course's due dates.

1. Copy the example config: `cp config/config.example.yaml config/config.yaml`. Its first setting,
   `timezone`, is Pacific time: put yours there if it isn't.
2. In Canvas, open **Calendar** and copy the **Calendar Feed** link (bottom right). Put it in `.env`
   (`cp .env.example .env` first if you haven't), since anyone with it can read your calendar:

   ```bash
   CANVAS_FEED_URL=https://canvas.example.edu/feeds/calendars/user_XXXX.ics
   ```

3. Run `docker compose up -d`.

The demo makes way for your own courses within a few seconds (it stays in `data/demo`, apart from your
data). Tick things off, pin them, and drag the widgets around with **Edit board**.

`config/config.yaml` is where everything else goes: your time zone, course names, colors, links and
grading weights, your hours for the planner, and more sources (Gradescope, the Canvas API, course
calendars, any `.ics` link), each with a commented example. After editing it, run
`docker compose restart app`. After editing `.env`, run `docker compose up -d` (a restart doesn't re-read it).

- [Where the data comes from](docs/sources.md): every source, session cookies for Gradescope and the Canvas
  API, and how the same assignment from several sites becomes one item.
- [Using the dashboard](docs/using.md): the board, grade estimates and quarters.

## The planner and tutor

They run on Claude. Make an API key at [platform.claude.com](https://platform.claude.com/settings/keys)
and add it to `.env`:

```bash
ANTHROPIC_API_KEY=sk-ant-...
```

Then `docker compose up -d`. The first time, the agent spends a minute or two setting up its Python (kept in
`data/agent-home`), and anything you ask meanwhile waits for it; `docker compose logs agent` says when it's
ready, and has a line for each request after. From then on, the dashboard makes **today's
plan** each morning (and when you press **Plan again**), writes **briefs** for upcoming assignments, answers
**questions**, and **tutors** you on the Tutor page, in chat or on a shared whiteboard. It works on the demo's
courses too, but the demo only plans when you ask, so it never spends on made-up courses by itself, and it tells
the agent to keep nothing in its memory or notes, so none of it carries over to your own courses. Each plan, brief
and answer records what it cost.

| | |
|---|---|
| ![A tutoring session: the tutor asks for the base case before looking at the code](docs/tutor.webp) | ![A session's canvas: an induction proof in handwriting, the problem pinned at the top right, and the tutor's note pointing at the stuck line, with the chat beside it](docs/canvas.webp) |

The agent runs in its own container, with prime-agent (an agent harness) built into the image, a read-only
copy of the dashboard's data and your course library, and only the keys it needs: no cookies, no `.env`.
[The planner and tutor](docs/agent.md) has the rest: what each part does, how the tutor gives feedback,
the course library, web search, and the optional ChatGPT and &Tutor models.

## On your phone, over Tailscale

The `tailscale` service puts the dashboard at `https://school.<your-tailnet>.ts.net` for your own devices,
with no port opened to anyone else. In the Tailscale admin console, turn on MagicDNS and HTTPS certificates,
make an auth key (Settings → Keys), and add to `.env`:

```bash
COMPOSE_PROFILES=tailscale
TS_AUTHKEY=tskey-auth-...
```

Then `docker compose up -d`. [Deploy on a home server](docs/deploy.md) has the details, and updating,
backups and moving from an earlier version.

## Development

To look around without Docker, the demo also runs on its own, with Python 3.12+ and Node 22+:

```bash
cd frontend && npm install && npm run build && cd ..
cd backend
python -m venv .venv
.venv/bin/pip install -e .           # Windows: .venv\Scripts\pip
.venv/bin/python -m app.demo         # http://localhost:8765
```

[How it's built](docs/development.md) covers the architecture, running from source with reload, the tests,
and adding a source or a widget.

## License

MIT, see [LICENSE](LICENSE). The bundled fonts are under the SIL Open Font License 1.1
([frontend/src/fonts/](frontend/src/fonts/)); the whiteboard is [Excalidraw](https://github.com/excalidraw/excalidraw) (MIT).
