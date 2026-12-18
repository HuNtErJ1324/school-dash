import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { runnerImport } from "vite";

// Getting around the app: the router's scroll places, which sessions the Tutor page keeps, and what a session shows
// while its messages are still coming or its canvas covers it. A window that's only addresses and scroll, since
// the router listens on it from load.
globalThis.HTMLElement = class {};
const scrolledTo = [];
globalThis.window = Object.assign(new EventTarget(), {
  location: { pathname: "/" },
  scrollY: 0,
  scrollTo: (x, y) => scrolledTo.push(y),
  history: {
    pushState: (_state, _title, to) => { window.location.pathname = to; },
    replaceState: (_state, _title, to) => { window.location.pathname = to; },
  },
});
const stored = new Map();
globalThis.localStorage = {
  get length() { return stored.size; },
  key: (i) => [...stored.keys()][i] ?? null,
  getItem: (k) => stored.get(k) ?? null,
  setItem: (k, v) => stored.set(k, String(v)),
  removeItem: (k) => stored.delete(k),
};

// The canvas's own component is the canvas package's (tests/canvas.test.mjs): a stand-in here shows what it's given.
const CANVAS = `
import { createElement as h } from "react";
export default function SessionCanvas({ conversationId, hidden }) {
  return h("div", { className: "session-canvas", "data-hidden": hidden || undefined }, "canvas of " + conversationId);
}
`;
// Each import is a module graph of its own. The runner closes once its import is done, so the canvas's code can't
// load later: "virtual:canvas-in" is the app as it is once that code is in.
const UI = new URL("./navigation-ui.ts", import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1");
const load = (entry) => runnerImport(entry, {
  configFile: false,
  plugins: [{
    name: "stand-ins",
    enforce: "pre",
    resolveId(id, importer) {
      if (id.endsWith(".css")) return "\0skip-styles";
      if (id === "./SessionCanvas" && importer?.replaceAll("\\", "/").endsWith("/canvas/load.ts")) return "\0canvas";
      if (id === "virtual:canvas-in") return "\0canvas-in";
    },
    load(id) {
      if (id === "\0skip-styles") return "export default {}";
      if (id === "\0canvas") return CANVAS;
      if (id === "\0canvas-in") {
        return `import { loadCanvas } from ${JSON.stringify(UI)};\nawait loadCanvas();\nexport * from ${JSON.stringify(UI)};`;
      }
    },
  }],
}).then((r) => r.module);
const ui = await load("./tests/navigation-ui.ts");
const uiCanvasIn = await load("virtual:canvas-in");

test("the Tutor page's addresses", () => {
  assert.deepEqual(ui.tutorRoute("/tutor"), { conversationId: null, canvas: false, map: null });
  assert.deepEqual(ui.tutorRoute("/tutor/"), { conversationId: null, canvas: false, map: null });
  assert.deepEqual(ui.tutorRoute("/tutor/12"), { conversationId: 12, canvas: false, map: null });
  assert.deepEqual(ui.tutorRoute("/tutor/12/canvas"), { conversationId: 12, canvas: true, map: null });
  assert.deepEqual(ui.tutorRoute("/tutor/map"), { conversationId: null, canvas: false, map: { course: null } });
  assert.deepEqual(ui.tutorRoute("/tutor/map/cse-410"), { conversationId: null, canvas: false, map: { course: "cse-410" } });
  for (const other of ["/", "/tutor/12/other", "/tutor/map/a/b", "/tutoring", "/tutor/x"]) {
    assert.equal(ui.tutorRoute(other), null, other);
  }
  assert.equal(ui.tutorRoute, ui.pagesTutorRoute, "the one App works out the page with, before this page's code is in");
});

test("the sessions kept mounted are the latest few, and the same list while nothing changes", () => {
  const one = ui.keepRecent([], 5, 3);
  assert.deepEqual(one, [5]);
  assert.equal(ui.keepRecent(one, 5, 3), one);
  assert.equal(ui.keepRecent(one, null, 3), one); // the session list or the map keeps them all
  const three = ui.keepRecent(ui.keepRecent(one, 4, 3), 3, 3);
  assert.deepEqual(three, [3, 4, 5]);
  assert.deepEqual(ui.keepRecent(three, 9, 3), [9, 3, 4], "past the most, the least recent goes");
  assert.deepEqual(ui.keepRecent(three, 5, 3), [5, 3, 4], "going back to one brings it to the front");
  assert.deepEqual(ui.keepRecent([1, 2, 3, 4, 5, 6], null, 3), [1, 2, 3], "a narrower window keeps fewer");
});

test("a canvas you leave goes at once the next switch, unless it's still sending", () => {
  const busy = new Set();
  const sending = (id) => busy.has(id);
  assert.deepEqual(ui.leavingAfter({ from: 5, leaving: [] }, 6, sending), [5], "the one just left goes once idle");
  assert.deepEqual(ui.leavingAfter({ from: 6, leaving: [5] }, 7, sending), [6], "the one before goes now");
  assert.deepEqual(ui.leavingAfter({ from: null, leaving: [] }, 6, sending), [], "from the list, nothing to let go");

  // A phone goes from a session to another through the list: the session on screen is none in between.
  busy.add(5);
  const toList = ui.leavingAfter({ from: 5, leaving: [] }, null, sending);
  assert.deepEqual(toList, [5]);
  assert.deepEqual(ui.leavingAfter({ from: null, leaving: toList }, 6, sending), [5], "still sending: it stays");
  assert.deepEqual(ui.leavingAfter({ from: 6, leaving: [5] }, 7, sending), [6, 5], "however many switches later");
  assert.deepEqual(ui.leavingAfter({ from: 6, leaving: [5] }, 5, sending), [6], "back to it: it's on screen again");
  busy.delete(5);
  assert.deepEqual(ui.leavingAfter({ from: 6, leaving: [5] }, 7, sending), [6], "once sent, it goes like any other");
});

test("a reply that lands with you at the end keeps you there if it fits, and shows from its start if not", () => {
  const box = { top: 100, bottom: 734 }; // a wide screen's chat box
  // At the end, the reply would start 440 px into the view: all of it shows from there.
  assert.equal(ui.landing(500, 60, box, false), "end");
  assert.equal(ui.landing(160, 60, box, false), "end", "just fits");
  // Too long to show whole: read from its start, where it landed (in view, where "Thinking" was).
  assert.equal(ui.landing(542, 3440, box, false), "stay");
  // Came in out of sight (sent from the canvas, say): brought up to its start.
  assert.equal(ui.landing(900, 3440, box, true), "reply");
  assert.equal(ui.landing(500, 60, box, true), "end", "a short one goes to the end all the same");
  assert.equal(ui.landing(null, 0, box, true), "end", "no messages yet");
  // A phone scrolls the page: the view is the window.
  assert.equal(ui.landing(309, 7692, { top: 0, bottom: 844 }, false), "stay");
});

test("going back to a page puts its scroll back where you left it, and the canvas leaves the scroll alone", () => {
  let changes = 0;
  window.addEventListener("pathchange", () => changes++);
  window.scrollY = 400;
  ui.navigate("/tutor/5");
  assert.equal(window.location.pathname, "/tutor/5");
  assert.equal(changes, 1);
  assert.equal(ui.takePendingScroll(), 0, "the first visit starts at the top");
  assert.equal(ui.takePendingScroll(), null, "once");

  window.scrollY = 900; // down the chat, on a phone
  ui.navigate("/tutor/5/canvas", { scroll: false });
  assert.equal(ui.takePendingScroll(), null);
  ui.navigate("/tutor/5", { scroll: false });
  assert.equal(ui.takePendingScroll(), null, "closing the canvas finds the chat as it was");

  ui.navigate("/");
  assert.equal(ui.takePendingScroll(), 400, "the board where you left it");
  window.scrollY = 50;
  ui.navigate("/tutor/5", { replace: true });
  assert.equal(ui.takePendingScroll(), 900, "and the chat");

  ui.navigate("/tutor/5");
  assert.equal(changes, 5, "going where you are does nothing");
  assert.equal(ui.takePendingScroll(), null);

  // Back and forward: the place left on that page, or the browser's own when this page never left it.
  window.location.pathname = "/";
  window.dispatchEvent(new Event("popstate"));
  assert.equal(ui.takePendingScroll(), 50);
  window.location.pathname = "/tutor/7";
  window.dispatchEvent(new Event("popstate"));
  assert.equal(ui.takePendingScroll(), null);
});

test("leaving a page with Back or Forward keeps its place too, for the next time you go to it", () => {
  // Back and Forward change the address before the router hears of it, and the browser puts back the next page's
  // scroll only after: here, as there, scrollY is still the place on the page being left.
  const back = (to) => {
    window.location.pathname = to;
    window.dispatchEvent(new Event("popstate"));
    window.scrollY = ui.takePendingScroll() ?? 0;
  };
  const go = (to) => {
    ui.navigate(to);
    window.scrollY = ui.takePendingScroll();
  };

  // A phone: a session from the list opens at its end; read a little up, swipe back, tap it again.
  go("/tutor");
  go("/tutor/140");
  window.scrollY = 11063 - 500;
  back("/tutor");
  assert.equal(window.scrollY, 0, "the list where you left it");
  go("/tutor/140");
  assert.equal(window.scrollY, 10563, "the session where you left it, not its first message");

  // A wide screen: the board at 300, the Tutor tab, Back; down the board to 900, Forward, then the Board tab.
  go("/");
  window.scrollY = 300;
  go("/tutor/141");
  back("/");
  assert.equal(window.scrollY, 300);
  window.scrollY = 900;
  back("/tutor/141");
  go("/");
  assert.equal(window.scrollY, 900, "the board where you last left it, by Forward");
});

const tutor = { id: "openai-codex/gpt-6.3-astra", label: "GPT-6.3 Astra", text_only: false, available: true };
const other = { id: "ampersand/ampersand-tutor-v0.2", label: "&Tutor v0.2", text_only: true, available: true };
const agent = { enabled: true, ready: true, tutor_model: tutor.id, agent_model: tutor.id, models: [tutor, other] };
const when = "2026-12-01T10:00:00Z";
const session = {
  id: 5, title: "Page tables", item_id: null, course_id: null, mode: "tutor", model: tutor.id, canvas_id: null,
  concept_ids: [], created_at: when, updated_at: when,
};
const message = { photos: [], canvas: null, answers: null, error: null, model: null, cost: null, created_at: when };
const messages = [
  { ...message, id: 1, role: "user", text: "How do page tables work?", status: "ready" },
  { ...message, id: 2, role: "assistant", text: "Each process has one.", status: "ready", model: tutor.id },
];

function render(element, { full = true, app = ui } = {}) {
  const client = new QueryClient();
  client.setQueryData(["agent"], agent);
  client.setQueryData(["quarters"], { current: "26au", quarters: [] });
  // The list has each session without its messages; a session's own query has them.
  client.setQueryData(["conversations"], [{ ...session, messages: [] }]);
  if (full) client.setQueryData(["conversation", 5], { ...session, messages });
  const html = renderToStaticMarkup(h(QueryClientProvider, { client }, h(app.QuarterProvider, null, element)));
  client.clear();
  return html;
}
const page = (props, app = ui) => h(app.TutorPage, { conversationId: 5, ...props });

test("a session opened before its messages are in shows it's loading them, and offers nothing to send", () => {
  const loading = render(page(), { full: false });
  assert.match(loading, /Page tables/, "the session's entry in the list is shown at once");
  assert.match(loading, /Loading the messages…/);
  assert.doesNotMatch(loading, /quick-replies/);
  assert.match(loading, /<select[^>]*disabled=""[^>]*class="session-model-select"|session-model-select[^>]*disabled=""/);

  const loaded = render(page());
  assert.doesNotMatch(loaded, /Loading the messages…/);
  assert.match(loaded, /Each process has one\./);
  assert.match(loaded, /class="quick-replies"/);
});

test("the canvas covers the chat, and is there only for the session on screen while the Tutor page is", () => {
  const chat = render(page());
  assert.doesNotMatch(chat, /session-canvas|data-covered/, "a session doesn't mount its canvas until it's opened");

  const opening = render(page({ canvas: true }));
  assert.match(opening, /class="session-body" data-covered="true"/);
  assert.match(opening, /class="session-composer" data-covered="true"/);
  assert.match(opening, /role="dialog"[^>]*>.*Opening the canvas…/, "its code isn't in yet");

  // Going to the board, the Tutor page takes its canvas down before it hides (App.tsx): never hidden inside it.
  assert.doesNotMatch(render(page({ canvas: true, active: false })), /session-canvas/);

  const app = uiCanvasIn;
  const open = render(page({ canvas: true }, app), { app });
  assert.doesNotMatch(open, /Opening the canvas…/, "once the code is in, the canvas shows without waiting");
  assert.match(open, /<div class="session-canvas">canvas of 5<\/div>/);
  assert.doesNotMatch(render(page({}, app), { app }), /session-canvas/);
  assert.doesNotMatch(render(page({ conversationId: null }, app), { app }), /session-canvas|Page tables<\/h2>/);
});

test("while the canvas sends a card's answers, the session's reply box and quick replies wait", () => {
  // Sent first, a message would get the tutor going, and the card's answers would be refused.
  const draft = (v) => {
    if (v) stored.set("draft:conversation:5", JSON.stringify({ v, t: Date.now() }));
    else stored.delete("draft:conversation:5");
    window.dispatchEvent(Object.assign(new Event("storage"), { key: "draft:conversation:5" })); // as another tab
  };
  draft({ text: "quick follow-up", photos: [] });
  const link = new ui.CanvasLink(5, () => {});
  const props = { conversation: { ...session, messages }, head: null, link, covered: false, loading: false };
  const chat = () => render(h(ui.SessionChat, props));
  const send = (html) => /<button type="submit"[^>]*>Send<\/button>/.exec(html)?.[0];
  const chips = (html) => [...html.matchAll(/<button type="button" class="chip"[^>]*>/g)].map((m) => m[0]);

  const idle = chat();
  assert.match(idle, /quick follow-up<\/textarea>/);
  assert.doesNotMatch(send(idle), /disabled/);
  assert.ok(chips(idle).length > 0);
  for (const chip of chips(idle)) assert.doesNotMatch(chip, /disabled/);

  link.setBusy(true);
  const sending = chat();
  assert.match(sending, /quick follow-up<\/textarea>/, "what you typed waits in the box");
  assert.match(send(sending), /disabled=""/);
  for (const chip of chips(sending)) assert.match(chip, /disabled=""/);

  link.setBusy(false);
  assert.doesNotMatch(send(chat()), /disabled/);
  draft(undefined);
});

test("from the board, the Tutor tab goes back to where you were on the Tutor page", () => {
  const header = (props) => render(h(ui.Header, { editing: false, onToggleEditing: () => {}, ...props }));
  const tab = (html) => /<a href="([^"]*)"[^>]*>Tutor<\/a>/.exec(html)?.[1];
  assert.equal(tab(header({ page: "board", tutorPath: "/tutor/5/canvas" })), "/tutor/5/canvas");
  assert.equal(tab(header({ page: "tutor", tutorPath: "/tutor/5" })), "/tutor", "on the Tutor page, its start");
});
