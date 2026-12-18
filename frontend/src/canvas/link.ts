import { createContext, useContext, useSyncExternalStore } from "react";

import type { Answers, CanvasAskKind, Conversation } from "../api";

/**
 * What ties a Tutor session's chat to its canvas. Lives in the main bundle (no Excalidraw here), one per session:
 * the chat's cards use it to open the canvas on a question and to send work from it; the canvas, once mounted,
 * attaches its live side (LiveCanvas) so a send from either place goes through the one drawing.
 *
 * The canvas stays mounted while you go back to the chat (hidden, not unmounted) for as long as you stay in the
 * session, so a send from the chat can take a snapshot without opening it. When it isn't mounted (after a reload,
 * or back in the session from elsewhere), `requestLive` asks the session to mount it hidden, and resolves once it
 * has attached.
 */

/** One question card: which tutor reply it's in, and its place among that reply's cards. */
export interface CardRef {
  messageId: number;
  index: number;
}

export const sameCard = (a: CardRef | null, b: CardRef | null) =>
  a === b || (a !== null && b !== null && a.messageId === b.messageId && a.index === b.index);

/** What a card goes by on the canvas, as the tutor is told: its number in the reply ("Q2"). */
export const cardLabel = (card: CardRef) => `Q${card.index + 1}`;

export interface CanvasSend {
  kind: CanvasAskKind;
  text: string;
  answers?: Answers;
  /** Where it was sent from: the tutor is told whether the canvas is open beside the chat. */
  where: "canvas" | "chat";
  /** Fail, rather than send without a picture, when the canvas is empty (an answer that is on the canvas). */
  requireSnapshot: boolean;
  /**
   * The answers on the canvas. The snapshot shows the whole drawing, as any send's does; one of these with nothing
   * drawn for it goes as what was picked or typed for it (typedInstead), or with nothing, fails the send.
   */
  cards?: CardRef[];
  /**
   * When every one of `cards` goes as typed after all, whether the whole drawing goes with them: yes from the
   * canvas, and from the chat with your new work on it kept on the card. Unsaid, it does. If not, the send stops
   * with AsTyped, for them to go as a plain answer.
   */
  whole?: boolean;
}

/** A send stopped before anything went up, for something to do first (draw your work, say, or wait for the last). */
export class Refusal extends Error {}

/**
 * A send through the canvas with nothing on it to go after all (`whole` false, and its answers all go as picked or
 * typed): nothing went up, and `answers` go as a plain answer instead, so nothing tells the tutor about the canvas.
 */
export class AsTyped extends Error {
  constructor(readonly answers: Answers) {
    super("Nothing on the canvas goes with these answers.");
  }
}

/** Whether a card's area of the canvas has your work in it; "none" when it has no area (or no canvas is up). */
export type CardWork = "drawn" | "empty" | "none";

/**
 * Answers marked as on the canvas with nothing drawn there for them (`empty`). One picked or typed as well goes as
 * that, no longer marked (`typed`): a mark since rubbed out shouldn't hold back an answer that's there. One with
 * nothing else to it is `stuck`, and stops the send rather than go as a picture of nothing.
 */
export function typedInstead(
  answers: Answers | undefined,
  empty: readonly CardRef[],
): { answers: Answers | undefined; typed: CardRef[]; stuck: CardRef[] } {
  const given = (card: CardRef) => {
    const a = answers?.message_id === card.messageId ? answers.cards.find((c) => c.index === card.index) : undefined;
    return !!a && (a.choice !== null || !!a.answer.trim());
  };
  const typed = empty.filter(given);
  const stuck = empty.filter((card) => !given(card));
  if (!answers || !typed.length) return { answers, typed, stuck };
  const off = new Set(typed.map((card) => card.index));
  const cards = answers.cards.map((c) => {
    if (!off.has(c.index)) return c;
    const { on_canvas: _, ...asTyped } = c;
    return asTyped;
  });
  return { answers: { ...answers, cards }, typed, stuck };
}

/** The mounted canvas's side of the link. */
export interface LiveCanvas {
  /** Snapshot, upload and ask the tutor; resolves to the session as the server returned it. */
  send(request: CanvasSend): Promise<Conversation>;
  /** Bring this card's area into view, making it beside the others if it's new. */
  focusCard(card: CardRef): void;
  /**
   * Catch up with what was just drawn (it marks the cards it's for as worked on the canvas, which waits for a
   * pause in drawing otherwise), then say whether `card` has work in its area.
   */
  workIn(card?: CardRef): CardWork;
}

export interface LinkState {
  live: boolean; // a canvas is mounted, shown or hidden
  visible: boolean; // and showing
  changed: boolean; // your work on it changed since it was last sent to the tutor
  busy: boolean; // something is being sent from the chat or the canvas
  pinned: CardRef | null; // the question card the canvas is open on
  wantMount: boolean; // something needs the canvas live: the session should mount it hidden
  // The open cards with work in their areas, as "message:index" keys and a space between (null: not looked yet).
  worked: string | null;
}

const INITIAL: LinkState = {
  live: false, visible: false, changed: false, busy: false, pinned: null, wantMount: false, worked: null,
};
const MOUNT_TIMEOUT_MS = 15_000;

export class CanvasLink {
  private state = INITIAL;
  private listeners = new Set<() => void>();
  private live: LiveCanvas | null = null;
  private waiting: ((live: LiveCanvas | null, problem?: Error) => void)[] = [];
  private focusing: CardRef | null = null; // asked for before the canvas was live

  /** `open` shows the canvas (the session navigates to it, keeping the chat's place). */
  constructor(
    readonly conversationId: number,
    private readonly open: () => void,
  ) {}

  getState = (): LinkState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(change: Partial<LinkState>) {
    const next = { ...this.state, ...change };
    if (Object.keys(change).every((k) => next[k as keyof LinkState] === this.state[k as keyof LinkState])) return;
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  /** The mounted canvas attaches itself; the returned function detaches it when it unmounts. */
  attach(live: LiveCanvas): () => void {
    this.live = live;
    this.set({ live: true, wantMount: false });
    for (const give of [...this.waiting]) give(live);
    if (this.focusing) live.focusCard(this.focusing);
    this.focusing = null;
    return () => {
      if (this.live !== live) return;
      this.live = null;
      this.set({ live: false, visible: false, worked: null });
      hidden.delete(this);
      shown.delete(this);
    };
  }

  setVisible(visible: boolean) {
    this.set({ visible });
    (visible ? shown : hidden).add(this);
    (visible ? hidden : shown).delete(this);
  }

  setChanged(changed: boolean) {
    this.set({ changed });
  }

  setBusy(busy: boolean) {
    this.set({ busy });
  }

  setWorked(cards: CardRef[]) {
    this.set({ worked: cards.map((c) => `${c.messageId}:${c.index}`).sort().join(" ") });
  }

  /** Whether a card has work in its area, as far as the canvas has looked (not live, or not yet: it may). */
  hasWork(card: CardRef): boolean {
    const { live, worked } = this.state;
    return !live || worked === null || worked.split(" ").includes(`${card.messageId}:${card.index}`);
  }

  pin(card: CardRef | null) {
    if (!sameCard(card, this.state.pinned)) this.set({ pinned: card });
  }

  /** Open the canvas, on a card if given (its question pinned over the canvas, its area in view). */
  openCanvas(card?: CardRef) {
    if (card) {
      this.pin(card);
      this.focusCard(card);
    }
    this.open();
  }

  /** The live canvas, mounting it hidden if it isn't (the session watches `wantMount`). */
  requestLive(): Promise<LiveCanvas> {
    if (this.live) return Promise.resolve(this.live);
    this.set({ wantMount: true });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => give(null), MOUNT_TIMEOUT_MS);
      const give = (live: LiveCanvas | null, problem?: Error) => {
        clearTimeout(timer);
        this.waiting = this.waiting.filter((w) => w !== give);
        if (!this.waiting.length && !this.live) this.set({ wantMount: false });
        if (live) resolve(live);
        else reject(problem ?? new Error("The canvas didn't load in time. Try again."));
      };
      this.waiting.push(give);
    });
  }

  /** The canvas couldn't be opened (its drawing didn't load, say): whatever is waiting for it hears why, now. */
  fail(problem: Error) {
    for (const give of [...this.waiting]) give(null, problem);
  }

  /** Send through the canvas, from either place. One at a time: a second send while one is going is refused. */
  async send(request: CanvasSend): Promise<Conversation> {
    if (this.state.busy) throw new Refusal("Already sending.");
    this.setBusy(true);
    try {
      const live = await this.requestLive();
      const conversation = await live.send(request);
      return conversation;
    } finally {
      this.setBusy(false);
    }
  }

  /** Bring a card's area into view on the canvas: now if it's live, or else as soon as it is. */
  focusCard(card: CardRef) {
    if (this.live) this.live.focusCard(card);
    else this.focusing = card;
  }

  /** What the live canvas has for a card (LiveCanvas.workIn); with none mounted, nothing has been drawn since. */
  workIn(card?: CardRef): CardWork {
    return this.live?.workIn(card) ?? "none";
  }
}

export const CanvasLinkContext = createContext<CanvasLink | null>(null);

/** The session's link, or null where there's no canvas to work on (the board's Ask widget). */
export function useCanvasLink(): CanvasLink | null {
  return useContext(CanvasLinkContext);
}

const NO_LINK = () => () => {};
const NO_STATE = () => INITIAL;

/** The link's state, re-rendering when it changes. */
export function useCanvasLinkState(link: CanvasLink | null): LinkState {
  const state = link?.getState ?? NO_STATE;
  return useSyncExternalStore(link?.subscribe ?? NO_LINK, state, state);
}

/** The bits of an Excalidraw element that say whether the student's work changed. */
interface Stroke {
  id: string;
  version: number;
  isDeleted?: boolean;
  customData?: Record<string, unknown>;
}

/** Whether an element is the student's own: not deleted, not the tutor's, not the frame of a card's area. */
export const isStudentWork = (e: Stroke): boolean =>
  !e.isDeleted && e.customData?.tutor === undefined && e.customData?.area === undefined;

/**
 * A fingerprint of the student's own work: every element that isn't deleted and isn't the tutor's (annotate.ts
 * marks those with customData.tutor) or a card's area (customData.area), by id and version. The tutor drawing on
 * the canvas doesn't change it, and nor does making room for a card.
 * Each element's FNV-1a, summed and xor-ed, so it's the same for the live scene and the saved one whatever their
 * order, and cheap enough to take on every change while you draw (no sorting).
 */
export function studentHash(elements: readonly unknown[]): string {
  return studentHashes(elements)[0];
}

/** studentHash, and the same of only the elements `counts` keeps, in one pass: what's taken as you draw. */
export function studentHashes<E>(elements: readonly E[], counts?: (e: E) => boolean): [string, string] {
  let [count, sum, mixed] = [0, 0, 0];
  let [kept, keptSum, keptMixed] = [0, 0, 0];
  for (const e of elements) {
    const s = e as Stroke;
    if (!isStudentWork(s)) continue;
    let hash = 0x811c9dc5;
    const key = `${s.id}:${s.version}`;
    for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193);
    count += 1;
    sum = (sum + hash) | 0;
    mixed ^= Math.imul(hash, 0x9e3779b1);
    if (!counts?.(e)) continue;
    kept += 1;
    keptSum = (keptSum + hash) | 0;
    keptMixed ^= Math.imul(hash, 0x9e3779b1);
  }
  const print = (n: number, s: number, m: number) => `${n}:${(s >>> 0).toString(36)}:${(m >>> 0).toString(36)}`;
  return [print(count, sum, mixed), print(kept, keptSum, keptMixed)];
}

/** The fingerprint of an empty canvas: what work is measured against before it's first sent. */
export const NOTHING_SENT = studentHash([]);

// A hidden canvas keeps Excalidraw's listeners on the page: on Safari its pinch-zoom handlers would block zooming
// the chat (and zoom the hidden drawing), and its command palette answers Ctrl/Cmd+/ anywhere. Registered at load,
// before any Excalidraw, so these run first; they act only while a canvas is hidden and none is showing.
const hidden = new Set<CanvasLink>();
const shown = new Set<CanvasLink>();
const onlyHidden = () => hidden.size > 0 && shown.size === 0;

if (typeof window !== "undefined") {
  for (const type of ["gesturestart", "gesturechange", "gestureend"]) {
    window.addEventListener(type, (e) => onlyHidden() && e.stopPropagation(), { capture: true });
  }
  window.addEventListener(
    "keydown",
    (e) => {
      const palette = (e.ctrlKey || e.metaKey) && (e.key === "/" || (e.shiftKey && e.key.toLowerCase() === "p"));
      if (palette && onlyHidden()) e.stopImmediatePropagation();
    },
    { capture: true },
  );
}
