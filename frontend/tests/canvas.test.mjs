import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { gunzipSync } from "node:zlib";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { runnerImport } from "vite";

// The session canvas's plumbing (src/canvas: link.ts, load.ts, SessionCanvas.tsx) in Node. Excalidraw itself
// doesn't load in Node, so a stand-in draws an empty board with its top-right buttons.
globalThis.HTMLElement = class {};
globalThis.window = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: true }) });
globalThis.matchMedia = window.matchMedia;
const stored = new Map();
globalThis.localStorage = {
  get length() { return stored.size; },
  key: (i) => [...stored.keys()][i] ?? null,
  getItem: (k) => stored.get(k) ?? null,
  setItem: (k, v) => stored.set(k, String(v)),
  removeItem: (k) => stored.delete(k),
};

const EXCALIDRAW = `
import { createElement as h } from "react";
const Nothing = () => null;
export const CaptureUpdateAction = { IMMEDIATELY: "IMMEDIATELY", NEVER: "NEVER", EVENTUALLY: "EVENTUALLY" };
export const FONT_FAMILY = { Excalifont: 5, Nunito: 6 };
export const getSceneVersion = (elements) => elements.reduce((n, e) => n + e.version, 0);
export const restoreElements = (elements) => [...(elements ?? [])];
export const getVisibleSceneBounds = () => [0, 0, 0, 0];
export const getCommonBounds = () => [0, 0, 0, 0];
export const convertToExcalidrawElements = (elements) => elements;
export const exportToBlob = async () => new Blob();
export const Excalidraw = ({ renderTopRightUI }) => h("div", { className: "excalidraw" }, renderTopRightUI?.());
export const MainMenu = Object.assign(Nothing, { DefaultItems: { SaveAsImage: Nothing, ClearCanvas: Nothing, Help: Nothing }, Separator: Nothing });
export const WelcomeScreen = Object.assign(Nothing, { Hints: { ToolbarHint: Nothing }, Center: Object.assign(Nothing, { Heading: Nothing }) });
`;
const { module: ui } = await runnerImport("./tests/canvas-ui.ts", {
  configFile: false,
  // Dependencies load as they are, from node_modules: an alias makes Excalidraw a module of the app's own.
  resolve: { alias: [{ find: /^@excalidraw\/excalidraw$/, replacement: "/excalidraw-stand-in" }] },
  plugins: [{
    name: "stand-ins",
    enforce: "pre",
    resolveId(id) {
      if (id.endsWith(".css")) return "\0skip-styles";
      if (id === "/excalidraw-stand-in") return "\0excalidraw";
    },
    load(id) {
      if (id === "\0skip-styles") return "export default {}";
      if (id === "\0excalidraw") return EXCALIDRAW;
    },
  }],
});

const asked = [];
const served = new Map(); // "METHOD path" -> body
let respond = null; // overrides served, to look at a request
globalThis.fetch = async (path, init = {}) => {
  const key = `${init.method ?? "GET"} ${path}`;
  asked.push(key);
  if (respond) return respond(path, init);
  const body = served.get(key);
  return body === undefined
    ? new Response(JSON.stringify({ detail: "not here" }), { status: 404 })
    : new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
};

const clients = [];
test.after(() => clients.forEach((client) => client.clear())); // their timers would keep Node going a minute

function fresh() {
  asked.length = 0;
  served.clear();
  respond = null;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  return client;
}

const stroke = (id, version, more = {}) => ({ id, version, type: "freedraw", isDeleted: false, ...more });
const tutorNote = (id, version) => stroke(id, version, { type: "text", customData: { tutor: 41 } });

function canvasData(elements, state = {}) {
  return {
    id: 3, title: "HW 3 #2", course_id: null, conversation_id: 5, created_at: "", updated_at: "",
    scene: { elements, appState: { scrollX: 0, scrollY: 0 } }, state: { applied: [], ...state }, files: [],
  };
}

test("the fingerprint of your work ignores the tutor's drawing, deleted strokes and order", () => {
  const { studentHash, NOTHING_SENT } = ui;
  const work = [stroke("a", 3), stroke("b", 1)];
  assert.equal(studentHash([]), NOTHING_SENT);
  assert.equal(studentHash([tutorNote("t", 1)]), NOTHING_SENT);
  assert.equal(studentHash([stroke("a", 3), tutorNote("t", 1), stroke("b", 1)]), studentHash(work));
  assert.equal(studentHash([...work].reverse()), studentHash(work)); // saved and live scenes needn't agree on order
  assert.equal(studentHash([...work, stroke("c", 2, { isDeleted: true })]), studentHash(work));
  assert.notEqual(studentHash([stroke("a", 4), stroke("b", 1)]), studentHash(work)); // a stroke changed
  assert.notEqual(studentHash([stroke("a", 3)]), studentHash(work)); // one went
  assert.notEqual(studentHash([stroke("a", 1), stroke("b", 3)]), studentHash(work)); // same versions, swapped
});

test("a saved canvas has new work when it differs from what was last sent", () => {
  const { savedChanged, lastSent, studentHash, NOTHING_SENT } = ui;
  const work = [stroke("a", 3)];
  assert.equal(savedChanged(canvasData([])), false); // never sent, nothing drawn
  assert.equal(savedChanged(canvasData([tutorNote("t", 1)])), false); // only the tutor's
  assert.equal(savedChanged(canvasData(work)), true); // drawn, never sent
  assert.equal(savedChanged(canvasData(work, { sent: studentHash(work) })), false);
  assert.equal(savedChanged(canvasData([...work, stroke("b", 1)], { sent: studentHash(work) })), true);
  // Sent before canvases kept a fingerprint (it has snapshot frames): what's saved counts as sent.
  const before = canvasData(work, { frames: { up1: { x: 0, y: 0, scale: 1 } } });
  assert.equal(savedChanged(before), false);
  assert.equal(lastSent(canvasData(work)), NOTHING_SENT);
});

test("a send from the chat mounts the canvas hidden and goes through it, one send at a time", async () => {
  const link = new ui.CanvasLink(5, () => {});
  const seen = [];
  link.subscribe(() => seen.push({ ...link.getState() }));
  let finish;
  const live = { send: (request) => new Promise((resolve) => (finish = () => resolve({ id: 5, request }))), focusCard() {} };

  const sending = link.send({ kind: "chat", text: "", where: "chat", requireSnapshot: true });
  assert.equal(link.getState().busy, true);
  assert.equal(link.getState().wantMount, true); // the session mounts it hidden
  await assert.rejects(link.send({ kind: "help", text: "", where: "canvas", requireSnapshot: false }), /Already sending/);
  const detach = link.attach(live);
  link.setVisible(false);
  assert.deepEqual({ ...link.getState(), pinned: null }, {
    live: true, visible: false, changed: false, busy: true, pinned: null, wantMount: false, worked: null,
  });
  await Promise.resolve();
  finish();
  const conversation = await sending;
  assert.equal(conversation.request.where, "chat");
  assert.equal(link.getState().busy, false);
  detach();
  assert.equal(link.getState().live, false);
  assert.ok(seen.length >= 4);
});

test("waiting for a canvas that can't come gives up: at once when it fails, or after a while", async () => {
  const link = new ui.CanvasLink(5, () => {});
  const failing = link.requestLive();
  link.fail(new Error("The canvas couldn't be opened: offline"));
  await assert.rejects(failing, /offline/);
  assert.equal(link.getState().wantMount, false);

  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const slow = link.requestLive();
    mock.timers.tick(15_000);
    await assert.rejects(slow, /didn't load in time/);
  } finally {
    mock.timers.reset();
  }
});

test("a card has work on the canvas as the canvas last looked; before it's live or has looked, it may", () => {
  const link = new ui.CanvasLink(5, () => {});
  const [q1, q2] = [{ messageId: 2, index: 0 }, { messageId: 2, index: 1 }];
  assert.equal(link.hasWork(q2), true, "not live");
  const detach = link.attach({ send: async () => ({}), focusCard() {} });
  assert.equal(link.hasWork(q2), true, "not looked yet");
  link.setWorked([q1]);
  assert.deepEqual([link.hasWork(q1), link.hasWork(q2)], [true, false]);
  detach();
  assert.equal(link.hasWork(q2), true, "gone: it may again");
});

test("a hidden canvas doesn't take the command palette's shortcut from the chat, a shown one does", () => {
  const link = new ui.CanvasLink(5, () => {});
  const detach = link.attach({ send: async () => ({}), focusCard() {} });
  let reached = 0;
  const count = () => (reached += 1);
  window.addEventListener("keydown", count, { capture: true });
  const press = () => window.dispatchEvent(Object.assign(new Event("keydown"), { ctrlKey: true, key: "/" }));
  try {
    link.setVisible(false);
    press();
    assert.equal(reached, 0);
    link.setVisible(true);
    press();
    assert.equal(reached, 1);
    detach();
    press(); // no canvas at all
    assert.equal(reached, 2);
  } finally {
    window.removeEventListener("keydown", count, { capture: true });
  }
});

test("the drawing is read with a GET when the session has one, and made with a POST only when it doesn't", async () => {
  const client = fresh();
  served.set("POST /api/conversations/5/canvas", canvasData([]));
  served.set("GET /api/conversations/6/canvas", canvasData([]));
  served.set("POST /api/conversations/6/canvas", canvasData([]));
  await client.fetchQuery(ui.canvasQuery(5)); // nothing says it has one
  client.setQueryData(["conversations"], [{ id: 6, canvas_id: 3, messages: [] }]);
  await client.fetchQuery(ui.canvasQuery(6));
  client.setQueryData(["conversation", 7], { id: 7, canvas_id: 4, messages: [] });
  served.set("POST /api/conversations/7/canvas", canvasData([]));
  await client.fetchQuery(ui.canvasQuery(7)); // the GET finds none after all
  assert.deepEqual(asked, [
    "POST /api/conversations/5/canvas",
    "GET /api/conversations/6/canvas",
    "GET /api/conversations/7/canvas",
    "POST /api/conversations/7/canvas",
  ]);
});

test("fetching the drawing waits for every save of it still going up", async () => {
  const client = fresh();
  client.setQueryData(["conversation", 6], { id: 6, canvas_id: 3, messages: [] });
  served.set("GET /api/conversations/6/canvas", canvasData([]));
  let scene, image;
  ui.trackSave(6, new Promise((resolve) => (scene = resolve)));
  ui.trackSave(6, new Promise((_, reject) => (image = reject)));
  const fetching = client.fetchQuery(ui.canvasQuery(6));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(asked, []);
  scene();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(asked, []); // the image is still going
  image(new Error("failed: it waits all the same"));
  await fetching;
  assert.deepEqual(asked, ["GET /api/conversations/6/canvas"]);
  await ui.saved(6); // nothing left
});

test("the drawing goes up gzipped over its revision, or as a string as the page goes away", async () => {
  fresh();
  const body = { elements: [stroke("a", 3)], appState: { scrollX: 1 }, state: { applied: [], sent: "1:a:b" } };
  const sent = [];
  respond = async (path, init) => {
    const raw = typeof init.body === "string" ? init.body : Buffer.from(await init.body.arrayBuffer());
    sent.push({ path, headers: init.headers ?? {}, body: raw, keepalive: init.keepalive });
    return path.includes("base=") ? Response.json({ revision: 8 }) : new Response(null, { status: 204 });
  };
  assert.equal(await ui.api.saveCanvasScene(3, body, { base: 7 }), 8);
  assert.equal(await ui.api.saveCanvasScene(3, body, { zip: false, base: 7 }), 8);
  const points = Array.from({ length: 40 }, (_, i) => [i, i * 2]);
  const big = { ...body, elements: Array.from({ length: 200 }, (_, i) => stroke(`s${i}`, 1, { points })) };
  await ui.api.saveCanvasScene(3, big, { zip: false, base: 7 });
  assert.equal(await ui.api.saveCanvasScene(3, body), undefined, "no base, no revision: a save as before revisions");
  const [zipped, plain, large, unbased] = sent;
  assert.equal(zipped.path, "/api/canvases/3/scene?base=7");
  assert.equal(zipped.headers["Content-Encoding"], "gzip");
  assert.deepEqual(JSON.parse(gunzipSync(zipped.body)), body);
  // A string body (a Blob is mostly cut off as the page unloads), kept alive past the page only when it may be.
  assert.equal(typeof plain.body, "string");
  assert.equal(plain.headers["Content-Encoding"], undefined);
  assert.equal(plain.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(plain.body), body);
  assert.equal(plain.keepalive, true);
  assert.ok(large.body.length > 64 * 1024);
  assert.equal(large.keepalive, false);
  assert.equal(unbased.path, "/api/canvases/3/scene");

  respond = async () => Response.json({ detail: "the canvas was saved elsewhere since", revision: 9 }, { status: 409 });
  const conflict = await ui.api.saveCanvasScene(3, body, { base: 7 }).catch((e) => e);
  assert.ok(conflict instanceof ui.SaveConflict);
  assert.deepEqual([conflict.status, conflict.revision], [409, 9]);
  assert.equal(conflict.message, "the canvas was saved elsewhere since");
  respond = async () => new Response(JSON.stringify({ detail: "no canvas 3" }), { status: 404 });
  await assert.rejects(ui.api.saveCanvasScene(3, body), /no canvas 3/);
});

function show(element, client = fresh()) {
  client.setQueryData(["agent"], { enabled: true, ready: true, tutor_model: "m", agent_model: "m", models: [] });
  client.setQueryData(["quarters"], { current: "26au", quarters: [] });
  return renderToStaticMarkup(h(QueryClientProvider, { client }, h(ui.QuarterProvider, null, element)));
}

const options = { title: "HW 3 #2", quickReplies: [], placeholder: "Reply…", onClose() {} };

test("a hidden canvas is out of sight, reach and the accessibility tree; a shown one is a dialog", () => {
  const hidden = show(h(ui.SessionCanvas, { conversationId: 5, hidden: true, ...options }));
  assert.equal(hidden, '<div class="session-canvas" data-hidden="true" inert="" aria-hidden="true"></div>');
  const shown = show(h(ui.SessionCanvas, { conversationId: 5, hidden: false, ...options }));
  assert.match(shown, /^<div class="session-canvas" role="dialog" aria-modal="true" aria-label="Canvas: HW 3 #2">/);
  assert.match(shown, /Opening the canvas…/);
});

test("the canvas's Help waits while the chat sends through it", () => {
  const client = fresh();
  client.setQueryData(["session-canvas", 5], canvasData([stroke("a", 3)]));
  client.setQueryData(["conversation", 5], { id: 5, title: "HW 3 #2", model: null, canvas_id: 3, messages: [] });
  const link = new ui.CanvasLink(5, () => {});
  const board = () =>
    show(h(ui.CanvasLinkContext.Provider, { value: link }, h(ui.SessionCanvas, { conversationId: 5, hidden: false, ...options })), client);
  assert.match(board(), /<button type="button" class="pill-button canvas-help" aria-label="Help from the tutor"[^>]*>Help<\/button>/);
  link.setBusy(true);
  assert.match(board(), /aria-label="The tutor is thinking" disabled=""[^>]*>Thinking…<\/button>/);
  link.setBusy(false);
});

test("a canvas opened in the last week is remembered in this browser, and older ones are let go", () => {
  const day = 24 * 60 * 60_000, t0 = Date.UTC(2026, 11, 1);
  localStorage.setItem("canvas-opened", "{not json");
  assert.equal(ui.openedLately(5, t0), false, "what can't be read is as if nothing was opened");
  ui.noteOpened(5, t0);
  assert.equal(ui.openedLately(5, t0 + 6 * day), true);
  assert.equal(ui.openedLately(5, t0 + 8 * day), false);
  assert.equal(ui.openedLately(6, t0), false);
  ui.noteOpened(6, t0 + 8 * day);
  assert.deepEqual(JSON.parse(localStorage.getItem("canvas-opened")), { 6: t0 + 8 * day }, "the old one goes");
  ui.noteOpened(6, t0 + 9 * day);
  assert.deepEqual(JSON.parse(localStorage.getItem("canvas-opened")), { 6: t0 + 9 * day }, "one entry a session");
  localStorage.removeItem("canvas-opened");
});

test("work that can wait waits for the page to be idle and a pause in typing, scrolling and pressing", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); // the page's idle callback, in Node
  let now = performance.now() + 1e6;
  t.mock.method(performance, "now", () => now);
  const pass = (ms) => {
    now += ms;
    t.mock.timers.tick(ms);
  };
  let ran = 0;
  window.dispatchEvent(new Event("keydown"));
  ui.whenQuiet(() => ran++);
  pass(200); // idle, but you typed 200 ms ago
  pass(300);
  window.dispatchEvent(new Event("scroll"));
  pass(500);
  pass(200);
  pass(200);
  assert.equal(ran, 0, "a scroll puts it off again");
  pass(100);
  pass(200);
  assert.equal(ran, 1, "a second after the last of them, and once the page is idle");
  pass(5000);
  assert.equal(ran, 1, "once");

  const cancel = ui.whenQuiet(() => ran++);
  window.dispatchEvent(new Event("pointerdown"));
  pass(200);
  cancel();
  pass(5000);
  assert.equal(ran, 1, "cancelled while it waits");
  ui.whenQuiet(() => ran++);
  pass(200);
  assert.equal(ran, 2, "with nothing going on, as soon as the page is idle");
});

test("only a device with memory to spare mounts what it may not show; each save of a canvas is counted", () => {
  const was = Object.getOwnPropertyDescriptor(navigator, "deviceMemory");
  try {
    Object.defineProperty(navigator, "deviceMemory", { value: 2, configurable: true });
    assert.equal(ui.roomy(), false);
    Object.defineProperty(navigator, "deviceMemory", { value: 8, configurable: true });
    assert.equal(ui.roomy(), true);
    delete navigator.deviceMemory;
    assert.equal(ui.roomy(), true, "a browser that doesn't say is taken to have it");
  } finally {
    if (was) Object.defineProperty(navigator, "deviceMemory", was);
  }
  const before = ui.savesOf(77);
  ui.trackSave(77, Promise.resolve());
  ui.trackSave(77, Promise.reject(new Error("offline")));
  assert.equal(ui.savesOf(77), before + 2, "a save that fails was still started: the drawing may have changed");
});

// Saving (src/canvas/save.ts): one save at a time, each over the revision the last one answered with; a save refused
// for a drawing saved elsewhere merges that in and saves both; a board out of sight checks the revision before it's
// trusted again; and work that couldn't go up as the page went is kept (the journal) and saved on the next load.

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(done, ms = 3000) {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await tick(5);
  }
}

/** An Excalidraw element as a merge sees it, drawn in the order of its id, a moment ago. */
const NOW = Date.now();
const DAY = 24 * 60 * 60_000;
const el = (id, version, more = {}) => ({
  id, version, versionNonce: 100 + version, type: "freedraw", isDeleted: false, index: `a${id}`, updated: NOW, ...more,
});
const ids = (elements) => elements.map((e) => e.id);
const alive = (elements) => ids(elements.filter((e) => !e.isDeleted));
const gone = (elements) => ids(elements.filter((e) => e.isDeleted));

test("a merge keeps each element's later edit and whatever only one side has, in drawing order", () => {
  const local = [el("a", 3), el("b", 2), el("c", 1)];
  const remote = [el("d", 1), el("b", 4), el("a", 2)];
  const { elements, ours, theirs } = ui.mergeElements(local, remote);
  assert.deepEqual(elements.map((e) => [e.id, e.version]), [["a", 3], ["b", 4], ["c", 1], ["d", 1]]);
  assert.deepEqual([ours, theirs], [true, true]);
  // A tie goes to the lower versionNonce, whichever side it's on, as Excalidraw's own reconcile has it.
  const low = [el("a", 2, { versionNonce: 5 })];
  const high = [el("a", 2, { versionNonce: 9 })];
  assert.equal(ui.mergeElements(low, high).elements[0].versionNonce, 5);
  assert.equal(ui.mergeElements(high, low).elements[0].versionNonce, 5);
  const same = ui.mergeElements(local, local);
  assert.deepEqual([same.ours, same.theirs], [false, false], "the same on both sides: nothing either way");
});

test("a merge keeps a stroke erased on either side erased, and never loses one", () => {
  const saved = el("s", 3);
  let m = ui.mergeElements([el("s", 4, { isDeleted: true })], [saved]);
  assert.deepEqual([m.elements[0].isDeleted, m.ours, m.theirs], [true, true, false], "erased here since: saved erased");
  // Erased elsewhere: saved there as a tombstone, the later edit of it.
  m = ui.mergeElements([saved], [el("s", 4, { isDeleted: true })]);
  assert.deepEqual([m.elements[0].isDeleted, m.ours, m.theirs], [true, false, true], "erased there since: erased here");
  // Or left out there (a save from before tombstones, or one past keeping it), and this side had it as saved there.
  const known = new Map([["s", 3]]);
  m = ui.mergeElements([saved], [], undefined, known);
  assert.deepEqual([ids(m.elements), m.elements[0].isDeleted, m.elements[0].version], [["s"], true, 4]);
  assert.deepEqual([m.ours, m.theirs], [false, true], "erased here too, with nothing to save");
  // Missing there because it's new here, or edited here since it was saved: kept, to be saved.
  m = ui.mergeElements([saved], [], undefined, new Map());
  assert.deepEqual([m.elements[0].isDeleted, m.ours, m.theirs], [false, true, false], "drawn here since");
  m = ui.mergeElements([el("s", 5)], [], undefined, known);
  assert.deepEqual([m.elements[0].isDeleted, m.ours, m.theirs], [false, true, false], "edited here since");
  m = ui.mergeElements([el("s", 4, { isDeleted: true })], []);
  assert.deepEqual([m.elements[0].isDeleted, m.ours, m.theirs], [true, false, false], "erased, and missing there");
  m = ui.mergeElements([el("s", 4, { isDeleted: true })], [el("s", 6)]);
  assert.deepEqual([m.elements[0].isDeleted, m.ours, m.theirs], [false, false, true], "edited there after: back");
  // An erase and an edit made from the same version: the erase stays, whichever side made it.
  m = ui.mergeElements([el("s", 4, { versionNonce: 1 })], [el("s", 4, { isDeleted: true, versionNonce: 999 })]);
  assert.deepEqual([m.elements[0].isDeleted, m.ours, m.theirs], [true, false, true]);
  m = ui.mergeElements([el("s", 4, { isDeleted: true, versionNonce: 999 })], [el("s", 4, { versionNonce: 1 })]);
  assert.deepEqual([m.elements[0].isDeleted, m.ours, m.theirs], [true, true, false]);
  // A tombstone of what this side never had comes in too, so its saves carry it on.
  m = ui.mergeElements([saved], [saved, el("p", 2, { isDeleted: true })]);
  assert.deepEqual([gone(m.elements), m.ours, m.theirs], [["p"], false, true]);
  m = ui.mergeElements([saved, el("new", 1)], [el("s", 3), el("phone", 1)], undefined, known);
  assert.deepEqual(ids(m.elements), ["new", "phone", "s"], "a stroke from either side is never dropped");
  assert.deepEqual(gone(m.elements), []);
});

test("a card's area marked out on two devices at once is marked out once, by the newer marks", () => {
  const mark = (id, version, updated, more = {}) =>
    el(id, version, { type: "rectangle", customData: { area: "41:0" }, updated, ...more });
  const there = [mark("t1", 1, NOW - 60_000), mark("t2", 1, NOW - 60_000), el("phone", 1)];
  const here = [mark("h1", 1, NOW), mark("h2", 1, NOW), el("desk", 1)];
  let m = ui.mergeElements(here, there);
  assert.deepEqual(alive(m.elements), ["desk", "h1", "h2", "phone"], "this side's are newer: they stay");
  assert.deepEqual(m.elements.filter((e) => e.isDeleted).map((e) => [e.id, e.version]), [["t1", 2], ["t2", 2]]);
  assert.deepEqual([m.ours, m.theirs, m.areas], [true, true, ["41:0"]]);
  m = ui.mergeElements(there, here);
  assert.deepEqual([alive(m.elements), gone(m.elements), m.areas], [["desk", "h1", "h2", "phone"], ["t1", "t2"], []]);
  // At a tie, the other side's: it saved first, and mergePage keeps its area.
  m = ui.mergeElements(here.map((e) => ({ ...e, updated: NOW - 60_000 })), there);
  assert.deepEqual([alive(m.elements), m.areas], [["desk", "phone", "t1", "t2"], []]);
  // Marks taken away here (deleted, a version up) and put again aren't a second set: nothing more is deleted.
  const moved = [mark("t1", 2, NOW, { isDeleted: true }), mark("t2", 2, NOW, { isDeleted: true }), mark("n1", 1, NOW)];
  m = ui.mergeElements(moved, there);
  assert.deepEqual([alive(m.elements), m.areas], [["n1", "phone"], []]);
  // The page's area goes with the marks kept.
  const base = { applied: [], frames: {}, areas: {}, sent: "s" };
  const mine = { ...base, areas: { "41:0": { x: 1 } } };
  const theirs = { ...base, areas: { "41:0": { x: 2 } } };
  assert.deepEqual(ui.mergePage(mine, theirs, base, false, ["41:0"]).page.areas, { "41:0": { x: 1 } });
  assert.deepEqual(ui.mergePage(mine, theirs, base, false).page.areas, { "41:0": { x: 2 } });
});

test("a merge leaves what you're drawing right now alone, and keeps a reply drawn on both sides once", () => {
  let m = ui.mergeElements([el("pen", 2)], [el("pen", 5)], new Set(["pen"]));
  assert.deepEqual([m.elements[0].version, m.ours], [2, true]);
  // The tutor's reply to message 41, drawn by this tab (n1, n2) and by the phone (t1), each with ids of its own.
  const tutor = { customData: { tutor: 41 } };
  const here = [el("n1", 1, tutor), el("n2", 1, tutor), el("mine", 1)];
  m = ui.mergeElements(here, [el("t1", 1, tutor)]);
  assert.deepEqual(ids(m.elements.filter((e) => !e.isDeleted)), ["mine", "t1"]);
  const n1 = m.elements.find((e) => e.id === "n1");
  assert.deepEqual([n1.isDeleted, n1.version], [true, 2], "this tab's copy goes, as an edit the board takes");
  assert.deepEqual([m.ours, m.theirs], [true, true]);
});

test("a merge of the page's state keeps both sides' replies, frames and areas, and the latest send", () => {
  const base = { applied: [1], frames: {}, areas: {}, sent: "s0" };
  const here = { applied: [1, 2], frames: { up1: { x: 1 } }, areas: { "7:0": { x: 0 } }, sent: "s0", extra: "here" };
  const there = { applied: [1, 3], frames: { up2: { x: 2 } }, areas: {}, sent: "s1" };
  const { page, ours } = ui.mergePage(here, there, base, false);
  assert.deepEqual([...page.applied].sort(), [1, 2, 3]);
  assert.deepEqual(Object.keys(page.frames).sort(), ["up1", "up2"]);
  assert.deepEqual(Object.keys(page.areas), ["7:0"]);
  assert.equal(page.sent, "s1", "sent from there, not from here: theirs");
  assert.equal(page.extra, "here");
  assert.equal(ours, true);
  assert.equal(ui.mergePage({ ...here, sent: "s2" }, there, base, true).page.sent, "s2", "sent from here since: ours");
  assert.equal(ui.mergePage({ ...base, applied: [1, 9] }, base, base, false).ours, false, "a reply noted aside");
});

test("a merge takes this side's send only for a real one, and lets go of what the other side let go of", () => {
  const base = { applied: [], frames: { old: { x: 0 } }, areas: { "3:0": { x: 0 } }, sent: "s0" };
  // Excalidraw renumbered the work as it loaded it, so the page's fingerprint of it moved, with nothing sent.
  const here = { ...base, sent: "s0-renumbered" };
  const there = { applied: [], frames: { up: { x: 1 } }, areas: { "3:0": { x: 0 } }, sent: "s1" };
  let m = ui.mergePage(here, there, base, false);
  assert.deepEqual([m.page.sent, m.ours], ["s1", false], "the phone's send stands, and there's nothing to save");
  assert.deepEqual(Object.keys(m.page.frames), ["up"], "a frame the other side let go of (keepLast) stays gone");
  m = ui.mergePage(here, { ...there, sent: "s0-renumbered" }, base, false);
  assert.equal(m.ours, false);
  m = ui.mergePage({ ...here, sent: "s2" }, there, base, true);
  assert.deepEqual([m.page.sent, m.ours], ["s2", true]);
});

test("a merge of the page's state keeps an area or frame let go of here gone, and one changed here as it is", () => {
  const base = { applied: [], frames: { f1: { x: 1 }, f2: { x: 2 } }, areas: { "7:0": { x: 0, y: 0 } }, sent: "s" };
  // The other side changed none of them since (its keys come back from the server in an order of their own).
  const there = { ...base, frames: { f2: { x: 2 }, f1: { x: 1 } }, areas: { "7:0": { y: 0, x: 0 } } };
  assert.equal(ui.mergePage(base, there, base, false).ours, false, "the same, in another order");
  // Here 7:0's area went with the work in it (dropEmpty), and f1 went to make room (keepLast).
  const here = { ...base, frames: { f2: { x: 2 } }, areas: {} };
  let m = ui.mergePage(here, there, base, false);
  assert.deepEqual([m.page.frames, m.page.areas, m.ours], [{ f2: { x: 2 } }, {}, true]);
  // Or 7:0's area was made again somewhere else: this side's, though the key was there before.
  m = ui.mergePage({ ...base, areas: { "7:0": { x: 5, y: 5 } } }, there, base, false);
  assert.deepEqual([m.page.areas, m.ours], [{ "7:0": { x: 5, y: 5 } }, true]);
  // Changed on the other side too: the other side's, as for an area both sides made.
  const moved = { ...there, areas: { "7:0": { x: 3, y: 3 } } };
  m = ui.mergePage(here, moved, base, false);
  assert.deepEqual([m.page.areas, m.page.frames], [{ "7:0": { x: 3, y: 3 } }, { f2: { x: 2 } }]);
  // Unless the marks kept are this side's.
  const remade = { ...base, areas: { "7:0": { x: 5, y: 5 } } };
  assert.deepEqual(ui.mergePage(remade, moved, base, false, ["7:0"]).page.areas, { "7:0": { x: 5, y: 5 } });
});

/** A journal in memory. */
function memoryJournal(entries = new Map()) {
  return {
    entries,
    writes: 0,
    forgot: [],
    open() {},
    write(entry) {
      this.writes += 1;
      entries.set(entry.canvasId, structuredClone(entry));
      return true;
    },
    read: async (canvasId) => entries.get(canvasId),
    clear: (canvasId) => entries.delete(canvasId),
    forget(before) {
      this.forgot.push(before);
    },
  };
}

const readPage = ({ state }) =>
  ({ applied: state.applied ?? [], frames: state.frames ?? {}, areas: state.areas ?? {}, sent: state.sent ?? "0:0:0" });

/** A journal entry for canvas 3 (session 5's) as the Saver writes it, written now unless `at` says when. */
const BLANK = { applied: [], frames: {}, areas: {}, sent: "0:0:0" };
const entry = (elements, more = {}) => ({
  canvasId: 3, conversationId: 5, createdAt: "", base: 4, baseState: BLANK, elements, appState: {}, state: BLANK,
  files: [], at: Date.now(), ...more,
});

/** A Saver over a board standing in for Excalidraw, loaded with `elements` at `revision`. */
function saving({
  elements = [el("a", 1)], revision = 4, state = {}, journal = memoryJournal(), canvas: more = {},
} = {}) {
  fresh();
  const canvas = { ...canvasData(elements, state), revision, ...more };
  const board = {
    scene: elements,
    view: { scrollX: 0, scrollY: 0, zoom: { value: 1 }, viewBackgroundColor: "#f5f4ff" },
    replaced: 0,
    elements: () => board.scene,
    appState: () => board.view,
    files: () => ({}),
    replace(next) {
      board.scene = next;
      board.replaced += 1;
    },
    addFiles() {},
  };
  const page = { current: readPage(canvas) };
  const saver = new ui.Saver({ canvas, page, read: readPage, board: () => board, journal });
  saver.record(board.scene, board.view, {}); // the drawing as loaded
  const draw = (...more) => {
    board.scene = [...board.scene, ...more];
    saver.record(board.scene, board.view, {});
  };
  return { saver, board, page, journal, draw };
}

/**
 * The server's side of canvas 3: saves go only over its revision, as api_canvas.save_scene has it. `blindAt`: the
 * last revision a page from before revisions saved, which saves with a base leave be.
 */
function server(start = {}) {
  const s = {
    revision: 4, blindAt: null, elements: [el("a", 1)], state: { applied: [] }, puts: [], gets: [], hold: null, ...start,
  };
  respond = async (path, init = {}) => {
    if (init.method === "PUT") {
      const raw = typeof init.body === "string" ? init.body : gunzipSync(Buffer.from(await init.body.arrayBuffer()));
      const body = JSON.parse(raw);
      const base = Number(new URL(path, "http://here").searchParams.get("base"));
      s.puts.push({ base, body, keepalive: init.keepalive, zipped: init.headers["Content-Encoding"] === "gzip" });
      if (s.hold) await s.hold;
      const refused = { detail: "saved elsewhere", revision: s.revision };
      if (base !== s.revision) return Response.json(refused, { status: 409 });
      Object.assign(s, { revision: s.revision + 1, elements: body.elements, state: body.state });
      return Response.json({ revision: s.revision });
    }
    s.gets.push(path);
    if (path.endsWith("/revision")) return Response.json({ revision: s.revision });
    return Response.json({ ...canvasData(s.elements, s.state), revision: s.revision, blind_at: s.blindAt });
  };
  return s;
}

test("saves go one at a time, each over the revision the last answered with; changes meanwhile go next", async () => {
  const { saver, draw } = saving();
  const srv = server();
  let release;
  srv.hold = new Promise((resolve) => (release = resolve));
  draw(el("b", 1));
  saver.flush();
  await until(() => srv.puts.length === 1); // zipped first, which a busy CI runner can take a while over
  draw(el("c", 1));
  saver.flush();
  draw(el("d", 1));
  saver.flush();
  await tick();
  assert.equal(srv.puts.length, 1, "the next waits for the one going");
  srv.hold = null;
  release();
  await until(() => srv.revision === 6);
  await tick();
  assert.deepEqual(srv.puts.map((p) => p.base), [4, 5], "one more save, for both changes, over the first one's answer");
  assert.deepEqual(ids(srv.elements), ["a", "b", "c", "d"]);
  assert.ok(srv.puts.every((p) => p.zipped));
  saver.mounted(false);
});

test("a save refused for a drawing saved elsewhere brings that in and saves both: no stroke is lost", async () => {
  const { saver, board, draw } = saving();
  // The phone saved meanwhile (revision 5), with a reply it drew.
  const srv = server({ revision: 5, elements: [el("a", 1), el("phone", 1)], state: { applied: [77] } });
  draw(el("desk", 1));
  saver.flush();
  await until(() => srv.revision === 6);
  assert.deepEqual(srv.puts.map((p) => p.base), [4, 5]);
  assert.deepEqual(ids(srv.elements), ["a", "desk", "phone"]);
  assert.ok(srv.state.applied.includes(77), "what the phone drew stays drawn");
  assert.deepEqual(srv.gets, ["/api/canvases/3"]);
  assert.deepEqual([board.replaced, ids(board.scene)], [1, ["a", "desk", "phone"]], "and it's on the board");
  saver.mounted(false);
});

test("an area let go of here stays gone when a drawing saved elsewhere comes in before it's saved", async () => {
  const areas = { "41:0": { x: 0, y: 0, width: 400, height: 300, claimed: true } };
  const { saver, page } = saving({ state: { areas } });
  // The phone drew meanwhile, and its save has the area as it was.
  const srv = server({ revision: 5, elements: [el("a", 1), el("phone", 1)], state: { applied: [], areas } });
  page.current = { ...page.current, areas: {} }; // a send went with nothing left in it (dropEmpty)
  saver.touch();
  await saver.sync(); // the tab shown again, before the save
  assert.deepEqual(page.current.areas, {});
  await until(() => srv.revision === 6);
  assert.deepEqual([srv.puts.map((p) => p.base), srv.state.areas], [[5], {}]);
  saver.mounted(false);
});

test("a refused save whose work is in already (a leaving save got there first) isn't sent again", async () => {
  const { saver, draw } = saving();
  draw(el("b", 1));
  const srv = server({ revision: 5, elements: [el("a", 1), el("b", 1)] });
  saver.flush();
  await until(() => srv.gets.length === 1);
  await tick();
  assert.equal(srv.puts.length, 1);
  saver.flush();
  await tick();
  assert.equal(srv.puts.length, 1, "what was brought in counts as saved");
  saver.mounted(false);
});

test("a board out of sight checks the revision in a few bytes, and brings in a newer drawing unsaved", async () => {
  const { saver, board, draw } = saving();
  const srv = server();
  await saver.sync();
  assert.deepEqual(srv.gets, ["/api/canvases/3/revision"], "the same revision: nothing more");
  Object.assign(srv, { revision: 5, elements: [el("a", 2), el("phone", 1)] }); // the phone drew
  await saver.sync();
  assert.deepEqual(srv.gets.slice(1), ["/api/canvases/3/revision", "/api/canvases/3"]);
  assert.deepEqual(board.scene.map((e) => [e.id, e.version]), [["a", 2], ["phone", 1]]);
  saver.flush();
  await tick();
  assert.equal(srv.puts.length, 0, "looking at it saves nothing");
  draw(el("desk", 1));
  saver.flush();
  await until(() => srv.revision === 6);
  assert.deepEqual(srv.puts.map((p) => p.base), [5], "drawn on after: saved over the phone's revision");
  saver.mounted(false);
});

test("leaving with work unsaved sends it at once, as a string, and journals it till a save covers it", async () => {
  const { saver, journal, draw } = saving();
  const srv = server();
  saver.leave();
  await tick();
  assert.deepEqual([srv.puts.length, journal.writes], [0, 0], "nothing to save: nothing sent or kept");
  let release;
  srv.hold = new Promise((resolve) => (release = resolve));
  draw(el("b", 1), el("gone", 2, { isDeleted: true }));
  saver.leave();
  await tick();
  assert.deepEqual(srv.puts.map((p) => [p.base, p.zipped, p.keepalive]), [[4, false, true]]);
  const body = srv.puts[0].body.elements;
  assert.deepEqual([alive(body), gone(body)], [["a", "b"], ["gone"]], "a save keeps an erased stroke as a tombstone");
  const kept = journal.entries.get(3);
  // Only what changed since the drawing was saved, erased strokes too, so one erased here stays erased: a few KB,
  // which the database takes before the page is gone (a whole scene is past the 64 KB it keeps in its own write).
  assert.deepEqual(ids(kept.elements), ["b", "gone"]);
  assert.deepEqual([kept.base, kept.conversationId, kept.canvasId, kept.createdAt], [4, 5, 3, ""]);
  srv.hold = null;
  release();
  await until(() => !journal.entries.has(3));
  assert.equal(srv.revision, 5);
  // Saved: the next one keeps only what's changed since.
  draw(el("c", 1));
  saver.leave();
  assert.deepEqual(ids(journal.entries.get(3).elements), ["c"]);
  await until(() => !journal.entries.has(3));
  // And after a drawing saved elsewhere is brought in, nothing of the server's.
  Object.assign(srv, { revision: 9, elements: [...srv.elements, el("phone", 1)] });
  await saver.sync();
  draw(el("d", 1));
  saver.leave();
  assert.deepEqual(ids(journal.entries.get(3).elements), ["d"]);
  saver.mounted(false);
});

test("hidden, then gone: the page's work goes up in one leaving save, not two", async () => {
  const { saver, journal, draw } = saving();
  const srv = server();
  let release;
  srv.hold = new Promise((resolve) => (release = resolve));
  draw(el("b", 1));
  saver.leave(); // visibilitychange: hidden
  saver.leave(); // pagehide
  await tick();
  assert.equal(srv.puts.length, 1);
  assert.equal(journal.writes, 1);
  // A save still going as the page goes may be cut off: it goes again, uncompressed.
  draw(el("c", 1));
  saver.flush();
  await tick();
  assert.equal(srv.puts.length, 1, "waiting its turn");
  const first = release;
  srv.hold = new Promise((resolve) => (release = resolve));
  first();
  await until(() => srv.puts.length === 2);
  saver.leave();
  await tick();
  assert.deepEqual(srv.puts.map((p) => p.zipped), [false, true, false]);
  srv.hold = null;
  release();
  await until(() => !journal.entries.has(3));
  assert.deepEqual(ids(srv.elements), ["a", "b", "c"]);
  saver.mounted(false);
});

test("a send made here wins the merge over the other side's; Excalidraw renumbering the work doesn't", async () => {
  const { saver, page, draw } = saving({ state: { sent: "s0" } });
  const srv = server({ revision: 5, elements: [el("a", 1), el("phone", 1)], state: { sent: "s-phone" } });
  page.current.sent = "s0-renumbered"; // as noteWork rebases it, without a touch
  await saver.sync();
  assert.equal(page.current.sent, "s-phone");
  assert.equal(srv.puts.length, 0, "looking at it saves nothing");
  page.current.sent = "s-desk";
  saver.touch(true); // a send from this board
  draw(el("desk", 1));
  srv.revision = 6; // and the phone saved again meanwhile
  saver.flush();
  await until(() => srv.revision === 7);
  assert.equal(srv.state.sent, "s-desk");
  saver.mounted(false);
});

test("work a page couldn't get up as it went is merged in and saved on the next load, then let go of", async () => {
  const journal = memoryJournal();
  journal.entries.set(3, entry([el("a", 1), el("lost", 1), el("erased", 3, { isDeleted: true })],
    { state: { ...BLANK, frames: { up9: { x: 1, y: 2, scale: 1 } } } }));
  journal.entries.set(8, entry([el("other", 1)], { canvasId: 8 }));
  const { saver } = saving({ elements: [el("a", 1), el("erased", 2)], journal });
  const srv = server({ elements: [el("a", 1), el("erased", 2)] });
  saver.start();
  await until(() => srv.revision === 5);
  assert.deepEqual(alive(srv.elements), ["a", "lost"], "the stroke that didn't go up is in");
  assert.deepEqual(gone(srv.elements), ["erased"], "and the erased one is a tombstone");
  assert.ok(srv.state.frames.up9);
  await until(() => !journal.entries.has(3));
  assert.ok(journal.entries.has(8), "another canvas's is left for it");
  assert.ok(Math.abs(journal.forgot[0] - (Date.now() - 7 * DAY)) < 60_000, "what's a week old is let go of");
  saver.mounted(false);

  // One whose work is all in already (its leaving save got there) goes without a save.
  const again = memoryJournal();
  again.entries.set(3, entry([el("a", 1)]));
  const second = saving({ journal: again });
  const srv2 = server();
  second.saver.start();
  await until(() => !again.entries.has(3));
  await tick();
  assert.equal(srv2.puts.length, 0);
  second.saver.mounted(false);
});

test("a journal from an older revision adds what it has, and never takes back what was saved since", async () => {
  const journal = memoryJournal();
  // Kept at revision 2: "a" moved (v2), "x" drawn. Since then the phone moved "a" further (v5) and sent its work.
  journal.entries.set(3, entry([el("a", 2), el("x", 1)], { base: 2, state: { ...BLANK, sent: "old" } }));
  const loaded = [el("a", 5), el("phone", 1)];
  const { saver } = saving({ elements: loaded, revision: 4, state: { sent: "phone" }, journal });
  const srv = server({ elements: loaded, state: { ...BLANK, sent: "phone" } });
  saver.start();
  await until(() => srv.revision === 5);
  assert.deepEqual(srv.elements.map((e) => [e.id, e.version]), [["a", 5], ["phone", 1], ["x", 1]]);
  assert.equal(srv.state.sent, "phone", "what the journal noted as sent before isn't a send made since");
  await until(() => !journal.entries.has(3));
  saver.mounted(false);
});

test("a stroke erased on the phone stays erased: a board that's behind takes it in as it looks, unsaved", async () => {
  // The phone erased "b" with Excalidraw's eraser (deleted, a version up) and saved it, as a tombstone.
  const { saver, board, draw } = saving({ elements: [el("a", 1), el("b", 2)] });
  const srv = server({ revision: 5, elements: [el("a", 1), el("b", 3, { isDeleted: true })] });
  await saver.sync(); // the tab shown again, the canvas opened again, or a reply about to be drawn
  assert.deepEqual([alive(board.scene), gone(board.scene)], [["a"], ["b"]]);
  saver.flush();
  await tick();
  assert.deepEqual(srv.puts, [], "looking saves nothing");
  // Drawn on after: the erase stays erased on the server too.
  draw(el("desk", 1));
  saver.flush();
  await until(() => srv.revision === 6);
  assert.deepEqual([alive(srv.elements), gone(srv.elements)], [["a", "desk"], ["b"]]);
  saver.mounted(false);

  // A save from before tombstones (or past keeping one) left "b" out instead: this board had it as it was saved.
  const old = saving({ elements: [el("a", 1), el("b", 2)] });
  const srv2 = server({ revision: 5, elements: [el("a", 1)] });
  await old.saver.sync();
  assert.deepEqual([alive(old.board.scene), gone(old.board.scene)], [["a"], ["b"]]);
  old.saver.flush();
  await tick();
  assert.deepEqual(srv2.puts, [], "looking saves nothing");
  old.saver.mounted(false);
});

test("what a page from before revisions saved over isn't taken for erased: it's brought back", async () => {
  // A phone still on the page from before this deploy saved over whatever was there, without "b", which it never saw.
  const { saver, board } = saving({ elements: [el("a", 1), el("b", 1)] });
  const srv = server({ revision: 5, elements: [el("a", 1), el("phone", 1)], blindAt: 5 });
  await saver.sync();
  await until(() => srv.revision === 6);
  assert.deepEqual([alive(srv.elements), srv.blindAt], [["a", "b", "phone"], 5]);
  assert.deepEqual(alive(board.scene), ["a", "b", "phone"]);
  saver.mounted(false);
});

test("a board from before an old tab's save keeps what that lacked, whatever saves came after", async () => {
  // The desk loaded revision 4 with "p". An old tab saved over it without "p" (revision 5), and then the phone, which
  // loaded that, drew "b" and saved over it (revision 6): the latest save had a base, but "p" was never erased.
  const { saver, board } = saving({ elements: [el("a", 1), el("p", 1)] });
  const srv = server({ revision: 6, blindAt: 5, elements: [el("a", 1), el("b", 1)] });
  await saver.sync();
  await until(() => srv.revision === 7);
  assert.deepEqual([alive(srv.elements), srv.puts.map((p) => p.base)], [["a", "b", "p"], [6]]);
  assert.deepEqual(alive(board.scene), ["a", "b", "p"]);
  // Its drawing is from after that save now, so what a save with a base drops since (a tombstone let go of) is erased.
  Object.assign(srv, { revision: 8, elements: [el("a", 1), el("p", 1)] });
  await saver.sync();
  saver.flush();
  await tick();
  assert.deepEqual([alive(board.scene), gone(board.scene), srv.puts.length], [["a", "p"], ["b"], 1]);
  saver.mounted(false);

  // A board that loaded the old tab's save itself knows what it lacked: what's dropped since was erased.
  const after = saving({ elements: [el("a", 1), el("s", 2)], revision: 5 });
  const srv2 = server({ revision: 6, blindAt: 5, elements: [el("a", 1)] });
  await after.saver.sync();
  after.saver.flush();
  await tick();
  assert.deepEqual([alive(after.board.scene), gone(after.board.scene), srv2.puts], [["a"], ["s"], []]);
  after.saver.mounted(false);

  // And so does one from before it that has brought it in since, with nothing to save.
  const looked = saving({ elements: [el("a", 1)] });
  const srv3 = server({ revision: 6, blindAt: 5, elements: [el("a", 1), el("s", 1)] });
  await looked.saver.sync();
  Object.assign(srv3, { revision: 7, elements: [el("a", 1)] });
  await looked.saver.sync();
  looked.saver.flush();
  await tick();
  assert.deepEqual([alive(looked.board.scene), gone(looked.board.scene), srv3.puts], [["a"], ["s"], []]);
  looked.saver.mounted(false);
});

test("a canvas cleared on the phone stays cleared, and what's drawn here meanwhile is kept", async () => {
  const note = { type: "text", customData: { tutor: 41 } };
  const { saver, board, draw } = saving({ elements: [el("a", 1), el("b", 1), el("t", 1, note)] });
  // Clear canvas: every element deleted, a version up.
  const cleared = ["a", "b", "t"].map((id) => el(id, 2, { isDeleted: true, ...(id === "t" ? note : {}) }));
  const srv = server({ revision: 5, elements: cleared });
  draw(el("desk", 1)); // not saved yet
  saver.flush();
  await until(() => srv.revision === 6);
  assert.deepEqual(srv.puts.map((p) => p.base), [4, 5]);
  assert.deepEqual([alive(srv.elements), gone(srv.elements)], [["desk"], ["a", "b", "t"]]);
  assert.deepEqual(alive(board.scene), ["desk"]);
  // And a board that only looks takes the clearing in, saving nothing.
  const looking = saving({ elements: [el("a", 1), el("b", 1)] });
  const srv2 = server({ revision: 5, elements: cleared });
  await looking.saver.sync();
  looking.saver.flush();
  await tick();
  assert.deepEqual([alive(looking.board.scene), srv2.puts], [[], []]);
  saver.mounted(false);
  looking.saver.mounted(false);
});

test("an erase is saved as a tombstone without its points for 30 days, then let go of", async () => {
  const points = Array.from({ length: 50 }, (_, i) => [i, i]);
  const pressures = points.map(() => 0.5);
  const { saver, draw } = saving();
  const srv = server();
  draw(
    el("b", 1, { points }),
    el("erased", 3, { isDeleted: true, points, pressures }),
    el("text", 2, { type: "text", isDeleted: true, text: "x" }),
    el("old", 3, { isDeleted: true, points, updated: NOW - 31 * DAY }),
  );
  saver.flush();
  await until(() => srv.revision === 5);
  const saved = new Map(srv.elements.map((e) => [e.id, e]));
  assert.deepEqual([...saved.keys()], ["a", "b", "erased", "text"], "a month after it was erased, it's let go of");
  assert.equal(saved.get("b").points.length, 50);
  const erased = saved.get("erased");
  assert.deepEqual([erased.points, erased.pressures], [[[0, 0], [49, 49]], [0.5, 0.5]], "only its ends");
  assert.deepEqual([erased.version, erased.versionNonce, erased.isDeleted], [3, 103, true]);
  assert.equal(saved.get("text").text, "x");
  saver.mounted(false);
});

test("work journaled as a leaving save got in doesn't bring back what was erased elsewhere since", async () => {
  // The page drew "x" and went; its leaving save got in, but it was gone before it could let go of the journal.
  // Since then the phone erased "x".
  const journal = memoryJournal();
  journal.entries.set(3, entry([el("x", 1)]));
  const loaded = [el("a", 1), el("x", 2, { isDeleted: true })];
  const { saver, board } = saving({ elements: loaded, revision: 6, journal });
  const srv = server({ revision: 6, elements: loaded });
  saver.start();
  await until(() => !journal.entries.has(3));
  await tick();
  assert.deepEqual([alive(board.scene), srv.puts], [["a"], []]);
  saver.mounted(false);
});

test("the journal's work goes only to its own canvas, and only for a week", async () => {
  // Canvas 3 was session 9's, deleted with it; SQLite gave its id to session 5's canvas, made later.
  const made = "2026-12-14T18:00:00.123456Z";
  const others = [
    entry([el("old", 1)], { createdAt: made, conversationId: 9 }),
    entry([el("old", 1)], { createdAt: "2026-12-01T10:00:00Z" }),
    entry([el("old", 1)], { createdAt: undefined }),
    entry([el("old", 1)], { createdAt: made, at: Date.now() - 8 * DAY }), // its own, but a week old
  ];
  for (const kept of others) {
    const journal = memoryJournal();
    journal.entries.set(3, kept);
    const { saver, board } = saving({ journal, canvas: { created_at: made } });
    const srv = server();
    saver.start();
    await until(() => !journal.entries.has(3));
    await tick();
    assert.deepEqual([ids(board.scene), srv.puts], [["a"], []]);
    saver.mounted(false);
  }
  // Its own, with the time it was made written as the server first wrote it: merged in.
  const journal = memoryJournal();
  journal.entries.set(3, entry([el("lost", 1)], { createdAt: "2026-12-14T10:00:00.123456-08:00" }));
  const { saver } = saving({ journal, canvas: { created_at: made } });
  const srv = server();
  saver.start();
  await until(() => srv.revision === 5);
  assert.deepEqual(ids(srv.elements), ["a", "lost"]);
  saver.mounted(false);
});

test("a board unmounted with its save refused still merges and saves what it had, then nothing more", async () => {
  const { saver, board, draw } = saving();
  const srv = server({ revision: 5, elements: [el("a", 1), el("phone", 1)] });
  draw(el("desk", 1));
  saver.flush(); // as it unmounts
  saver.mounted(false);
  await until(() => srv.revision === 6);
  assert.deepEqual(ids(srv.elements), ["a", "desk", "phone"]);
  assert.equal(board.replaced, 0, "not on a board that's gone");
  saver.touch();
  saver.flush();
  await tick();
  assert.equal(srv.puts.length, 2, "a touch after it's gone saves nothing late");
});

test("before the page reloads itself, every mounted canvas saves and the saves going are waited for", async () => {
  let flushed = 0;
  let finish;
  const forget = ui.addFlush(() => {
    flushed += 1;
    ui.trackSave(91, new Promise((resolve) => (finish = resolve)));
  });
  let done = false;
  const all = ui.saveAll(5_000).then(() => (done = true));
  await tick();
  assert.deepEqual([flushed, done], [1, false]);
  finish();
  await all;
  assert.equal(done, true);
  forget();
  const start = Date.now();
  ui.trackSave(92, new Promise(() => {})); // never in
  await ui.saveAll(30);
  assert.ok(Date.now() - start < 1000, "waited for only so long");
});

/** IndexedDB, enough of it for the journal. */
function fakeIndexedDB() {
  const later = (fn) => setTimeout(fn, 0);
  const stores = new Map();
  const opened = [];
  const db = {
    createObjectStore: (name) => stores.set(name, new Map()),
    transaction(name) {
      const data = stores.get(name);
      const tx = {
        committed: false,
        commit: () => (tx.committed = true),
        objectStore: () => ({
          put: (value, key) => data.set(key, structuredClone(value)),
          delete: (key) => data.delete(key),
          get(key) {
            const r = {};
            later(() => {
              r.result = data.get(key);
              r.onsuccess?.();
            });
            return r;
          },
          openCursor() {
            const r = {};
            const keys = [...data.keys()];
            const next = () =>
              later(() => {
                const key = keys.shift();
                const value = data.get(key);
                r.result = key === undefined ? null : { value, delete: () => data.delete(key), continue: next };
                r.onsuccess?.();
              });
            next();
            return r;
          },
        }),
      };
      db.last = tx;
      return tx;
    },
    close() {},
  };
  return {
    opened,
    db,
    open(name, version) {
      opened.push([name, version]);
      const r = {};
      later(() => {
        r.result = db;
        if (!stores.size) r.onupgradeneeded?.();
        r.onsuccess?.();
      });
      return r;
    },
  };
}

test("the journal is an IndexedDB database of its own, written and committed at once", async () => {
  const idb = fakeIndexedDB();
  globalThis.indexedDB = idb;
  try {
    const journal = ui.idbJournal("journal-test");
    const entry = { canvasId: 3, conversationId: 5, base: 4, elements: [el("a", 1)], state: {}, files: [], at: 1 };
    assert.equal(journal.write(entry), false, "not open yet: the page can't wait for it as it goes");
    journal.open();
    assert.equal(await journal.read(3), undefined);
    assert.equal(journal.write(entry), true);
    assert.equal(idb.db.last.committed, true);
    assert.deepEqual(await journal.read(3), entry);
    journal.clear(3);
    await tick();
    assert.equal(await journal.read(3), undefined);
    assert.deepEqual(idb.opened, [["journal-test", 1]], "opened once");
    // Work kept from before a week ago is let go of, whichever canvas's: once a page.
    journal.write({ ...entry, canvasId: 4, at: Date.now() - 8 * DAY });
    journal.write({ ...entry, canvasId: 5, at: Date.now() });
    journal.forget(Date.now() - 7 * DAY);
    await tick(30);
    assert.deepEqual([await journal.read(4), (await journal.read(5))?.canvasId], [undefined, 5]);
    journal.write({ ...entry, canvasId: 4, at: 1 });
    journal.forget(Date.now());
    await tick(30);
    assert.equal((await journal.read(4))?.canvasId, 4);
  } finally {
    delete globalThis.indexedDB;
  }
});
