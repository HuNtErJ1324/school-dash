import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { createElement as h, Suspense } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { runnerImport } from "vite";

// The app in chunks (src/pages.ts): which code each page pulls in, and preloadable(), which renders a component
// whose code is fetched ahead without waiting, and says so when the code couldn't come.
globalThis.HTMLElement = class {};
globalThis.window = Object.assign(new EventTarget(), {
  location: { pathname: "/" },
  matchMedia: () => ({ matches: true }),
});
const stored = new Map();
globalThis.localStorage = {
  get length() { return stored.size; },
  key: (i) => [...stored.keys()][i] ?? null,
  getItem: (k) => stored.get(k) ?? null,
  setItem: (k, v) => stored.set(k, String(v)),
  removeItem: (k) => stored.delete(k),
};

const SRC = join(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1")), "../src");
const ENTRY = `
export { preloadable, Retry, WhenLoaded } from ${JSON.stringify(`${SRC}/preloadable.tsx`)};
export { tutorRoute as pageRoute } from ${JSON.stringify(`${SRC}/pages.ts`)};
export { tutorRoute } from ${JSON.stringify(`${SRC}/tutor/TutorPage.tsx`)};
`;
const { module: ui } = await runnerImport("virtual:split", {
  configFile: false,
  plugins: [{
    name: "stand-ins",
    enforce: "pre",
    resolveId(id) {
      if (id.endsWith(".css")) return "\0skip-styles";
      if (id === "virtual:split") return "\0split";
    },
    load(id) {
      if (id === "\0skip-styles") return "export default {}";
      if (id === "\0split") return ENTRY;
    },
  }],
});

/** The modules a file imports as it loads, all the way down (not what it imports later with import()). */
function loads(file) {
  const files = new Set();
  const packages = new Set();
  const local = (from, spec) => {
    const base = join(dirname(from), spec);
    const found = [base, `${base}.ts`, `${base}.tsx`].find((f) => existsSync(f) && statSync(f).isFile());
    assert.ok(found, `${spec} from ${from}`);
    return found;
  };
  const visit = (path) => {
    if (files.has(path)) return;
    files.add(path);
    if (path.endsWith(".css")) return;
    const code = readFileSync(path, "utf8");
    for (const [, spec] of code.matchAll(/^(?:import|export)\s+(?!type\b)(?:[^"'`;]*?\sfrom\s+)?["']([^"']+)["']/gm)) {
      if (spec.startsWith(".")) visit(local(path, spec));
      else packages.add(spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]);
    }
  };
  visit(join(SRC, file));
  const names = new Set([...files].map((f) => f.slice(SRC.length + 1).replaceAll("\\", "/")));
  return { names, packages };
}

test("the app starts without either page's code, and the board without the tutor's markdown and math", () => {
  const entry = loads("main.tsx");
  for (const page of ["board/Board.tsx", "tutor/TutorPage.tsx", "agent/Chat.tsx", "agent/Markdown.tsx",
    "canvas/SessionCanvas.tsx"]) {
    assert.ok(!entry.names.has(page), `main.tsx loads ${page} at once: make it lazy (pages.ts)`);
  }
  for (const lib of ["katex", "react-markdown", "react-grid-layout", "@excalidraw/excalidraw"]) {
    assert.ok(!entry.packages.has(lib), `main.tsx loads ${lib} at once`);
  }
  // What gets a session's canvas ready ahead of time stays with the app, without Excalidraw.
  assert.ok(entry.names.has("canvas/load.ts") && entry.names.has("canvas/link.ts"));

  const board = loads("board/Board.tsx");
  for (const tutor of ["tutor/TutorPage.tsx", "agent/Chat.tsx", "agent/Cards.tsx", "agent/Markdown.tsx",
    "agent/MathText.tsx", "agent/BriefDialog.tsx"]) {
    assert.ok(!board.names.has(tutor), `the board loads ${tutor} at once: open it through pages.ts`);
  }
  for (const lib of ["katex", "react-markdown", "remark-math", "@excalidraw/excalidraw"]) {
    assert.ok(!board.packages.has(lib), `the board loads ${lib} at once`);
  }
  assert.ok(board.packages.has("react-grid-layout"));
});

test("which page an address is for is the same before the Tutor page's code is in", () => {
  for (const path of ["/", "/tutor", "/tutor/", "/tutor/12", "/tutor/12/canvas", "/tutor/12/canvas/", "/tutor/map",
    "/tutor/map/cse-410", "/tutor/12/other", "/tutor/map/a/b", "/tutoring", "/tutor/x"]) {
    assert.deepEqual(ui.pageRoute(path), ui.tutorRoute(path), path);
  }
});

const Name = ({ name }) => h("b", null, name);
const show = (element) => renderToStaticMarkup(h(Suspense, { fallback: h("i", null, "waiting") }, element));

test("a component fetched ahead renders at once, from one fetch however often it's asked for", async () => {
  let fetches = 0;
  const Lazy = ui.preloadable(async () => (fetches++, Name));
  const first = Lazy.preload();
  assert.equal(Lazy.preload(), first);
  await first;
  assert.equal(renderToStaticMarkup(h(Lazy, { name: "board" })), "<b>board</b>", "no fallback, no Suspense needed");
  assert.equal(fetches, 1);

  const Later = ui.preloadable(async () => Name);
  assert.equal(show(h(Later, { name: "tutor" })), "<i>waiting</i>", "not fetched yet: it waits once");
  await Later.preload();
  assert.equal(show(h(Later, { name: "tutor" })), "<b>tutor</b>");
});

test("a page or dialog shows its stand-in until its code has come, then itself, without a Suspense hold", async () => {
  const Lazy = ui.preloadable(async () => Name);
  const shown = () => renderToStaticMarkup(
    h(ui.WhenLoaded, { code: Lazy, fallback: h("i", null, "an empty box") }, h(Lazy, { name: "chat" })));
  assert.equal(Lazy.settled(), false);
  assert.equal(shown(), "<i>an empty box</i>");
  await Lazy.preload();
  assert.equal(Lazy.settled(), true);
  assert.equal(shown(), "<b>chat</b>");
  const Failing = ui.preloadable(() => Promise.reject(new TypeError("Failed to fetch")));
  await Failing.preload().catch(() => {});
  assert.equal(Failing.settled(), true, "a failure is shown too (the boundary says so), not waited on forever");
});

test("code that didn't come is fetched again when next wanted, but rendering never tries again by itself", async () => {
  let fetches = 0;
  let online = false;
  const Lazy = ui.preloadable(async () => {
    fetches++;
    if (!online) throw new TypeError("Failed to fetch dynamically imported module");
    return Name;
  });
  await assert.rejects(Lazy.preload(), /Failed to fetch/); // fetched ahead while offline
  online = true;
  assert.equal(show(h(Lazy, { name: "tutor" })), "<i>waiting</i>");
  assert.equal(fetches, 2, "shown, it tries again");
  await Lazy.preload();
  assert.equal(show(h(Lazy, { name: "tutor" })), "<b>tutor</b>");

  online = false;
  const Offline = ui.preloadable(async () => {
    fetches++;
    throw new TypeError("Failed to fetch dynamically imported module");
  });
  fetches = 0;
  show(h(Offline));
  await assert.rejects(Offline.preload());
  assert.throws(() => renderToStaticMarkup(h(Offline)), /Failed to fetch/, "failed while shown: the boundary says so");
  assert.equal(fetches, 1, "without fetching again, which would go on and on");
  await assert.rejects(Offline.preload());
  assert.equal(fetches, 2, "the boundary's button does");
});

test("a page whose code didn't come says so with a way to try again, and other errors go on up", async () => {
  const offline = ui.preloadable(() => Promise.reject(new TypeError("Failed to fetch")));
  const failure = await offline.preload().catch((e) => e);
  let retried = 0;
  const boundary = new ui.Retry({ retry: () => retried++, children: "the page" });
  boundary.setState = (next) => Object.assign(boundary.state, next);
  assert.equal(boundary.render(), "the page");

  boundary.state = ui.Retry.getDerivedStateFromError(failure);
  const note = boundary.render();
  assert.equal(renderToStaticMarkup(note),
    `<p class="problem" role="alert">This page couldn&#x27;t load. Check your connection, then <button type="button" ` +
      `class="text-button">try again</button>.</p>`);
  const button = note.props.children.find((child) => child?.type === "button");
  button.props.onClick();
  assert.equal(retried, 1);
  assert.equal(boundary.render(), "the page", "and shows the page again, which waits for the new try");

  boundary.state = ui.Retry.getDerivedStateFromError(new Error("a bug in the page"));
  assert.throws(() => boundary.render(), /a bug in the page/);

  const chat = new ui.Retry({ retry: () => {}, what: "chat", children: "the chat" });
  chat.state = ui.Retry.getDerivedStateFromError(failure);
  assert.match(renderToStaticMarkup(chat.render()), /^<p class="problem" role="alert">This chat couldn&#x27;t load\./);
});
