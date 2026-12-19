# Where the data comes from

Each entry under `sources:` in `config/config.yaml` is one place the dashboard reads.
[Setting it up](setup.md#connect-your-courses) begins with a single `canvas_feed`; add more as you like,
and they're merged into one list. [config.example.yaml](../config/config.example.yaml) has a commented
example of each. After editing the config, run `docker compose restart app`.

I built it for my own courses at the University of Washington, so the sources speak UW's Canvas,
Gradescope and CSE course sites, but any iCalendar feed works, and a new source is one module.

| Source type | What it reads | Notes |
|---|---|---|
| `canvas_feed` | Canvas → Calendar → **Calendar Feed** link | Every course's due dates. No token needed. No submission status. |
| `cse_calendar` | A CSE course's `calendar/calendar-<name>.ics` feeds (linked from `subscribe.html`) | Understands createcal's event types. Builds IDs from content because createcal regenerates UIDs on every rebuild. |
| `ics` | Any iCalendar URL or file | Use `id_from: content` for feeds whose UIDs change between rebuilds. |
| `gradescope` | Your Gradescope course pages | Scores, submitted/missing, and exact due and late-due times. Login is NetID-only, so it uses a browser `Cookie` header, which expires. |
| `canvas` | Canvas REST API | Every assignment with your score, status and assignment group. UW doesn't issue tokens, so it accepts a browser `Cookie` header, which expires. |
| `demo` | Nothing | Made-up items, some graded, for trying the UI. |

Secrets (the feed's address, cookies) go in `.env` and are referenced from the config as `${NAME}`, so the
config itself has nothing to hide. The sync status in the header shows each source's last run and any error,
and **Setup** sums up what's connected.

## Getting a session cookie (Gradescope, Canvas API)

Sessions expire (Canvas's after a few days). When one does, a notice at the top of the dashboard says
so, with a box to paste a fresh cookie; the header's source list has the same box for each source at
any time, and so does **Setup**. Open the site logged in, press F12, open **Network** and reload, then
right-click the request for the page itself (`www.gradescope.com`) → **Copy → Copy as cURL**, and paste
that. The request's **Request Headers → cookie** value works too, alone or as the whole `Cookie:` line.

The dashboard checks it with one request to the site, keeps it in `data/cookies.json` (readable only
by the app's user, and not in the database the agent gets a copy of), and syncs with it right away,
Canvas's documents too. It never shows a cookie back. A cookie is as powerful as your login; the
dashboard only reads pages with it. Anyone who can open the dashboard can paste one, since it has no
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

## Adding a source

A new kind of source is one module: see [How it's built](development.md#adding-a-source).
