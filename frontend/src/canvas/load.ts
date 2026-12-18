import { queryOptions } from "@tanstack/react-query";

import { api, HttpError, type CanvasData, type Conversation } from "../api";
import { NOTHING_SENT, studentHash } from "./link";

/**
 * Getting a session's canvas ready before you open it: its code (Excalidraw, the biggest chunk the app has) and its
 * saved drawing, each fetched once and in parallel, ahead of time. Kept in the main bundle, without Excalidraw.
 */

type Module = typeof import("./SessionCanvas");

let loading: Promise<Module> | null = null;

/** The canvas component once its code is in: rendered directly, so opening skips React's Suspense hold. */
export let LoadedCanvas: Module["default"] | null = null;

/** Start (or join) loading the canvas's code. A failed load can be tried again. */
export function loadCanvas(): Promise<Module> {
  loading ??= import("./SessionCanvas").then(
    (module) => {
      LoadedCanvas = module.default;
      return module;
    },
    (e: unknown) => {
      loading = null;
      throw e;
    },
  );
  return loading;
}

/** Run `fn` when the page is idle (Safari has no requestIdleCallback: a short timeout instead). Returns a cancel. */
export function whenIdle(fn: () => void, timeout = 2000): () => void {
  if (typeof requestIdleCallback === "function") {
    const handle = requestIdleCallback(fn, { timeout });
    return () => cancelIdleCallback(handle);
  }
  const handle = setTimeout(fn, 200);
  return () => clearTimeout(handle);
}

/** Whether to fetch ahead what you may never open: not on a connection that asks to save data. */
export const mayPrefetch = (): boolean =>
  !(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;

/** Whether the device has memory to spare for what it may not show: browsers that don't say are taken to. */
export function roomy(): boolean {
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  return memory === undefined || memory >= 4;
}

// When you last typed, scrolled or pressed something (a chat scrolling itself to its end counts too): work that can
// wait, like mounting a canvas ahead of time, waits for a pause, so it doesn't hold up a key, a frame of the scroll
// or what you press next.
// Watched from the start, so a chat that opened scrolling itself to its end before anything waited still counts.
const QUIET_MS = 1000;
let stirred = -Infinity;

if (typeof window !== "undefined") {
  const stir = () => (stirred = performance.now());
  for (const type of ["keydown", "input", "wheel", "touchmove", "scroll", "pointerdown"]) {
    window.addEventListener(type, stir, { capture: true, passive: true });
  }
}

/** Run `fn` once the page is idle and nothing has been typed, scrolled or pressed for a moment. Returns a cancel. */
export function whenQuiet(fn: () => void): () => void {
  let cancel = () => {};
  const check = () => {
    const wait = stirred + QUIET_MS - performance.now();
    if (wait <= 0) return fn();
    const timer = setTimeout(() => (cancel = whenIdle(check)), wait);
    cancel = () => clearTimeout(timer);
  };
  cancel = whenIdle(check);
  return () => cancel();
}

// When you last opened each session's canvas, kept in this browser: a canvas opened lately is mounted ahead of
// time (TutorPage), one that isn't only has its code and drawing fetched.
const OPENED = "canvas-opened";
const LATELY_MS = 7 * 24 * 60 * 60_000;

function readOpened(): Record<string, number> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(OPENED) ?? "{}");
    return saved && typeof saved === "object" ? (saved as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/** Note that a session's canvas was opened now, forgetting those not opened lately. */
export function noteOpened(conversationId: number, now = Date.now()): void {
  const opened = Object.entries(readOpened()).filter(([id]) => id !== String(conversationId));
  const lately = opened.filter(([, at]) => now - at < LATELY_MS);
  try {
    localStorage.setItem(OPENED, JSON.stringify(Object.fromEntries([...lately, [conversationId, now]])));
  } catch {
    // not remembered: the canvas is only fetched ahead next time
  }
}

/** Whether a session's canvas was opened in this browser lately (the last week). */
export function openedLately(conversationId: number, now = Date.now()): boolean {
  const at = readOpened()[conversationId];
  return typeof at === "number" && now - at < LATELY_MS;
}

// Saves still in flight, by session: a fetch of the drawing waits for them, or it could bring back the drawing as
// it was before the save and the next autosave would write that back over your newer strokes. Its images count
// too, or the drawing would come back without one still going up.
const saving = new Map<number, Set<Promise<unknown>>>();
// How many saves each session's canvas has started, ever: a drawing fetched before none since is still current.
const saves = new Map<number, number>();

/** How many saves of a session's canvas have started so far (on this page). */
export const savesOf = (conversationId: number): number => saves.get(conversationId) ?? 0;

/** Note a save of a session's canvas (its drawing or an image), so fetches of it wait until it's done. */
export function trackSave(conversationId: number, save: Promise<unknown>): void {
  saves.set(conversationId, savesOf(conversationId) + 1);
  const pending = saving.get(conversationId) ?? new Set();
  saving.set(conversationId, pending.add(save));
  void save
    .catch(() => undefined)
    .finally(() => {
      pending.delete(save);
      if (!pending.size && saving.get(conversationId) === pending) saving.delete(conversationId);
    });
}

/** Wait for a session's saves in flight, whether they worked or not. */
export const saved = (conversationId: number): Promise<unknown> => Promise.allSettled(saving.get(conversationId) ?? []);

// Each mounted canvas's flush, which saves now what it hasn't yet: a reload the page makes for itself (main.tsx)
// does that first.
const flushes = new Set<() => void>();

/** Note a mounted canvas's flush; returns its removal, for when it unmounts. */
export function addFlush(flush: () => void): () => void {
  flushes.add(flush);
  return () => flushes.delete(flush);
}

/** Save every mounted canvas's unsaved work now, and wait for all saves in flight (but no longer than `ms`). */
export async function saveAll(ms = 10_000): Promise<void> {
  for (const flush of flushes) flush();
  const pending = [...saving.values()].flatMap((saves) => [...saves]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise((wait) => (timer = setTimeout(wait, ms)));
  await Promise.race([Promise.allSettled(pending), late]).finally(() => clearTimeout(timer));
}

/**
 * A session's canvas (made the first time). Never served from a cache older than the last save: a canvas that
 * saved drops its query when it unmounts, and the fetch waits for any save in flight. A session known to have one
 * is read with a GET, which can never make one, so fetching it ahead is safe; otherwise opening it makes it.
 */
export const canvasQuery = (conversationId: number) =>
  queryOptions({
    queryKey: ["session-canvas", conversationId],
    queryFn: async ({ client }): Promise<CanvasData> => {
      await saved(conversationId);
      const known =
        client.getQueryData<Conversation>(["conversation", conversationId])?.canvas_id ??
        client.getQueryData<Conversation[]>(["conversations"])?.find((c) => c.id === conversationId)?.canvas_id;
      if (known != null) {
        try {
          return await api.canvas(conversationId);
        } catch (e) {
          if (!(e instanceof HttpError && e.status === 404)) throw e;
        }
      }
      return api.sessionCanvas(conversationId);
    },
    staleTime: Infinity,
    gcTime: 60_000,
  });

/**
 * The fingerprint of the work a saved canvas last sent the tutor (studentHash; the page keeps it as state.sent).
 * A canvas that sent snapshots before it kept one counts its saved work as sent; one that never sent, an empty page.
 */
export function lastSent(canvas: Pick<CanvasData, "scene" | "state">): string {
  const { sent, frames } = canvas.state;
  if (typeof sent === "string") return sent;
  const sentBefore = !!frames && typeof frames === "object" && Object.keys(frames).length > 0;
  return sentBefore ? studentHash(canvas.scene.elements ?? []) : NOTHING_SENT;
}

/** Whether a saved canvas holds work that wasn't sent to the tutor yet. */
export function savedChanged(canvas: CanvasData): boolean {
  return studentHash(canvas.scene.elements ?? []) !== lastSent(canvas);
}
