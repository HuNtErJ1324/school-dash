import { useCallback, useSyncExternalStore } from "react";

/**
 * What you're writing to the tutor (the reply box, your answers to a reply's question cards), kept in
 * localStorage until it's sent. Going to the Board tab or another session unmounts the box, and a phone may
 * reload a page it put to sleep; either way the draft is there when you come back. Boxes with the same key show
 * the same draft, in this tab and in others.
 */

const PREFIX = "draft:";
const KEEP_MS = 30 * 24 * 60 * 60 * 1000; // an unsent draft left alone this long is forgotten

const values = new Map<string, unknown>(); // undefined: no draft
const listeners = new Map<string, Set<() => void>>();

// Storage can be missing (tests), blocked (private windows) or full: then drafts last until the page reloads.
function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readDraft(key: string): unknown {
  if (values.has(key)) return values.get(key);
  let value: unknown;
  try {
    const raw = storage()?.getItem(PREFIX + key);
    if (raw) value = (JSON.parse(raw) as { v?: unknown }).v;
  } catch {
    // unreadable: no draft
  }
  values.set(key, value);
  return value;
}

/** Sets a draft, or with undefined, drops it. */
export function writeDraft(key: string, value: unknown): void {
  values.set(key, value);
  try {
    const s = storage();
    if (value === undefined) s?.removeItem(PREFIX + key);
    else s?.setItem(PREFIX + key, JSON.stringify({ v: value, t: Date.now() }));
  } catch {
    // kept in memory only
  }
  listeners.get(key)?.forEach((notify) => notify());
}

export function clearDraft(key: string): void {
  if (readDraft(key) !== undefined) writeDraft(key, undefined);
}

function subscribe(key: string, notify: () => void): () => void {
  let set = listeners.get(key);
  if (!set) listeners.set(key, (set = new Set()));
  set.add(notify);
  return () => {
    set.delete(notify);
    if (!set.size) listeners.delete(key);
  };
}

/** Forgets drafts nobody has touched in a month: answers to cards in deleted sessions, a box never sent. */
export function pruneDrafts(now = Date.now()): void {
  const s = storage();
  if (!s) return;
  try {
    for (let i = s.length - 1; i >= 0; i--) {
      const key = s.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      let t = 0;
      try {
        t = Number((JSON.parse(s.getItem(key) ?? "") as { t?: unknown }).t) || 0;
      } catch {
        // unreadable: drop it
      }
      if (now - t > KEEP_MS) s.removeItem(key);
    }
  } catch {
    // storage turned us away: nothing to tidy
  }
}

pruneDrafts();

// Another tab changed or sent a draft.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    const keys = e.key === null ? [...values.keys()] : e.key.startsWith(PREFIX) ? [e.key.slice(PREFIX.length)] : [];
    for (const key of keys) {
      values.delete(key);
      listeners.get(key)?.forEach((notify) => notify());
    }
  });
}

/**
 * Like useState, for a draft kept under `key`. `empty` is what shows with no draft; a value `isEmpty` calls
 * empty is dropped, not stored. Both must be the same on every render (module constants), since React compares
 * what this returns by identity.
 */
export function useDraft<T>(key: string, empty: T, isEmpty: (value: T) => boolean) {
  const get = () => (readDraft(key) as T | undefined) ?? empty;
  const value = useSyncExternalStore(
    useCallback((notify: () => void) => subscribe(key, notify), [key]),
    get,
    get,
  );
  const set = useCallback(
    (next: T | ((old: T) => T)) => {
      const old = (readDraft(key) as T | undefined) ?? empty;
      const v = typeof next === "function" ? (next as (old: T) => T)(old) : next;
      writeDraft(key, isEmpty(v) ? undefined : v);
    },
    [key, empty, isEmpty],
  );
  return [value, set] as const;
}
