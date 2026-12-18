import { dehydrate, hydrate, type DehydratedState, type Query, type QueryClient } from "@tanstack/react-query";

import { whenIdle } from "./canvas/load";

/**
 * The query cache, kept between visits: opening the app, or a phone reloading a tab it put to sleep, shows the
 * board or the chat you last saw at once, instead of waiting for the network before anything shows. Kept in
 * IndexedDB, not localStorage: drafts are kept there (agent/drafts.ts), and they'd quietly stop surviving a reload
 * once this had taken the quota.
 *
 * What comes back counts as out of date, as after a reload it should: each query shows it and fetches again when
 * it's next shown (most of them at once, from the answers index.html asked for early; api.ts).
 */

// As index.html opens it too (vite.config.ts, earlyFetch).
export const DB = "school-cache";
export const STORE = "queries";
export const VERSION = 1;
const MAX_AGE_MS = 7 * 24 * 3_600_000; // older than this isn't worth showing, even for a moment
const EVERY_MS = 30_000; // saved at most this often, and when the page is hidden or left
export const LIMITS = {
  chars: 1_000_000, // about 2 MB as stored, and a few ms to read back on a phone
  sessions: 10, // the latest sessions with their messages; the sessions list has the rest
};

// What's kept, by the first part of the query's key: the board's and the header's data, and the tutor's. Never a
// canvas's drawing ("session-canvas"): an old one shown from here would be autosaved over the strokes drawn since.
// Grades and whole chats among them: this is one student's own app, reached only over their own tailnet, and what's
// kept goes after a week (or with the next build) at the latest.
const KEPT = new Set([
  "board", "items", "courses", "grades", "plan", "briefs", "library", "quarters", "sources", "meta", "agent",
  "conversations", "conversation", "concepts",
]);

const kept = (q: Query) => KEPT.has(q.queryKey[0] as string) && q.state.data !== undefined;
const isSession = (hash: string) => hash.startsWith('["conversation",'); // a session with its messages

/** A saved query: its dehydrated state as JSON, the build that saved it, and when its data was fetched. */
export interface Saved {
  build: string;
  at: number;
  json: string;
}

/** Where saved queries are kept: IndexedDB (idbStore), or a stand-in in tests. Keyed by query hash. */
export interface Store {
  read(): Promise<Map<string, Saved>>;
  write(put: Map<string, Saved>, drop: string[]): Promise<void>;
}

interface Candidate {
  session: boolean; // a session with its messages, of which only the latest few are kept
  shown: boolean; // on screen now
  at: number;
  size: number;
}

/**
 * Which queries to keep within the limits: what's on screen first, then the board's and the header's data, then
 * the sessions most recently fetched (the one you were in, the ones fetched ahead), as many as fit.
 */
export function choose<C extends Candidate>(all: C[], limits = LIMITS): C[] {
  const order = [...all].sort(
    (a, b) => Number(b.shown) - Number(a.shown) || Number(a.session) - Number(b.session) || b.at - a.at,
  );
  let chars = 0;
  let sessions = 0;
  return order.filter((c) => {
    if ((c.session && sessions >= limits.sessions) || chars + c.size > limits.chars) return false;
    chars += c.size;
    if (c.session) sessions++;
    return true;
  });
}

// What the store holds, as far as this page knows, so a save writes only what changed: data the cache still
// holds as the same object (React Query keeps an unchanged answer's object) is the data that was saved.
interface Stored {
  data: unknown;
  size: number;
}
const UNKNOWN = Symbol("not read back");

/**
 * Saving and restoring one QueryClient's cache in `store`, for this `build` (the entry's hashed address: a deploy
 * starts afresh, since its API answers may have a new shape).
 */
export function persister(client: QueryClient, store: Store, build: string) {
  const stored = new Map<string, Stored>();
  let rest: (() => void) | undefined; // puts in the restored sessions, until it has

  /**
   * Put what an earlier visit saved into the cache, unless the cache has something newer already. Sessions with
   * their messages, the slowest part of a page to draw, wait for `later` (the page's first paint), so the page
   * shows without waiting for them.
   */
  async function restore(later?: Promise<unknown>): Promise<void> {
    const saved = await store.read();
    const now = Date.now();
    const current = (s: Saved) => s.build === build && now - s.at < MAX_AGE_MS;
    // Another build's, or over a week old: deleted now, not only skipped, so it doesn't stay on a device that
    // never saves again. Should that fail, the next save drops it as it drops anything it doesn't keep.
    const stale = [...saved].filter(([, s]) => !current(s)).map(([hash]) => hash);
    if (stale.length) void store.write(new Map(), stale).catch(() => undefined);
    for (const hash of saved.keys()) stored.set(hash, { data: UNKNOWN, size: 0 });
    const usable = [...saved]
      .filter(([, s]) => current(s))
      .map(([hash, s]) => ({ hash, s, session: isSession(hash), shown: false, at: s.at }))
      .map((c) => ({ ...c, size: c.s.json.length }));
    const restored: { hash: string; size: number; query: DehydratedState["queries"][number] }[] = [];
    for (const { hash, s, size } of choose(usable)) {
      try {
        const query = JSON.parse(s.json) as DehydratedState["queries"][number];
        restored.push({ hash, size, query: { ...query, state: { ...query.state, isInvalidated: true } } });
      } catch {
        // Not readable after all: left out, and dropped by the next save.
      }
    }
    const put = (some: typeof restored) => {
      hydrate(client, { queries: some.map((r) => r.query) });
      for (const { hash, size, query: saved } of some) {
        const query = client.getQueryCache().get(hash);
        // Unless the cache had newer data already (fetched while this was read), it now holds what's stored.
        if (query?.state.dataUpdatedAt !== saved.state.dataUpdatedAt) continue;
        stored.set(hash, { data: query.state.data, size });
      }
    };
    put(restored.filter((r) => !isSession(r.hash)));
    rest = () => {
      rest = undefined;
      put(restored.filter((r) => isSession(r.hash)));
    };
    if (later) void later.then(() => rest?.());
    else rest();
  }

  /** Write what changed since the last save, and drop what's no longer kept. */
  async function save(): Promise<void> {
    rest?.(); // what's restored is saved again, not dropped for not being in the cache yet
    const queries = client.getQueryCache().getAll().filter(kept);
    const changed = new Set(queries.filter((q) => stored.get(q.queryHash)?.data !== q.state.data));
    const json = new Map<string, string>();
    for (const query of dehydrate(client, { shouldDehydrateQuery: (q) => changed.has(q) }).queries) {
      // As a settled success: a refresh that failed (offline, say) still leaves data worth showing next time.
      const state = { ...query.state, status: "success", fetchStatus: "idle", error: null, fetchFailureCount: 0,
        fetchFailureReason: null };
      json.set(query.queryHash, JSON.stringify({ ...query, state }));
    }
    const chosen = choose(
      queries.map((query) => ({
        query,
        session: isSession(query.queryHash),
        shown: query.getObserversCount() > 0,
        at: query.state.dataUpdatedAt,
        size: json.get(query.queryHash)?.length ?? stored.get(query.queryHash)!.size,
      })),
    );
    const put = new Map<string, Saved>();
    for (const { query, at } of chosen) {
      const text = json.get(query.queryHash);
      if (text === undefined) continue;
      put.set(query.queryHash, { build, at, json: text });
      // Noted before the write is done, so a save that starts meanwhile doesn't do it again.
      stored.set(query.queryHash, { data: query.state.data, size: text.length });
    }
    const keep = new Set(chosen.map((c) => c.query.queryHash));
    const drop = [...stored.keys()].filter((hash) => !keep.has(hash));
    for (const hash of drop) stored.delete(hash);
    if (!put.size && !drop.length) return;
    try {
      await store.write(put, drop);
    } catch (e) {
      // Not written after all (out of space, say): the next save tries again.
      for (const hash of [...put.keys(), ...drop]) stored.set(hash, { data: UNKNOWN, size: 0 });
      throw e;
    }
  }

  /**
   * Save when the page is hidden or left (a phone may discard a hidden tab without another word), and otherwise
   * after a change, at most every 30 s and when the browser is idle. Returns a stop.
   */
  function keep(): () => void {
    let changed = false;
    let last = Date.now();
    let cancel: (() => void) | undefined;
    const flush = () => {
      cancel?.();
      cancel = undefined;
      if (!changed) return;
      changed = false;
      last = Date.now();
      void save().catch(() => undefined);
    };
    const later = () => {
      changed = true;
      if (cancel) return;
      let idle: (() => void) | undefined;
      const timer = setTimeout(() => (idle = whenIdle(flush)), Math.max(0, last + EVERY_MS - Date.now()));
      cancel = () => {
        clearTimeout(timer);
        idle?.();
      };
    };
    const stop = client.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "success" && kept(event.query)) later();
      else if (event.type === "removed" && stored.has(event.query.queryHash)) later();
    });
    const hidden = () => document.visibilityState === "hidden" && flush();
    addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      stop();
      cancel?.();
      removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", hidden);
    };
  }

  return { restore, save, keep };
}

const done = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const byHash = (keys: IDBValidKey[], values: unknown[]) =>
  new Map(keys.map((key, i) => [String(key), values[i] as Saved]));

/** What index.html read from the store as the page started (vite.config.ts, earlyFetch), with the open database. */
export type EarlyRead = Promise<{ db: IDBDatabase; keys: IDBValidKey[]; values: unknown[] }>;

/**
 * The browser's IndexedDB as a Store, opened on first use. The first read is the one index.html started before the
 * app's code came, when it did (`early`), so on a first visit nothing waits for the database to open, and on a
 * reload its answer is mostly in by the time the app asks.
 */
export function idbStore(name = DB, early = (globalThis as { __saved?: EarlyRead }).__saved): Store {
  const earlyDb = early?.then((r) => r.db, () => undefined);
  let db: Promise<IDBDatabase> | undefined;
  const open = () =>
    (db ??= (async () => {
      const opened =
        (await earlyDb) ??
        (await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(name, VERSION);
          request.onupgradeneeded = () => request.result.createObjectStore(STORE);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
          request.onblocked = () => reject(new Error("The saved cache is held open by another tab"));
        }));
      opened.onversionchange = () => opened.close(); // another tab with a newer layout: let it have it
      return opened;
    })());
  return {
    async read() {
      const first = await early?.catch(() => undefined);
      early = undefined;
      if (first) return byHash(first.keys, first.values);
      const queries = (await open()).transaction(STORE, "readonly").objectStore(STORE);
      return byHash(...(await Promise.all([done(queries.getAllKeys()), done(queries.getAll())])));
    },
    async write(put, drop) {
      const tx = (await open()).transaction(STORE, "readwrite");
      const queries = tx.objectStore(STORE);
      for (const [hash, saved] of put) queries.put(saved, hash);
      for (const hash of drop) queries.delete(hash);
      tx.commit?.(); // now, not once this task is over: the page may be going
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    },
  };
}
