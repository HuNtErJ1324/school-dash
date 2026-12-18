import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { hydrate, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { runnerImport } from "vite";

// Cold loads (src/persist.ts, vite.config.ts's earlyFetch, api.ts's request): the query cache kept between visits,
// the API answers index.html asks for before the app's code comes, and the app taking them instead of asking again.
const styles = {
  name: "stand-ins",
  enforce: "pre",
  resolveId: (id) => (id.endsWith(".css") ? "\0skip-styles" : undefined),
  load: (id) => (id === "\0skip-styles" ? "export default {}" : undefined),
};
const load = async (path) => (await runnerImport(path, { configFile: false, plugins: [styles] })).module;
const persist = await load("./src/persist.ts");
const { api } = await load("./src/api.ts");
const hooks = await load("./src/hooks.ts");
const { earlyFetch } = await load("./vite.config.ts");

const BUILD = "/assets/index-abc.js";

/** A Store in memory that counts its writes. */
function memory() {
  const saved = new Map();
  const writes = [];
  return {
    saved,
    writes,
    fail: false,
    async read() {
      return new Map(saved);
    },
    async write(put, drop) {
      if (this.fail) throw new Error("full");
      writes.push({ put: [...put.keys()], drop });
      for (const [hash, s] of put) saved.set(hash, s);
      for (const hash of drop) saved.delete(hash);
    },
  };
}

const fresh = () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
const hash = (key) => JSON.stringify(key);
const fetched = (client, key, data, at = Date.now()) => client.setQueryData(key, data, { updatedAt: at });

test("choose keeps what's shown first, then all but sessions, then the newest sessions, within the limits", () => {
  const c = (name, session, shown, at, size = 1) => ({ name, session, shown, at, size });
  const all = [c("old-session", true, false, 1), c("board", false, false, 2), c("shown-session", true, true, 3),
    c("new-session", true, false, 9), c("big", false, false, 5, 50)];
  const names = (limits) => persist.choose(all, limits).map((x) => x.name);
  const everything = ["shown-session", "big", "board", "new-session", "old-session"];
  assert.deepEqual(names({ chars: 100, sessions: 10 }), everything);
  assert.deepEqual(names({ chars: 100, sessions: 2 }), ["shown-session", "big", "board", "new-session"]);
  // One that doesn't fit is passed over, not the end: smaller ones after it still go in.
  assert.deepEqual(names({ chars: 10, sessions: 10 }), ["shown-session", "board", "new-session", "old-session"]);
});

test("a save keeps the data the app shows again, never a canvas's drawing, as a settled success", async () => {
  const client = fresh();
  const store = memory();
  fetched(client, ["board", "default"], { widgets: [] });
  fetched(client, ["conversation", 1], { id: 1, messages: [] });
  fetched(client, ["session-canvas", 1], { elements: [] });
  fetched(client, ["something-else"], 1);
  client.getQueryCache().build(client, { queryKey: ["agent"] }); // nothing fetched yet: nothing to keep
  await persist.persister(client, store, BUILD).save();
  assert.deepEqual([...store.saved.keys()].sort(), [hash(["board", "default"]), hash(["conversation", 1])]);
  const saved = store.saved.get(hash(["conversation", 1]));
  assert.equal(saved.build, BUILD);
  const { state } = JSON.parse(saved.json);
  assert.deepEqual(state.data, { id: 1, messages: [] });
  assert.equal(state.status, "success");
  assert.equal(state.fetchStatus, "idle");
});

test("a save writes only what changed, and drops what the cache let go", async () => {
  const client = fresh();
  const store = memory();
  const cache = persist.persister(client, store, BUILD);
  fetched(client, ["board", "default"], { widgets: [] });
  fetched(client, ["agent"], { models: [] });
  await cache.save();
  await cache.save(); // nothing changed: nothing written
  assert.equal(store.writes.length, 1);
  fetched(client, ["agent"], { models: ["opus"] });
  client.removeQueries({ queryKey: ["board"] });
  await cache.save();
  assert.deepEqual(store.writes[1], { put: [hash(["agent"])], drop: [hash(["board", "default"])] });

  store.fail = true; // a save that couldn't be written is tried again by the next
  fetched(client, ["agent"], { models: [] });
  await assert.rejects(cache.save());
  store.fail = false;
  await cache.save();
  assert.deepEqual(store.writes[2], { put: [hash(["agent"])], drop: [] });
});

test("only the latest sessions are kept with their messages", async () => {
  const client = fresh();
  const store = memory();
  for (let id = 1; id <= persist.LIMITS.sessions + 2; id++) fetched(client, ["conversation", id], { id }, 1_000 * id);
  fetched(client, ["conversations"], [], 1);
  await persist.persister(client, store, BUILD).save();
  const kept = [...store.saved.keys()].filter((k) => k.startsWith('["conversation",'));
  assert.equal(kept.length, persist.LIMITS.sessions);
  assert.ok(!store.saved.has(hash(["conversation", 1])) && !store.saved.has(hash(["conversation", 2])));
  assert.ok(store.saved.has(hash(["conversations"])));
});

test("a restore shows the last visit's data at once and fetches it again when shown", async () => {
  const store = memory();
  const before = fresh();
  fetched(before, ["agent"], { models: ["opus"] });
  fetched(before, ["conversation", 7], { id: 7, messages: [{ id: 1, status: "running" }] });
  await persist.persister(before, store, BUILD).save();

  const client = fresh();
  const cache = persist.persister(client, store, BUILD);
  await cache.restore();
  assert.deepEqual(client.getQueryData(["agent"]), { models: ["opus"] });
  const query = client.getQueryCache().find({ queryKey: ["conversation", 7] });
  assert.equal(query.state.fetchStatus, "idle");
  assert.ok(query.isStale(), "restored data is out of date, whatever the query's staleTime");
  await cache.save(); // what it restored is what's stored: nothing to write
  assert.equal(store.writes.length, 1);
});

test("a restore skips another build's data, a week-old one and one it can't read, and drops them", async () => {
  const store = memory();
  const at = Date.now();
  const json = (key, data, t) => JSON.stringify({ queryKey: key, queryHash: hash(key),
    state: { data, dataUpdatedAt: t, status: "success", fetchStatus: "idle" } });
  store.saved.set(hash(["agent"]), { build: "/assets/index-old.js", at, json: json(["agent"], 1, at) });
  const old = at - 8 * 24 * 3_600_000;
  store.saved.set(hash(["meta"]), { build: BUILD, at: old, json: json(["meta"], 2, old) });
  store.saved.set(hash(["sources"]), { build: BUILD, at, json: json(["sources"], 3, at) });
  store.saved.set(hash(["library"]), { build: BUILD, at, json: "{\"queryKey\":" });
  const client = fresh();
  const cache = persist.persister(client, store, BUILD);
  await cache.restore();
  assert.equal(client.getQueryData(["agent"]), undefined);
  assert.equal(client.getQueryData(["meta"]), undefined);
  assert.equal(client.getQueryData(["library"]), undefined);
  assert.equal(client.getQueryData(["sources"]), 3);
  // Another build's and a week-old one are dropped there and then, not kept till something's saved.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(store.writes, [{ put: [], drop: [hash(["agent"]), hash(["meta"])] }]);
  await cache.save();
  assert.deepEqual([...store.saved.keys()], [hash(["sources"])]);
});

test("a restore puts sessions in once the page has painted, or before a save", async () => {
  const store = memory();
  const before = fresh();
  fetched(before, ["conversations"], [{ id: 7 }]);
  fetched(before, ["conversation", 7], { id: 7, messages: [] });
  fetched(before, ["conversation", 8], { id: 8, messages: [] });
  await persist.persister(before, store, BUILD).save();

  let painted;
  const client = fresh();
  await persist.persister(client, store, BUILD).restore(new Promise((resolve) => (painted = resolve)));
  assert.deepEqual(client.getQueryData(["conversations"]), [{ id: 7 }]);
  assert.equal(client.getQueryData(["conversation", 7]), undefined, "not drawn in the first paint");
  painted();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(client.getQueryData(["conversation", 7]), { id: 7, messages: [] });

  const early = fresh();
  const cache = persist.persister(early, store, BUILD);
  await cache.restore(new Promise(() => {})); // never painted (a hidden tab, say)
  await cache.save();
  assert.deepEqual(early.getQueryData(["conversation", 8]), { id: 8, messages: [] });
  assert.equal(store.writes.length, 1, "nothing dropped or written again");
});

test("a restore that comes late doesn't replace what the cache fetched meanwhile", async () => {
  const store = memory();
  const before = fresh();
  fetched(before, ["agent"], "saved", 1_000);
  await persist.persister(before, store, BUILD).save();
  const client = fresh();
  fetched(client, ["agent"], "fetched");
  const cache = persist.persister(client, store, BUILD);
  await cache.restore();
  assert.equal(client.getQueryData(["agent"]), "fetched");
  await cache.save(); // the store still has the older copy: it's written again
  assert.equal(JSON.parse(store.saved.get(hash(["agent"])).json).state.data, "fetched");
});

test("keep saves when the page is hidden or left, if something changed", async () => {
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const win = new EventTarget();
  globalThis.document = doc;
  globalThis.addEventListener = win.addEventListener.bind(win);
  globalThis.removeEventListener = win.removeEventListener.bind(win);
  const client = fresh();
  const store = memory();
  const cache = persist.persister(client, store, BUILD);
  const stop = cache.keep();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    win.dispatchEvent(new Event("pagehide"));
    await settle();
    assert.equal(store.writes.length, 0, "nothing changed");
    await client.fetchQuery({ queryKey: ["agent"], queryFn: async () => ({ models: [] }) });
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    await settle();
    assert.equal(store.writes.length, 1);
    await client.fetchQuery({ queryKey: ["meta"], queryFn: async () => ({}) });
    win.dispatchEvent(new Event("pagehide"));
    await settle();
    assert.deepEqual(store.writes[1].put, [hash(["meta"])]);
  } finally {
    stop();
    delete globalThis.document;
    delete globalThis.addEventListener;
    delete globalThis.removeEventListener;
  }
});

/** Just enough IndexedDB: one database, whose requests and transactions finish a task later. */
function fakeIndexedDB() {
  const later = (fn) => setTimeout(fn, 0);
  const stores = new Map();
  const opened = [];
  let version = 0;
  const request = (fn) => {
    const r = {};
    later(() => {
      r.result = fn();
      r.onsuccess?.();
    });
    return r;
  };
  const db = {
    createObjectStore: (name) => stores.set(name, new Map()),
    transaction(name, mode = "readonly") {
      const data = stores.get(name);
      if (!data) throw new Error(`no store ${name}`);
      const tx = {
        mode,
        committed: false,
        commit() {
          tx.committed = true;
        },
        objectStore: () => ({
          getAllKeys: () => request(() => [...data.keys()].sort()),
          getAll: () => request(() => [...data.keys()].sort().map((k) => data.get(k))),
          put: (value, key) => data.set(key, structuredClone(value)),
          delete: (key) => data.delete(key),
        }),
      };
      db.last = tx;
      later(() => tx.oncomplete?.());
      return tx;
    },
    close() {},
  };
  return {
    stores,
    opened,
    db,
    open(name, v) {
      opened.push([name, v]);
      const r = {};
      later(() => {
        r.result = db;
        if (version < v) {
          version = v;
          r.onupgradeneeded?.();
        }
        r.onsuccess?.();
      });
      return r;
    },
  };
}

test("the IndexedDB store writes and reads back, committing at once", async () => {
  const idb = fakeIndexedDB();
  globalThis.indexedDB = idb;
  try {
    const store = persist.idbStore(persist.DB, undefined);
    const saved = { build: BUILD, at: 1, json: "{}" };
    await store.write(new Map([["a", saved], ["b", saved]]), []);
    assert.ok(idb.db.last.committed, "a write is committed in the same task, before the page may go");
    await store.write(new Map(), ["a"]);
    assert.deepEqual([...(await store.read())], [["b", saved]]);
    assert.deepEqual(idb.opened, [[persist.DB, persist.VERSION]], "opened once");
  } finally {
    delete globalThis.indexedDB;
  }
});

test("the IndexedDB store's first read is the one index.html started, and it uses that database", async () => {
  const idb = fakeIndexedDB();
  globalThis.indexedDB = idb;
  try {
    await new Promise((resolve) => {
      const opening = idb.open(persist.DB, persist.VERSION); // as index.html does
      opening.onupgradeneeded = () => opening.result.createObjectStore(persist.STORE);
      opening.onsuccess = resolve;
    });
    idb.opened.length = 0;
    const saved = { build: BUILD, at: 1, json: "{}" };
    const store = persist.idbStore(persist.DB, Promise.resolve({ db: idb.db, keys: ["x"], values: [saved] }));
    assert.deepEqual([...(await store.read())], [["x", saved]]);
    await store.write(new Map([["y", saved]]), []);
    assert.deepEqual([...(await store.read())], [["y", saved]], "the next read asks the database");
    assert.deepEqual(idb.opened, [], "never opened again");

    const failed = persist.idbStore(persist.DB, Promise.reject(new Error("blocked")));
    assert.deepEqual([...(await failed.read())], [["y", saved]], "an early read that failed is read again");
  } finally {
    delete globalThis.indexedDB;
  }
});

const QUARTERS = {
  current: "26au",
  quarters: [{ code: "26au", name: "Autumn 2026" }, { code: "26su", name: "Summer 2026" }],
};

/** Runs index.html's early script at `path`; returns the addresses it asked for and what it left on window. */
async function runEarly(path, { quarter = null, quarters = QUARTERS } = {}) {
  const asked = [];
  const idb = fakeIndexedDB();
  const window = {
    location: { pathname: path },
    sessionStorage: { getItem: (k) => (k === "quarter" ? quarter : null) },
    indexedDB: idb,
    fetch: async (url) => {
      asked.push(url);
      return url === "/api/quarters" ? Response.json(quarters) : Response.json({});
    },
    URLSearchParams,
    Response,
  };
  window.window = window;
  const script = /<script>([\s\S]*)<\/script>/.exec(earlyFetch())[1];
  vm.runInNewContext(script, window);
  await new Promise((resolve) => setTimeout(resolve, 10));
  return { asked, window, idb };
}

/** The addresses api.ts asks for, by calling it with a fetch that only notes them. */
async function apiAsks(...calls) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return Response.json({});
  };
  try {
    for (const call of calls) await call();
  } finally {
    globalThis.fetch = real;
  }
  return asked;
}

test("on a session, index.html asks early for what the tutor shows first, as api.ts asks for it", async () => {
  const { asked } = await runEarly("/tutor/141");
  const expected = await apiAsks(
    api.quarters, () => api.conversation(141), api.sources, api.meta, api.agent, api.conversations,
    () => api.concepts(), () => api.courses(false), () => api.courses(true, "26au"),
  );
  assert.deepEqual(asked.sort(), expected.sort());
  assert.ok(!asked.some((u) => u.startsWith("/api/grades")), "the tutor doesn't show grades");

  // Never the drawing: asked for early on a reload, it can come back before the last page's leaving save is in.
  const canvas = await runEarly("/tutor/141/canvas");
  assert.deepEqual(canvas.asked.sort(), expected.sort());
  assert.ok(!canvas.asked.includes((await apiAsks(() => api.canvas(141)))[0]));
  for (const path of ["/tutor", "/tutor/map", "/tutor/map/cse410"]) {
    const { asked: some } = await runEarly(path);
    assert.ok(!some.some((u) => /^\/api\/conversations\/\d/.test(u)), path);
    assert.ok(some.includes("/api/conversations"), path);
  }
});

test("on the board, index.html asks early for its layout, plan, library, grades and courses", async () => {
  const { asked } = await runEarly("/", { quarter: "26su" }); // another quarter, picked in this tab
  const expected = await apiAsks(
    api.quarters, api.sources, api.meta, api.agent, api.conversations, () => api.concepts(),
    () => api.board("default"), api.todayPlan, api.library, () => api.courses(false, "26su"), () => api.grades("26su"),
  );
  assert.deepEqual(asked.sort(), expected.sort());
  const stale = await runEarly("/", { quarter: "19wi" }); // a pick that's no longer listed: the current one
  assert.ok(stale.asked.includes((await apiAsks(() => api.grades("26au")))[0]));
});

test("index.html reads the saved cache from the database persist.ts keeps it in", async () => {
  const { window, idb } = await runEarly("/");
  assert.deepEqual(idb.opened, [[persist.DB, persist.VERSION]]);
  assert.ok(idb.stores.has(persist.STORE));
  const read = await window.__saved;
  assert.equal(read.db, idb.db);
  assert.deepEqual([read.keys, read.values], [[], []]);
});

test("a request takes the matching early answer once, a GET only, and asks itself otherwise", async () => {
  const asked = [];
  const real = [globalThis.fetch, performance.now];
  performance.now = () => 1_000; // the page just opened, however long this test run has been going
  globalThis.fetch = async (url, init) => {
    asked.push(`${init.method} ${url}`);
    return Response.json({ from: "fetch" });
  };
  const early = (body) => Promise.resolve(Response.json(body));
  globalThis.__early = new Map([
    ["/api/agent", early({ from: "early" })],
    ["/api/courses?active=false", early({ from: "early" })],
    ["/api/meta", Promise.reject(new TypeError("offline"))],
  ]);
  try {
    assert.deepEqual(await api.agent(), { from: "early" });
    assert.deepEqual(await api.agent(), { from: "fetch" }, "taken once");
    assert.deepEqual(await api.courses(true), { from: "fetch" }, "another query string");
    assert.deepEqual(await api.courses(false), { from: "early" });
    assert.deepEqual(await api.meta(), { from: "fetch" }, "an early request that failed is made again");
    globalThis.__early.set("/api/plans", early({ from: "early" }));
    await api.makePlan("note");
    assert.ok(globalThis.__early.has("/api/plans"), "not taken by a POST");
    assert.deepEqual(asked, ["GET /api/agent", "GET /api/courses?active=true", "GET /api/meta", "POST /api/plans"]);
  } finally {
    [globalThis.fetch, performance.now] = real;
    delete globalThis.__early;
  }
});

test("an early answer isn't taken once the page has been up a while", async () => {
  const real = [globalThis.fetch, performance.now];
  globalThis.fetch = async () => Response.json({ from: "fetch" });
  globalThis.__early = new Map([["/api/agent", Promise.resolve(Response.json({ from: "early" }))]]);
  performance.now = () => 60_000;
  try {
    assert.deepEqual(await api.agent(), { from: "fetch" });
    assert.equal(globalThis.__early.size, 0, "let go of");
  } finally {
    [globalThis.fetch, performance.now] = real;
    delete globalThis.__early;
  }
});

test("a widget's items stand in from the same list over another window until its own come", () => {
  const client = fresh();
  const item = (id, at) => ({ id, at });
  const q = (start, end) => ({ start: new Date(start), end: new Date(end), courses: ["cse410"] });
  const params = (query) => new URLSearchParams(query.start ? { a: "1", start: query.start.toISOString(),
    end: query.end.toISOString() } : { a: "1" });
  const earlier = q("2026-12-01T00:00:00Z", "2026-12-10T00:00:00Z");
  client.setQueryData(["items", params(earlier).toString()], [
    item(1, "2026-12-02T00:00:00Z"), item(2, "2026-12-08T00:00:00Z"), item(3, null),
  ]);
  client.setQueryData(["items", "a=2"], [item(9, "2026-12-08T00:00:00Z")]); // another list
  const now = q("2026-12-05T00:00:00Z", "2026-12-12T00:00:00Z");
  assert.deepEqual(hooks.sameList(client, params(now), now).map((i) => i.id), [2]);
  assert.equal(hooks.sameList(client, params({}), {}), undefined, "a list without a window has nothing to cut");
});

test("the board shows the last visit's copy on its first render, hidden or not", async () => {
  const { useBoard } = await load("./src/board/boardState.ts");
  const saved = { widgets: [{ id: "grades-1", type: "grades" }], layouts: { lg: [], md: [] }, offered: ["grades"] };
  const client = fresh();
  hydrate(client, { queries: [{ queryKey: ["board", "default"], queryHash: hash(["board", "default"]),
    state: { data: saved, dataUpdatedAt: 1, status: "success", fetchStatus: "idle", isInvalidated: true } }] });
  let board;
  function Probe() {
    board = useBoard().board;
    return null;
  }
  renderToStaticMarkup(h(QueryClientProvider, { client }, h(Probe)));
  assert.ok(board.widgets.some((w) => w.id === "grades-1"));
  board = undefined;
  renderToStaticMarkup(h(QueryClientProvider, { client: fresh() }, h(Probe)));
  assert.equal(board, null, "nothing to show until the server answers");
});
