# School dashboard

What's due across Canvas, Gradescope and course calendars, on one self-hosted page for students. An agent that
has read your course materials plans each day, writes briefs for upcoming assignments, and tutors you.

![The board as it first opens, in the demo: a banner saying the courses are made up with a link to set up your own, the Setup button, today's plan, and what's due next with a countdown](docs/board.webp)

| | |
|---|---|
| ![A tutoring session: the tutor asks for the base case before looking at the code](docs/tutor.webp) | ![A session's canvas: an induction proof in handwriting, the problem pinned at the top right, and the tutor's note pointing at the stuck line, with the chat beside it](docs/canvas.webp) |

- **Every deadline in one list**: Canvas, Gradescope, course calendars and any `.ics` feed, with the same homework from several sites shown once.
- **A board you arrange**: tick things off, pin them, add notes and drag widgets around; your laptop and phone show the same board.
- **Grade estimates**: scores from Gradescope and Canvas, weighted by each course's grading categories.
- **Today's plan and briefs**: an agent plans each day around your hours and writes a brief for each upcoming assignment.
- **A tutor**: explains, gives practice and quizzes you, tracks ideas on a concept map, and brings shaky ones back for review.
- **A shared whiteboard**: work a problem by hand, and the tutor answers with hints beside the step you're stuck on.

## Quick start

You need [Docker](https://docs.docker.com/get-docker/).

```bash
git clone https://github.com/HuNtErJ1324/school-dash.git
cd school-dash
docker compose up
```

Open http://localhost:8000 (the first start builds the image, which takes a few minutes). It starts as a demo on
three made-up courses and reads none of your accounts. Ctrl+C stops it.

## Learn more

- [Set it up for your own courses](docs/setup.md): ports and time zone, your Canvas feed, the planner and tutor, your phone.
- [Using the dashboard](docs/using.md): the board, grade estimates and quarters.
- [Where the data comes from](docs/sources.md): every source, session cookies, merged duplicates.
- [The planner and tutor](docs/agent.md): plans, briefs, tutoring, the library and models.
- [Deploy on a home server](docs/deploy.md): Tailscale, updates and backups.
- [How it's built](docs/development.md): architecture, running from source, tests.

## License

MIT, see [LICENSE](LICENSE). The bundled fonts are under the SIL Open Font License 1.1
([frontend/src/fonts/](frontend/src/fonts/)); the whiteboard is [Excalidraw](https://github.com/excalidraw/excalidraw) (MIT).
