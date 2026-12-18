import { CaptureUpdateAction, getSceneVersion, restoreElements } from "@excalidraw/excalidraw";
import type { ExcalidrawElement, OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { AppState, BinaryFileData, BinaryFiles, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { useEffect, useLayoutEffect, useState, type RefObject } from "react";

import { api, canvasFileUrl, SaveConflict, type CanvasData } from "../api";
import { blobToDataUrl, dataUrlToBlob, imageFile } from "./annotate";
import { addFlush, trackSave } from "./load";

/**
 * Saving a session's canvas: a moment after you stop drawing, and as the page goes away. A save goes only over the
 * revision of the drawing it was based on (api.saveCanvasScene), so a board that's out of date (another tab or a
 * phone saved since) can't write over what was drawn there: the save is refused, the board brings in the drawing as
 * saved, merges it with its own (mergeElements, mergePage) and saves the two. Saves go one at a time; what changes
 * while one is going goes with the next. A board kept mounted out of sight checks the revision before it shows
 * again or draws a reply (sync), and the work a page couldn't get up as it went away is kept in this browser (the
 * journal) and merged in and saved the next time the canvas loads. What you erase is saved too, as tombstones
 * (bodyOf), so an erase on one device stays erased on the others.
 */

// How long an erased element is saved as a tombstone. Longer than the journal is kept, so work a page kept can't
// bring back what was erased elsewhere since; past it, a board that has the element as it was saved still knows it
// was erased elsewhere (mergeElements' `known`).
const TOMBSTONE_MS = 30 * 24 * 60 * 60_000;
// How long the journal's work is kept for the next load: older than that, it's no one's work in progress.
const JOURNAL_MS = 7 * 24 * 60 * 60_000;

/** The page's bookkeeping saved with the drawing, as far as saving goes (CanvasBoard's PageState). */
export interface PageLike {
  applied: number[];
  frames: Record<string, unknown>;
  areas: Record<string, unknown>;
  sent: string;
}

/** The bits of an Excalidraw element a merge goes by. */
interface Mergeable {
  id: string;
  version: number;
  versionNonce: number;
  isDeleted?: boolean;
  updated?: number; // when it was last edited, as the device that edited it tells the time
  index?: string | null;
  customData?: Record<string, unknown>;
}

const NONE: ReadonlySet<string> = new Set();

/**
 * Two copies of the drawing as one, element by element: whichever side edited it last (Excalidraw counts every edit
 * of an element in its `version`; a tie goes to a deletion, then to the lower versionNonce, as Excalidraw's own
 * reconcileElements has it), and whatever only one side has. `editing` are this side's elements being drawn or typed
 * right now: kept as they are.
 *
 * Deleted elements count as edits like any other, and are saved as tombstones (bodyOf), so an erase on either side
 * is the later edit of its element and stays erased. An element only this side has is new here, or edited here
 * since it was saved, and is kept; unless `known` (each element's version as the other side was last known to have
 * it) says the other side had it as it is here: then it was erased there, in a save from before tombstones or one
 * that let go of its tombstone (TOMBSTONE_MS), and it's deleted here too. A tutor's reply drawn on both sides (each
 * draws it with ids of its own) is kept once, as the other side drew it, and so is a card's area marked out on both
 * (each with marks of its own): by the newer marks, the other side's at a tie. The marks deleted are this side's or
 * the other's; `areas` are the keys of the areas whose marks are this side's (mergePage keeps this side's area).
 *
 * `ours`: this side has something the other lacks (it needs saving). `theirs`: the other side has something this
 * one lacks, a tombstone too (the board needs it, so its saves carry it on). The elements come in drawing order (by
 * their fractional index).
 */
export function mergeElements<E extends Mergeable>(
  local: readonly E[],
  remote: readonly E[],
  editing: ReadonlySet<string> = NONE,
  known?: ReadonlyMap<string, number>,
): { elements: E[]; ours: boolean; theirs: boolean; areas: string[] } {
  const there = new Map(remote.map((e) => [e.id, e]));
  const here = new Set(local.map((e) => e.id));
  const drawnThere = new Set(remote.filter((e) => !e.isDeleted && tutorOf(e) !== undefined).map(tutorOf));
  const merged = new Map(there);
  let ours = false;
  let theirs = remote.some((e) => !here.has(e.id));
  for (const mine of local) {
    const other = there.get(mine.id);
    if (other === undefined) {
      if (mine.isDeleted) merged.set(mine.id, mine);
      else if (drawnThere.has(tutorOf(mine)) || known?.get(mine.id) === mine.version) {
        merged.set(mine.id, erased(mine));
        theirs = true;
      } else {
        merged.set(mine.id, mine); // drawn or edited here since
        ours = true;
      }
      continue;
    }
    const same = mine.version === other.version && mine.versionNonce === other.versionNonce;
    if (same) continue;
    if (editing.has(mine.id) || later(mine, other)) {
      merged.set(mine.id, mine);
      ours = true;
    } else {
      theirs = true;
    }
  }
  // Each card's area marked out on both sides at once: the newer marks stay.
  const marks = new Map<string, { mine: E[]; theirs: E[] }>();
  for (const e of merged.values()) {
    const key = e.customData?.area;
    if (e.isDeleted || typeof key !== "string") continue;
    const sides = marks.get(key) ?? { mine: [], theirs: [] };
    marks.set(key, sides);
    (there.has(e.id) ? sides.theirs : sides.mine).push(e);
  }
  const areas: string[] = [];
  for (const [key, sides] of marks) {
    if (!sides.mine.length || !sides.theirs.length) continue;
    const mineNewer = newest(sides.mine) > newest(sides.theirs);
    for (const e of mineNewer ? sides.theirs : sides.mine) merged.set(e.id, erased(e));
    if (mineNewer) {
      areas.push(key);
      ours = true;
    } else {
      theirs = true;
    }
  }
  return { elements: [...merged.values()].sort(byIndex), ours, theirs, areas };
}

/** Whether `a` is a later edit of an element than `b`, another copy of it. */
function later(a: Mergeable, b: Mergeable): boolean {
  if (a.version !== b.version) return a.version > b.version;
  if (!a.isDeleted !== !b.isDeleted) return !!a.isDeleted; // an erase and an edit of the same one: the erase stays
  return a.versionNonce < b.versionNonce;
}

/** An element deleted as Excalidraw deletes one: a version up, so a merge elsewhere takes it as the later edit. */
const erased = <E extends Mergeable>(e: E): E =>
  ({ ...e, isDeleted: true, version: e.version + 1, versionNonce: nonce(), updated: Date.now() });

const newest = (elements: readonly Mergeable[]) => Math.max(...elements.map((e) => e.updated ?? 0));
const tutorOf = (e: Mergeable): unknown => e.customData?.tutor;
const nonce = () => Math.floor(Math.random() * 2 ** 31);

/**
 * A deleted element as it's saved or journaled: everything a merge goes by, but of a stroke's points only its ends,
 * which keep it an element Excalidraw takes in. Nothing draws a deleted element, and the points are most of a
 * stroke's size.
 */
function tombstone<E extends Mergeable>(e: E): E {
  const { points, pressures } = e as { points?: unknown; pressures?: unknown };
  if (!Array.isArray(points) || points.length <= 2) return e;
  const ends = (all: unknown[]) => [all[0], all[all.length - 1]];
  const pressed = Array.isArray(pressures) && pressures.length > 0;
  return { ...e, points: ends(points), ...(pressed ? { pressures: ends(pressures) } : {}) };
}

/** Drawing order, as Excalidraw sorts by fractional index; it renumbers any that clash once they're in. */
function byIndex(a: Mergeable, b: Mergeable): number {
  const x = a.index ?? null;
  const y = b.index ?? null;
  if (x === y) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  if (x === null) return 1;
  if (y === null) return -1;
  return x < y ? -1 : 1;
}

/**
 * The page's state from both sides: the replies drawn by either; the snapshot frames and card areas key by key, over
 * `base` (the state this side's drawing was based on): what this side added, changed or let go of since (keepLast,
 * dropArea) stays so, unless the other side changed it too, and the rest is the other side's, so one the other side
 * let go of stays gone and one let go of here doesn't come back; and other keys this side's. What was last sent to
 * the tutor is this side's if it sent since (`sentHere`: a send, not Excalidraw renumbering the work as it loads it),
 * else the other side's. The areas whose marks the merge of the elements kept as this side's (`marked`,
 * mergeElements' `areas`) are this side's, so an area is where its frame is drawn. `ours`: the page has something of
 * this side's the other lacks, a reply noted as drawn aside (one that drew comes with its elements; one that didn't
 * needn't be saved).
 */
export function mergePage<P extends PageLike>(
  local: P,
  remote: P,
  base: PageLike,
  sentHere: boolean,
  marked: readonly string[] = [],
): { page: P; ours: boolean } {
  let ours = sentHere && local.sent !== remote.sent;
  const merge = (
    mine: Record<string, unknown>,
    before: Record<string, unknown>,
    theirs: Record<string, unknown>,
    kept: readonly string[] = [],
  ) => {
    const merged = { ...theirs };
    for (const key of new Set([...Object.keys(mine), ...Object.keys(before)])) {
      const [here, was, there] = [valueAt(mine, key), valueAt(before, key), valueAt(theirs, key)];
      const keep = here !== undefined && kept.includes(key);
      if (!keep && (same(here, was) || !same(there, was))) continue; // not changed here, or changed there too
      if (here === undefined) delete merged[key];
      else merged[key] = here;
      ours ||= !same(here, there);
    }
    return merged;
  };
  const page = {
    ...remote,
    ...local,
    applied: [...new Set([...remote.applied, ...local.applied])],
    frames: merge(local.frames, base.frames, remote.frames),
    areas: merge(local.areas, base.areas, remote.areas, marked),
    sent: sentHere ? local.sent : remote.sent,
  } as P;
  return { page, ours };
}

const valueAt = (record: Record<string, unknown>, key: string): unknown =>
  Object.hasOwn(record, key) ? record[key] : undefined;

/** Whether two of the page's values (JSON) are the same, whatever order their keys come in. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
  const keys = Object.keys(x);
  return keys.length === Object.keys(y).length && keys.every((key) => Object.hasOwn(y, key) && same(x[key], y[key]));
}

/** What the journal keeps of a canvas's work that hadn't gone up as the page went away. */
export interface JournalEntry {
  canvasId: number;
  // With the id, which canvas it is: SQLite gives a deleted session's canvas id to the next canvas made (journaledFor).
  conversationId: number | null;
  createdAt: string;
  base: number | null; // the revision it was based on
  baseState: Record<string, unknown>; // the page's state at that revision
  // Only those changed since the last save (deleted ones too, so a stroke erased here stays erased): the rest the
  // server has. Small, so the write as the page goes is done before it's gone: a value over 64 KB goes to the
  // database as a blob, which the page has to stay for, and a whole scene is several times that.
  elements: readonly unknown[];
  appState: Record<string, unknown>;
  state: Record<string, unknown>;
  sentHere?: boolean; // `state.sent` is a send made since `base` (mergePage)
  files: string[]; // the images it shows, by file id: their data goes up on its own, and isn't kept here
  at: number;
}

/** Where work that didn't go up is kept: IndexedDB (idbJournal), or a stand-in in tests. One entry a canvas. */
export interface Journal {
  /** Start opening it, so a write as the page goes away doesn't have to wait. */
  open(): void;
  /** Write an entry, started at once and committed at once: false when it can't be (not open yet, say). */
  write(entry: JournalEntry): boolean;
  read(canvasId: number): Promise<JournalEntry | undefined>;
  clear(canvasId: number): void;
  /** Let go of the entries written before `before` (ms since the epoch), any canvas's: once a page is enough. */
  forget(before: number): void;
}

/** Whether a journal entry is this canvas's, and not that of a deleted session's canvas whose id it was given. */
function journaledFor(entry: JournalEntry, canvas: CanvasData): boolean {
  // The same time, which the server may write differently for a canvas it just made and the same one read back.
  const { createdAt } = entry;
  const made = createdAt === canvas.created_at || Date.parse(createdAt) === Date.parse(canvas.created_at);
  return entry.canvasId === canvas.id && entry.conversationId === canvas.conversation_id && made;
}

/**
 * The journal in IndexedDB, a database of its own: persist.ts's query cache (and index.html's early read of it) has
 * its layout, and a scene doesn't belong in it. Written as the page goes away, so the write starts at once and is
 * committed at once (persist.ts found that survives a reload); the database is opened ahead of that.
 */
export function idbJournal(name = "canvas-journal"): Journal {
  const STORE = "scenes";
  let db: IDBDatabase | null = null;
  let opening: Promise<IDBDatabase | null> | null = null;
  let forgot = false;
  const open = () =>
    (opening ??= new Promise((resolve) => {
      try {
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE);
        request.onsuccess = () => {
          db = request.result;
          db.onversionchange = () => {
            db?.close();
            db = null;
            opening = null;
          };
          resolve(db);
        };
        request.onerror = request.onblocked = () => resolve(null);
      } catch {
        resolve(null); // no IndexedDB here: nothing is kept
      }
    }));
  return {
    open: () => void open(),
    write(entry) {
      if (!db) return false;
      try {
        const tx = db.transaction(STORE, "readwrite");
        tx.objectStore(STORE).put(entry, entry.canvasId);
        tx.commit?.(); // now, not once this task is over: the page is going
        return true;
      } catch {
        return false;
      }
    },
    async read(canvasId) {
      const opened = await open();
      if (!opened) return undefined;
      return new Promise((resolve) => {
        try {
          const request = opened.transaction(STORE, "readonly").objectStore(STORE).get(canvasId);
          request.onsuccess = () => resolve(request.result as JournalEntry | undefined);
          request.onerror = () => resolve(undefined);
        } catch {
          resolve(undefined);
        }
      });
    },
    clear(canvasId) {
      void open().then((opened) => {
        try {
          const tx = opened?.transaction(STORE, "readwrite");
          tx?.objectStore(STORE).delete(canvasId);
          tx?.commit?.();
        } catch {
          // left for the next load, which finds nothing in it that isn't saved
        }
      });
    },
    forget(before) {
      if (forgot) return;
      forgot = true;
      void open().then((opened) => {
        try {
          const request = opened?.transaction(STORE, "readwrite").objectStore(STORE).openCursor();
          if (!request) return;
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            const { at } = cursor.value as Partial<JournalEntry>;
            if (!(typeof at === "number" && at >= before)) cursor.delete();
            cursor.continue();
          };
        } catch {
          // left for another page
        }
      });
    },
  };
}

const journal = idbJournal();

/** The live drawing, as a save needs it: Excalidraw while it's mounted and loaded. */
export interface LiveBoard {
  elements(): readonly OrderedExcalidrawElement[]; // deleted ones included
  appState(): AppState;
  files(): BinaryFiles;
  /** Put in the drawing as merged: not an edit of yours, so out of the undo history. */
  replace(elements: readonly OrderedExcalidrawElement[]): void;
  addFiles(files: BinaryFileData[]): void;
}

export function liveBoard(ex: ExcalidrawImperativeAPI): LiveBoard {
  return {
    elements: () => ex.getSceneElementsIncludingDeleted(),
    appState: () => ex.getAppState(),
    files: () => ex.getFiles(),
    replace: (elements) => ex.updateScene({ elements, captureUpdate: CaptureUpdateAction.NEVER }),
    addFiles: (files) => ex.addFiles(files),
  };
}

/** The scene as Excalidraw last reported it, loaded and alive. */
interface Reported {
  elements: readonly OrderedExcalidrawElement[]; // deleted ones included
  appState: AppState;
  files: BinaryFiles;
}

/** What a save would store, in short: when it's what was last saved, there's nothing to send. */
function signatureOf({ elements, appState }: Reported, stateVersion: number): string {
  const { scrollX, scrollY, zoom } = appState;
  return [getSceneVersion(elements), Math.round(scrollX), Math.round(scrollY), zoom.value, stateVersion].join(":");
}

const viewOf = ({ scrollX, scrollY, zoom, viewBackgroundColor }: AppState) =>
  ({ scrollX, scrollY, zoom, viewBackgroundColor });

/** The elements being drawn, typed or resized right now: a merge leaves them as they are. */
function editingOf(appState: AppState): ReadonlySet<string> {
  const ids = [appState.newElement?.id, appState.editingTextElement?.id, appState.resizingElement?.id];
  return new Set(ids.filter((id): id is string => !!id));
}

/**
 * The images a drawing shows, as Excalidraw takes them (data URLs): only those its images use, of the canvas's
 * `files` (its folder also keeps the files of images since deleted). One that won't load counts as missing.
 */
export async function loadImages(
  canvasId: number,
  files: readonly { id: string; mime_type: string }[],
  elements: readonly unknown[],
): Promise<{ files: BinaryFileData[]; missing: number }> {
  const used = new Set<string>();
  for (const e of elements as Partial<ExcalidrawElement & { fileId: string }>[]) {
    if (e.type === "image" && !e.isDeleted && e.fileId) used.add(e.fileId);
  }
  const loaded = await Promise.all(
    files
      .filter((f) => used.has(f.id))
      .map(async (f) => {
        try {
          const res = await fetch(canvasFileUrl(canvasId, f.id));
          return res.ok ? imageFile(f.id, await blobToDataUrl(await res.blob()), f.mime_type) : null;
        } catch {
          return null;
        }
      }),
  );
  const found = loaded.filter((f) => f !== null);
  return { files: found, missing: loaded.length - found.length };
}

export interface SaverOptions<P extends PageLike> {
  canvas: CanvasData; // as loaded
  page: { current: P };
  /** The page's state as a fetched canvas has it. */
  read: (canvas: CanvasData) => P;
  /** The live drawing, once it's in and while it's mounted. */
  board: () => LiveBoard | null;
  journal?: Journal;
  onError?: (message: string | null) => void;
  /** The drawing as saved elsewhere was brought in (the board's merged with it). */
  onPulled?: (canvas: CanvasData) => void;
}

/**
 * One board's saving (see the top of this file). Saves, the pulls a refused save makes and the merging of a journal
 * go one after another (`tail`); a save takes the scene as it is when it starts, so changes made while one is going
 * go with the next. The save as the page goes away can't wait its turn: it goes at once (`leave`).
 */
export class Saver<P extends PageLike> {
  private readonly canvas: CanvasData;
  private readonly page: { current: P };
  private readonly options: SaverOptions<P>;
  private readonly journal: Journal;
  private reported: Reported | null = null;
  private listening = true; // off from the moment the board starts to unmount
  private gone = false; // unmounted: nothing more is scheduled
  private last = ""; // the signature of what was last saved, or is being saved
  private stateVersion = 0; // one up with every change to the page's state (touch)
  private edits = 0; // one up with every report and touch: which journal entry a save covers
  private sentEdit = -1; // `edits` as what was sent last changed here, till a save covers it (-1: none since)
  private left = ""; // the signature the last leaving save sent
  private savedVersions = new Map<string, number>(); // each element's version as the server has it, as far as known
  private knownAt: number | undefined; // the revision savedVersions are of (undefined: not known)
  private journaled = -1; // `edits` as the journal was written (-1: nothing in it this page must clear)
  private unreplayed: JournalEntry | undefined; // read from the journal, not merged in yet
  private readonly reading: Promise<void>;
  private base: number | undefined; // the revision the board's drawing is based on
  private basePage: P; // the page's state at that revision
  private tail: Promise<void> = Promise.resolve();
  private queued = false; // a save is waiting its turn: it takes whatever is newest when it starts
  private putting = 0; // saves on their way to the server
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly savedFiles: Set<string>;
  private readonly serverFiles: Map<string, string>; // the canvas's images on the server: id -> type

  constructor(options: SaverOptions<P>) {
    this.options = options;
    this.canvas = options.canvas;
    this.page = options.page;
    this.journal = options.journal ?? journal;
    this.base = typeof this.canvas.revision === "number" ? this.canvas.revision : undefined;
    this.basePage = { ...options.page.current };
    this.savedFiles = new Set(this.canvas.files.map((f) => f.id));
    this.serverFiles = new Map(this.canvas.files.map((f) => [f.id, f.mime_type]));
    this.journal.open();
    // Read now, so a page that goes away before it's merged in keeps it (leave). Only this canvas's work, and only
    // lately's: another's, or a week old, is let go of, unless this page has written its own over it since.
    this.reading = this.journal.read(this.canvas.id).then(
      (entry) => {
        const now = Date.now();
        if (entry && journaledFor(entry, this.canvas) && now - entry.at < JOURNAL_MS) this.unreplayed = entry;
        else if (entry && this.journaled < 0) this.journal.clear(this.canvas.id);
        this.journal.forget(now - JOURNAL_MS);
      },
      () => undefined,
    );
  }

  /** Excalidraw's onChange. It only reports once the saved scene is in (not while isLoading). */
  record = (elements: readonly OrderedExcalidrawElement[], appState: AppState, files: BinaryFiles) => {
    if (!this.listening) return;
    const first = this.reported === null;
    this.reported = { elements, appState, files };
    // The first report is the drawing as it was loaded, which is what's saved: no need to send it all back.
    if (first) {
      this.savedVersions = versionsOf(elements);
      this.knownAt = this.canvas.revision;
    }
    if (first && this.stateVersion === 0) this.last = signatureOf(this.reported, 0);
    else {
      this.edits += 1;
      this.schedule();
    }
  };

  /**
   * The page's state changed: it's saved with the drawing. `sent`: what was sent to the tutor changed (a send, or
   * one taken back), which a merge then keeps over the other side's.
   */
  touch = (sent = false) => {
    if (this.gone) return;
    this.stateVersion += 1;
    this.edits += 1;
    if (sent) this.sentEdit = this.edits;
    this.schedule();
  };

  private schedule() {
    if (this.gone) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(this.flush, 800);
  }

  /** Save what changed, now (after the save going, if one is). */
  flush = () => {
    clearTimeout(this.timer);
    this.timer = undefined;
    const now = this.reported;
    if (!now || this.gone) return;
    this.upload(now.files);
    if (this.queued || signatureOf(now, this.stateVersion) === this.last) return;
    this.queued = true;
    this.track(this.enqueue(() => this.save()));
  };

  /** The page is going away (or hidden, which on a phone may be the last it hears): what isn't up goes now. */
  leave = () => {
    clearTimeout(this.timer);
    this.timer = undefined;
    const now = this.reported;
    if (!now || this.gone) return;
    this.upload(now.files);
    const signature = signatureOf(now, this.stateVersion);
    // All saved, or going up already as the page went (hidden, then gone: one leaving save is enough).
    if (signature === this.last && (!this.putting || signature === this.left)) return;
    this.writeJournal(now);
    // Uncompressed (there's no time), over the same base as a save still going: one of the two gets in, and
    // should this one be cut off as the page unloads, the journal has it.
    this.last = signature;
    this.left = signature;
    const state = { ...this.page.current };
    const edits = this.edits;
    this.putting += 1;
    const save = api.saveCanvasScene(this.canvas.id, bodyOf(now, state), { zip: false, base: this.base });
    this.track(save);
    const done = save.then(
      (revision) => this.saved(revision, state, edits, now.elements),
      (e: Error) => {
        this.last = ""; // not in: still to save
        if (e instanceof SaveConflict) this.resolve();
        else this.options.onError?.(e.message);
      },
    );
    void done.finally(() => (this.putting -= 1));
    this.tail = this.tail.then(() => done).catch(() => undefined);
  };

  /**
   * Bring in what was saved elsewhere since this board's revision, if anything: a check of a few bytes, then the
   * drawing only when it changed. Resolves once it's merged in (or there was nothing to, or no way to tell).
   */
  sync = async (): Promise<void> => {
    const before = this.base;
    if (before === undefined || !this.reported || this.gone) return;
    let revision: number;
    try {
      revision = await api.canvasRevision(this.canvas.id);
    } catch {
      return; // offline, say: the next save finds out
    }
    // Compared again once the saves going are in: one of this board's own may be what moved it.
    await this.enqueue(async () => {
      if (revision === before || revision === this.base || this.gone) return;
      try {
        if (await this.pull(true)) this.retry();
      } catch {
        // not brought in: a save finds out
      }
    });
  };

  /** Once the drawing is in: bring in what was saved elsewhere meanwhile, then any work the journal kept. */
  start = () => {
    void this.sync();
    void this.reading.then(() => {
      if (this.unreplayed) return this.enqueue(() => this.replay());
    });
  };

  /** Listening to Excalidraw's reports, or not (from the moment the board starts to unmount). */
  listen(on: boolean) {
    this.listening = on;
  }

  /** Mounted, or gone: once gone nothing new is scheduled, though a save going finishes (merging if need be). */
  mounted(on: boolean) {
    this.gone = !on;
    if (!on) clearTimeout(this.timer);
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    const run = this.tail.then(job).catch(() => undefined);
    this.tail = run;
    return run;
  }

  private track(save: Promise<unknown>) {
    if (this.canvas.conversation_id !== null) trackSave(this.canvas.conversation_id, save);
  }

  private upload(files: BinaryFiles) {
    for (const [id, file] of Object.entries(files)) {
      if (this.savedFiles.has(id)) continue;
      this.savedFiles.add(id);
      const upload = dataUrlToBlob(file.dataURL).then((blob) => api.saveCanvasFile(this.canvas.id, id, blob));
      this.track(upload);
      upload.then(
        () => this.serverFiles.set(id, file.mimeType),
        (e: Error) => {
          this.savedFiles.delete(id);
          this.options.onError?.(e.message);
        },
      );
    }
  }

  /** A save's turn: the scene as it is now, over this board's revision; refused, it merges and tries again. */
  private async save(): Promise<void> {
    this.queued = false;
    for (let tries = 0; ; tries++) {
      const now = this.reported;
      if (!now) return;
      const signature = signatureOf(now, this.stateVersion);
      if (signature === this.last) return;
      this.last = signature;
      const state = { ...this.page.current };
      const edits = this.edits;
      this.putting += 1;
      try {
        const revision = await api.saveCanvasScene(this.canvas.id, bodyOf(now, state), { base: this.base });
        this.saved(revision, state, edits, now.elements);
        return;
      } catch (e) {
        try {
          // Saved elsewhere since: merged with that, and saved again unless it had everything of this board's.
          if (e instanceof SaveConflict && tries < 3) {
            if (!(await this.pull(false))) return;
            this.last = "";
            continue;
          }
          throw e;
        } catch (problem) {
          this.last = ""; // try again next time
          this.options.onError?.((problem as Error).message);
          return;
        }
      } finally {
        this.putting -= 1;
      }
    }
  }

  private saved(revision: number | undefined, state: P, edits: number, elements: readonly Mergeable[]) {
    if (revision !== undefined) this.base = revision;
    this.savedVersions = versionsOf(elements); // deleted ones too: the server has them deleted, or not at all
    this.knownAt = revision;
    this.basePage = state;
    if (edits >= this.sentEdit) this.sentEdit = -1;
    if (this.journaled >= 0 && edits >= this.journaled) {
      this.journal.clear(this.canvas.id);
      this.journaled = -1;
    }
    this.options.onError?.(null);
  }

  /** A leaving save was refused: merged with what's saved now, and saved again if it had more (if the page stays). */
  private resolve() {
    void this.enqueue(async () => {
      try {
        if (await this.pull(false)) this.retry();
      } catch {
        // offline: the journal has it, and the next change tries again
      }
    });
  }

  /** Save again what a merge found the server lacks. */
  private retry() {
    this.last = "";
    if (!this.gone) return this.flush();
    this.queued = true;
    this.track(this.enqueue(() => this.save()));
  }

  /**
   * The drawing as saved now, merged into this board's: on the board (out of the undo history), or into what it
   * last reported once it's unmounted. Its revision becomes the board's base. True when the board has anything the
   * server lacks, to save; otherwise what's merged counts as saved. `pending`: changes not saved yet count too.
   */
  private async pull(pending: boolean): Promise<boolean> {
    const server = await api.canvasById(this.canvas.id);
    const now = this.reported;
    if (!now) return false;
    const unsaved = pending && signatureOf(now, this.stateVersion) !== this.last;
    const board = this.gone ? null : this.options.board();
    const remote = restoreElements((server.scene.elements ?? []) as ExcalidrawElement[], null);
    const local = board?.elements() ?? now.elements;
    // What the server had of each element as far as this board knew till now: one it no longer has, unchanged here
    // since, was erased elsewhere. Not when a page from before revisions saved over whatever was there after the
    // revision this board knew (blind_at), even if pages that never saw what it lacked saved since: what it lacks
    // may be what it never saw.
    const known = (server.blind_at ?? -1) > (this.knownAt ?? -1) ? undefined : this.savedVersions;
    const elements = mergeElements(local, remote, board ? editingOf(board.appState()) : NONE, known);
    const serverPage = this.options.read(server);
    const page = mergePage(this.page.current, serverPage, this.basePage, this.sentEdit >= 0, elements.areas);
    this.page.current = page.page;
    this.base = server.revision;
    this.basePage = serverPage;
    for (const f of server.files) {
      this.savedFiles.add(f.id);
      this.serverFiles.set(f.id, f.mime_type);
    }
    if (board) {
      if (elements.theirs) board.replace(elements.elements);
      this.reported = { elements: board.elements(), appState: board.appState(), files: board.files() };
      void this.loadMissing();
    } else {
      this.reported = { ...now, elements: elements.elements };
    }
    // What the server has now; strokes erased here that it doesn't have are as good as saved.
    this.savedVersions = versionsOf(remote);
    this.knownAt = server.revision;
    for (const e of elements.elements) {
      if (e.isDeleted && !this.savedVersions.has(e.id)) this.savedVersions.set(e.id, e.version);
    }
    this.options.onPulled?.(server);
    const ours = unsaved || elements.ours || page.ours;
    if (!ours) this.last = signatureOf(this.reported, this.stateVersion);
    return ours;
  }

  /** The journal's work merged in: saved if it had anything the board lacks, else let go of. */
  private async replay(): Promise<void> {
    const entry = this.unreplayed;
    const board = this.gone ? null : this.options.board();
    if (!entry || !board) return;
    this.unreplayed = undefined;
    const kept = entry.elements as OrderedExcalidrawElement[];
    const live = board.elements();
    const elements = mergeElements(kept, live);
    // What you're drawing or typing right now stays as it is on the board, whatever the journal had of it.
    const editing = editingOf(board.appState());
    if (editing.size) {
      const now = new Map(live.map((e) => [e.id, e]));
      elements.elements = elements.elements.map((e) => (editing.has(e.id) && now.get(e.id)) || e);
    }
    const keptPage = { ...this.page.current, ...entry.state } as P;
    const keptBase = { ...this.basePage, ...entry.baseState } as PageLike;
    const page = mergePage(keptPage, this.page.current, keptBase, entry.sentHere ?? false, elements.areas);
    if (!elements.ours && !page.ours) {
      this.journal.clear(this.canvas.id);
      return;
    }
    // What a save from here on covers, the journal's work included.
    this.edits += 1;
    this.journaled = this.edits;
    this.page.current = page.page;
    if (elements.ours) {
      board.replace(elements.elements);
      this.reported = { elements: board.elements(), appState: board.appState(), files: board.files() };
      void this.loadMissing();
    }
    this.retry();
  }

  /** The images the board shows now but hasn't loaded: brought in from the server, where they went up. */
  private async loadMissing() {
    const board = this.options.board();
    if (!board) return;
    const have = board.files();
    const files = [...this.serverFiles].filter(([id]) => !(id in have)).map(([id, mime_type]) => ({ id, mime_type }));
    if (!files.length) return;
    const { files: loaded } = await loadImages(this.canvas.id, files, board.elements());
    if (loaded.length && !this.gone) this.options.board()?.addFiles(loaded);
  }

  private writeJournal(now: Reported) {
    let elements: readonly Mergeable[] = now.elements
      .filter((e) => this.savedVersions.get(e.id) !== e.version)
      .map((e) => (e.isDeleted ? tombstone(e) : e));
    let state = plain(this.page.current);
    let sentHere = this.sentEdit >= 0;
    // A journal not merged in yet is still the only copy of its work: it goes along.
    const old = this.unreplayed;
    if (old) {
      const merged = mergeElements(elements, old.elements as Mergeable[]);
      elements = merged.elements;
      const oldPage = { ...this.page.current, ...old.state } as P;
      const oldBase = { ...this.basePage, ...old.baseState } as PageLike;
      state = plain(mergePage(this.page.current, oldPage, oldBase, sentHere, merged.areas).page);
      sentHere ||= old.sentHere ?? false;
    }
    const entry: JournalEntry = {
      canvasId: this.canvas.id,
      conversationId: this.canvas.conversation_id,
      createdAt: this.canvas.created_at,
      base: this.base ?? null,
      baseState: plain(this.basePage),
      elements,
      appState: viewOf(now.appState),
      state,
      sentHere,
      files: Object.keys(now.files),
      at: Date.now(),
    };
    if (this.journal.write(entry)) this.journaled = this.edits;
  }
}

const versionsOf = (elements: readonly Mergeable[]) => new Map(elements.map((e) => [e.id, e.version]));

/**
 * A save's body: the elements, the view, and the page's state. Those deleted go as tombstones, so an erase reaches
 * the other devices as the later edit of its element (mergeElements), for TOMBSTONE_MS after it.
 */
function bodyOf(now: Reported, state: PageLike) {
  const since = Date.now() - TOMBSTONE_MS;
  const elements = now.elements.flatMap((e) => (!e.isDeleted ? [e] : e.updated > since ? [tombstone(e)] : []));
  return { elements, appState: viewOf(now.appState), state: plain(state) };
}

const plain = (page: PageLike): Record<string, unknown> => ({ ...page });

/**
 * A board's saving, as a hook: started with the drawing as loaded, stopped as the board unmounts (after a last
 * save of what changed). Saves as the page is hidden or left, and checks for work saved elsewhere as it's shown
 * again.
 */
export function useAutosave<P extends PageLike>(
  canvas: CanvasData,
  page: RefObject<P>,
  options: Pick<SaverOptions<P>, "read" | "onPulled"> & {
    excalidraw: RefObject<ExcalidrawImperativeAPI | null>;
    loaded: RefObject<boolean>; // Excalidraw has reported the drawing as loaded
  },
) {
  const [error, setError] = useState<string | null>(null);
  const [saver] = useState(() => {
    const { excalidraw, loaded, read, onPulled } = options;
    const board = () => (excalidraw.current && loaded.current ? liveBoard(excalidraw.current) : null);
    return new Saver<P>({ canvas, page, read, board, onError: setError, onPulled });
  });

  // Layout cleanups run parent first, so this stops listening before Excalidraw unmounts.
  useLayoutEffect(() => {
    saver.listen(true);
    return () => saver.listen(false);
  }, [saver]);

  useEffect(() => {
    saver.mounted(true);
    const leave = () => saver.leave();
    const shown = () => (document.visibilityState === "hidden" ? saver.leave() : void saver.sync());
    document.addEventListener("visibilitychange", shown);
    window.addEventListener("pagehide", leave);
    const forget = addFlush(saver.flush);
    return () => {
      document.removeEventListener("visibilitychange", shown);
      window.removeEventListener("pagehide", leave);
      forget();
      saver.flush();
      saver.mounted(false);
    };
  }, [saver]);

  return { record: saver.record, touch: saver.touch, flush: saver.flush, sync: saver.sync, start: saver.start, error };
}
