# Using the dashboard

The board, grade estimates and quarters. Plans, briefs and tutoring are on
[the planner and tutor's page](agent.md).

## The board

- Tick the circle next to anything due to mark it done. The **⋯** menu pins it to the top
  of Up next, adds a note, or hides it ("Show hidden items" at the bottom brings them back).
- Past due lists assignments you haven't ticked off. Canvas's feed doesn't say what you've
  submitted, so ticking is how you tell it.
- **Edit board** lets you drag widgets by their title bar, resize them from the corner, add
  more (the same widget can appear twice with different filters, such as one Up next per
  course), change each one's settings, or remove it. Changes save to the server, so
  your laptop and phone show the same board. On a phone, widgets stack in the desktop
  board's reading order.

## Grade estimates

Give a course `grading.categories` in `config/config.yaml` (see
[config.example.yaml](../config/config.example.yaml)). Each graded item goes to the category matching its
title (or its Canvas assignment group), and the **Grades** widget weights the categories that have grades so
far. It says how much of the course grade that covers, since early in the quarter an estimate can rest on a
small share. Courses without weights get a plain points total. Scores come from Gradescope and the Canvas API
source.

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
the config, add each new course's links and grading weights, and a `cse_calendar` source for
each new course site; last quarter's entries can stay. Give a course `quarter: 27wi` only if
nothing else places it. Course colors go to the current quarter's courses first.
