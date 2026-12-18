import "./assets";
import "@excalidraw/excalidraw/index.css";

import { CaptureUpdateAction, Excalidraw, getSceneVersion, getVisibleSceneBounds, MainMenu, WelcomeScreen } from "@excalidraw/excalidraw";
import type { ExcalidrawElement, OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type {
  AppState,
  BinaryFiles,
  ExcalidrawImperativeAPI,
  ExcalidrawInitialDataState,
} from "@excalidraw/excalidraw/types";
import { useQueryClient } from "@tanstack/react-query";
import {
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type SyntheticEvent,
} from "react";

import {
  api,
  type Answers,
  type CanvasAskKind,
  type CanvasData,
  type CanvasSnapshot,
  type Conversation,
  type Message,
} from "../api";
import { askedAgain, checks, openCards, replyDraft, setOnCanvas, shownCard } from "../agent/Cards";
import { Composer, MessageList } from "../agent/Chat";
import { useAgent, useConversation } from "../agent/hooks";
import { tutorProblem } from "../agent/Models";
import { type DiagramAsker } from "../agent/Viz";
import { courseStyle } from "../courses";
import { useAllCourses } from "../hooks";
import { CloseIcon } from "../ui/icons";
import {
  type Action,
  type Area,
  areaAround,
  areaMarkers,
  draw,
  type Frame,
  HEADROOM,
  IDENTITY,
  inArea,
  inAreaOf,
  NOTE,
  parseReply,
  placeArea,
  snapshot,
  trivial,
  withoutMarks,
  withoutOldMarks,
} from "./annotate";
import { CardPin } from "./CardPin";
import { ChatResizer, useChatSize } from "./ChatResizer";
import { useCanvasAsk } from "./hooks";
import {
  AsTyped,
  CanvasLink,
  type CanvasSend,
  cardLabel,
  type CardRef,
  type CardWork,
  isStudentWork,
  NOTHING_SENT,
  Refusal,
  sameCard,
  studentHash,
  studentHashes,
  typedInstead,
  useCanvasLink,
} from "./link";
import { canvasQuery, lastSent, whenIdle } from "./load";
import { loadImages, useAutosave } from "./save";

/** The page's bookkeeping, saved with the drawing. */
interface PageState {
  applied: number[]; // replies already drawn, so a reload doesn't draw them twice
  frames: Record<string, Frame>; // where each snapshot sat on the canvas, by its upload id
  areas: Record<string, Area>; // each question card's own area, by areaKey: made the first time it's worked here
  sent: string; // your work as last sent to the tutor (studentHash), so the chat can tell when there's more
}

function readState(canvas: CanvasData): PageState {
  const raw = canvas.state;
  const applied = Array.isArray(raw.applied) ? raw.applied.filter((x): x is number => typeof x === "number") : [];
  const frames = raw.frames && typeof raw.frames === "object" ? (raw.frames as Record<string, Frame>) : {};
  const areas = raw.areas && typeof raw.areas === "object" ? (raw.areas as Record<string, Area>) : {};
  return { applied, frames, areas, sent: lastSent(canvas) };
}

/** What a card's area goes by in the page's state, and in the tag on its frame (annotate.ts areaMarkers). */
const areaKey = (card: CardRef) => `${card.messageId}:${card.index}`;

/** Your work for a card: yours, and more than a tap or a slip of the pen, which never makes anything an answer. */
const isWork = (e: ExcalidrawElement) => isStudentWork(e) && !trivial(e);

/** How a Tutor session shows its canvas: full screen, with the session's chat beside it and a way back. */
export interface SessionOptions {
  title: string;
  quickReplies: { label: string; text: string }[];
  placeholder: string;
  onClose: () => void;
}

// Excalidraw's dark mode inverts the drawing (invert(93%) hue-rotate(180deg)), so these are the colors that come
// out as the site's page (--bg) and text (--text). Snapshots for the tutor are exported light: white, dark ink.
const PAGE = "#f5f4ff";
const PEN = "#0f0d26";

/** The drawing as saved, ready for Excalidraw at once. Its images come after it's up (loadImages). */
function initialData(canvas: CanvasData): ExcalidrawInitialDataState {
  const saved = canvas.scene.appState ?? {};
  const view = Object.fromEntries(Object.entries(saved).filter(([k]) => ["scrollX", "scrollY", "zoom"].includes(k)));
  return {
    elements: (canvas.scene.elements ?? []) as ExcalidrawElement[],
    appState: { ...view, viewBackgroundColor: PAGE, currentItemStrokeColor: PEN, currentItemStrokeWidth: 1 },
    scrollToContent: !("scrollX" in saved),
  };
}

const NO_MESSAGES: Message[] = [];

const CLOSED = "The canvas closed before your work was sent. Try again.";

// Excalidraw renders again whenever one of its props changes (these options are compared key by key), so the
// board hands it the same ones each time: hiding or showing the canvas, or a refresh of the session, doesn't
// render the drawing's whole interface again.
const UI_OPTIONS = {
  canvasActions: { loadScene: false, saveToActiveFile: false, export: false, toggleTheme: false },
  tools: { image: true },
} as const;
const MENUS = (
  <>
    <MainMenu>
      <MainMenu.DefaultItems.SaveAsImage />
      <MainMenu.DefaultItems.ClearCanvas />
      <MainMenu.Separator />
      <MainMenu.DefaultItems.Help />
    </MainMenu>
    <WelcomeScreen>
      <WelcomeScreen.Hints.ToolbarHint />
      <WelcomeScreen.Center>
        <WelcomeScreen.Center.Heading>Work the problem here. Press Help when you want a nudge.</WelcomeScreen.Center.Heading>
      </WelcomeScreen.Center>
    </WelcomeScreen>
  </>
);

/**
 * A Tutor session's canvas, with the session's chat beside it. It draws the saved scene straight away and adds
 * its images as they come. `hidden`, it stays mounted behind the session's chat (SessionCanvas): it still draws
 * the tutor's replies, and the chat can send from it through the session's canvas link.
 */
export function CanvasBoard({ canvas, session, hidden }: {
  canvas: CanvasData;
  session: SessionOptions;
  hidden: boolean;
}) {
  const excalidraw = useRef<ExcalidrawImperativeAPI | null>(null);
  const [first] = useState(() => readState(canvas));
  const page = useRef(first);
  const [ready, setReady] = useState(false); // the scene is loaded
  const readyNow = useRef(false);
  const client = useQueryClient();
  const saver = useAutosave(canvas, page, {
    excalidraw,
    loaded: readyNow,
    read: readState,
    // Brought in as saved elsewhere: the next open of this canvas starts from it, and the work that came with it
    // isn't taken for work already sent.
    onPulled: (fresh) => {
      if (fresh.conversation_id !== null) client.setQueryData(canvasQuery(fresh.conversation_id).queryKey, fresh);
      work.current.rebase &&= page.current.sent === studentHash(excalidraw.current?.getSceneElements() ?? []);
    },
  });
  const { touch, flush, sync, start } = saver;
  const [initial] = useState(() => initialData(canvas));
  // Fetched while Excalidraw starts up.
  const [images] = useState(() => loadImages(canvas.id, canvas.files, canvas.scene.elements ?? []));
  const [settled] = useState(deferred); // the drawing is in, with its images: a snapshot shows it all
  // The pen you're writing with, kept through Reset the canvas.
  const pen = useRef<Pick<AppState, "currentItemStrokeColor" | "currentItemStrokeWidth">>({
    currentItemStrokeColor: PEN,
    currentItemStrokeWidth: 1,
  });
  const close = useRef(session.onClose);
  close.current = session.onClose;
  const closeNow = useCallback(() => close.current(), []);
  const conv = useConversation(canvas.conversation_id);
  const ask = useCanvasAsk(canvas.id);
  const agent = useAgent();
  const courses = useAllCourses();
  // The session's link to its chat; a canvas shown on its own gets one of its own.
  const provided = useCanvasLink();
  const [own] = useState(() => new CanvasLink(canvas.conversation_id ?? 0, () => {}));
  const link = provided ?? own;
  // Only whether a send is going: the rest of the link's state changes as you draw, and needn't render the board.
  const busyNow = () => link.getState().busy;
  const sending = useSyncExternalStore(link.subscribe, busyNow, busyNow);
  // The chat starts open beside the canvas, unless the screen is too narrow for both.
  const [chatOpen, setChatOpen] = useState(() => matchMedia("(min-width: 761px)").matches);
  const [unread, setUnread] = useState(0);
  const chatSize = useChatSize();
  const chatOpenNow = useRef(chatOpen);
  chatOpenNow.current = chatOpen;
  const hiddenNow = useRef(hidden);
  hiddenNow.current = hidden;

  const messages = conv.data?.messages ?? NO_MESSAGES;
  const answering = messages.at(-1)?.status === "running";
  // Until the session is fetched its entry in the sessions list stands in, which can't say if an answer is running.
  const busy = sending || answering || conv.isPlaceholderData;
  const modelProblem = tutorProblem(agent.data, conv.data?.model, true);
  const course = courses.data?.find((c) => c.id === canvas.course_id) ?? null;

  // Whether your work changed since it was last sent, for the chat (it offers to send it along). Excalidraw
  // renumbers some elements as it loads them, and again as their fonts come in, so while you haven't touched the
  // canvas, work that was sent as saved still counts as sent.
  // A tap (to fold the card on a phone, say) isn't more work to send: what counts is your work less those (`real`),
  // measured against what it was as last sent from here, while that's the last send (`sent`).
  const work = useRef<{ version: number; touched: boolean; rebase: boolean; real?: { hash: string; sent: string } }>({
    version: -1,
    touched: false,
    rebase: first.sent === studentHash(canvas.scene.elements ?? []),
  });
  const noteWork = useCallback(
    (elements: readonly ExcalidrawElement[]) => {
      const [now, real] = studentHashes(elements, (e) => !trivial(e));
      if (work.current.rebase && !work.current.touched) {
        page.current.sent = now;
        work.current.real = { hash: real, sent: now };
      }
      const kept = work.current.real;
      const sent = page.current.sent;
      // Not known here (sent from elsewhere, or before a reload): changed, unless all that's new is taps.
      link.setChanged(kept?.sent === sent ? real !== kept.hash : now !== sent && real !== sent);
    },
    [link],
  );
  // Not a press on the pinned card, which works its own draft, not the drawing.
  const touched = (e: SyntheticEvent) => {
    if (!(e.target as Element).closest?.(".card-pin")) work.current.touched = true;
  };

  // The cards waiting on you, from the session as it is now. What you draw for one marks it as worked on the
  // canvas, so its card in the chat says so too: drawing in its area, or, while it's the card shown over the canvas
  // (CardPin), drawing where no card's area is. What was there before you touched the canvas doesn't count.
  const open = useMemo(() => openCards(messages), [messages]);
  const openNow = useRef(open);
  openNow.current = open;
  const messagesNow = useRef(messages);
  messagesNow.current = messages;

  /**
   * Where a card's work is: its own area, or for a card asked again (askedAgain), the area of the one it repeats,
   * which it takes over once it's worked on. `key`: the area's key in the page's state.
   */
  const areaOf = useCallback((card: CardRef): { key: string; area: Area } | null => {
    for (let c: CardRef | null = card, n = 0; c && n < 5; n++) {
      const key = areaKey(c);
      const area = page.current.areas[key];
      if (area) return { key, area };
      const again = askedAgain(messagesNow.current, c.messageId);
      const repeats: number | undefined = again?.cards[c.index]?.index;
      c = again && repeats !== undefined ? { messageId: again.from, index: repeats } : null;
    }
    return null;
  }, []);

  /**
   * Give a card its area, marked out on the canvas by a frame that draws nothing (annotate.ts areaMarkers), out of
   * the undo history: undoing your last stroke shouldn't take the page away. The marks of `from` go: where its area
   * was, or the area of the card it repeats, which is this one's now (so it can't come back for this card once this
   * area goes). Returns the new marks.
   */
  const putArea = useCallback(
    (ex: ExcalidrawImperativeAPI, card: CardRef, area: Area, from?: string): readonly ExcalidrawElement[] => {
      const key = areaKey(card);
      const areas = { ...page.current.areas };
      if (from !== undefined && from !== key) delete areas[from];
      page.current.areas = keepLast({ ...areas, [key]: area }, 60);
      const marks = areaMarkers(key, area);
      const elements = withoutMarks(ex.getSceneElementsIncludingDeleted(), [key, from]);
      ex.updateScene({ elements: [...elements, ...marks], captureUpdate: CaptureUpdateAction.NEVER });
      touch();
      return marks;
    },
    [touch],
  );

  /** The card shown over the canvas now (CardPin), if any. */
  const showing = useCallback((): CardRef | null => {
    const waiting = openNow.current;
    if (!waiting) return null;
    const { id } = waiting.message;
    const card = shownCard(checks(waiting.parts), id, link.getState().pinned, replyDraft(id));
    return card ? { messageId: id, index: card.index } : null;
  }, [link]);

  const areaWork = useRef(new Map<string, string>()); // each card's work in its area when last looked at (studentHash)
  const known = useRef<Set<string> | null>(null); // your strokes when last looked at: any others are new
  const shownAt = useRef(Infinity); // when the canvas was last shown: work since is the shown card's
  const drawingFor = useRef<CardRef | null | undefined>(undefined); // the card shown as the latest change began
  // The card shown as each stroke of yours was drawn here, by element id: one in no card's area is that card's.
  const strokeFor = useRef(new Map<string, CardRef>());
  // Areas made around work for a card (claimed) whose work was all undone or rubbed out here since: they go once
  // you move on from the card.
  const emptied = useRef(new Set<string>());
  const areaTimer = useRef<number | undefined>(undefined);

  /** strokeFor, as the keys of those cards' areas now (inAreaOf's `drawnFor`). */
  const owners = (): Map<string, string> => {
    const keys = new Map<string, string | undefined>();
    const out = new Map<string, string>();
    for (const [id, card] of strokeFor.current) {
      const k = areaKey(card);
      if (!keys.has(k)) keys.set(k, areaOf(card)?.key);
      const key = keys.get(k);
      if (key !== undefined) out.set(id, key);
    }
    return out;
  };
  /** What a card's area shows (inAreaOf), a stroke in no area going with the card it was drawn for. */
  const showsOf = (
    elements: readonly ExcalidrawElement[],
    found: { key: string; area: Area },
    owned: ReadonlyMap<string, string> = owners(),
  ) => inAreaOf(elements, found.key, found.area, page.current.areas, owned);

  const lookAgain = useRef(() => {});
  const checkAreas = useCallback(() => lookAgain.current(), []);
  lookAgain.current = () => {
    window.clearTimeout(areaTimer.current);
    const ex = excalidraw.current;
    if (!ex || !readyNow.current) return;
    const { newElement, editingTextElement, multiElement } = ex.getAppState();
    if (newElement || editingTextElement || multiElement) {
      areaTimer.current = window.setTimeout(checkAreas, 300); // mid-stroke: a frame made now would get in its way
      return;
    }
    const elements = ex.getSceneElements();
    const first = known.current === null;
    const seen = (known.current ??= new Set());
    const fresh = elements.filter((e) => isStudentWork(e) && !seen.has(e.id));
    for (const e of fresh) seen.add(e.id);
    const shown = drawingFor.current === undefined ? showing() : drawingFor.current;
    drawingFor.current = undefined;
    if (!first && shown) {
      for (const e of fresh) if (e.updated >= shownAt.current) strokeFor.current.set(e.id, shown);
    }
    const waiting = openNow.current;
    if (!waiting) return;
    const owned = owners();
    const current = hiddenNow.current ? null : showing(); // the card shown now, if the canvas is
    const counted = new Set<string>(); // your strokes in some card's area
    const worked: CardRef[] = []; // the cards with work in their areas, for the chat's cards (link.hasWork)
    for (const { index } of checks(waiting.parts)) {
      const card = { messageId: waiting.message.id, index };
      const found = areaOf(card);
      if (!found) continue;
      const mine = showsOf(elements, found, owned).filter(isWork);
      if (mine.length) worked.push(card);
      for (const e of mine) counted.add(e.id);
      const now = studentHash(mine);
      const before = areaWork.current.get(areaKey(card));
      areaWork.current.set(areaKey(card), now);
      if (mine.length) emptied.current.delete(found.key);
      else if (before !== undefined && before !== now) {
        // Undone or rubbed out, all of it: the card isn't answered on the canvas any more. An area made around
        // that work stays while the card is shown, so the next try goes where the first was.
        setOnCanvas(card, false);
        if (found.area.claimed) emptied.current.add(found.key);
      }
      if (!mine.length) {
        if (emptied.current.has(found.key) && !sameCard(card, current)) dropArea(ex, found.key);
        continue;
      }
      if (before === undefined || before === now) continue;
      // Work only beside an area, not in it, is no sign that card was worked on, unless it's the one you're on.
      if (!work.current.touched) continue;
      if (!sameCard(card, shown ?? null) && !mine.some((e) => inArea(e, found.area))) continue;
      // A card asked again, worked where the one it repeats was: that area is this card's now.
      if (found.key !== areaKey(card)) putArea(ex, card, found.area, found.key);
      setOnCanvas(card, true);
    }
    link.setWorked(worked);
    // Drawn since the canvas was shown, in no card's area, while a card was shown over it: that card's work (a tap
    // isn't). Its area is made around it, where you drew it (the view stays put), unless it has work in one already.
    const loose = fresh.filter((e) => !counted.has(e.id) && e.updated >= shownAt.current && !trivial(e));
    if (first || !work.current.touched || !loose.length || shown?.messageId !== waiting.message.id) return;
    const found = areaOf(shown);
    if (found && areaWork.current.get(areaKey(shown)) !== NOTHING_SENT) return;
    const area = { ...areaAround(loose), claimed: true };
    putArea(ex, shown, area, found?.key);
    const mine = showsOf(ex.getSceneElements(), { key: areaKey(shown), area }).filter(isWork);
    areaWork.current.set(areaKey(shown), studentHash(mine));
    setOnCanvas(shown, true);
    link.setWorked([...worked, shown]);
    link.pin(shown); // it stays the card shown, now that it's no longer the first not started
  };
  /** Take an area off the canvas: it was made around work that's gone. */
  const dropArea = (ex: ExcalidrawImperativeAPI, key: string) => {
    emptied.current.delete(key);
    const areas = { ...page.current.areas };
    delete areas[key];
    page.current.areas = areas;
    const all = ex.getSceneElementsIncludingDeleted();
    const elements = withoutMarks(all, [key]);
    if (elements.some((e, i) => e !== all[i])) ex.updateScene({ elements, captureUpdate: CaptureUpdateAction.NEVER });
    touch();
  };
  /**
   * As a send goes: the open cards' areas made around work that's all gone go, and their cards aren't answered on
   * the canvas.
   */
  const dropEmpty = (ex: ExcalidrawImperativeAPI) => {
    const waiting = openNow.current;
    if (!waiting) return;
    const owned = owners();
    for (const { index } of checks(waiting.parts)) {
      const card = { messageId: waiting.message.id, index };
      const found = areaOf(card);
      if (!found?.area.claimed || showsOf(ex.getSceneElements(), found, owned).some(isWork)) continue;
      dropArea(ex, found.key);
      setOnCanvas(card, false);
    }
  };
  const lookAtAreas = useCallback(() => {
    if (drawingFor.current === undefined) drawingFor.current = showing();
    window.clearTimeout(areaTimer.current);
    areaTimer.current = window.setTimeout(checkAreas, 300); // once you pause: not on every point of a stroke
  }, [checkAreas, showing]);
  useEffect(() => () => window.clearTimeout(areaTimer.current), []);
  // A new reply's cards: what's in their areas now is what your work for them is measured from.
  useEffect(() => {
    if (ready) checkAreas();
  }, [open, ready, checkAreas]);
  // Shown, what you draw from now on can be the shown card's; hidden, what you'd just drawn is looked at now, so
  // the chat's cards are up to date as you get back to them.
  useEffect(() => {
    if (!hidden) shownAt.current = Date.now();
    else checkAreas();
  }, [hidden, checkAreas]);

  /** Whether a card has work of yours in its area, once what you just drew is looked at (LiveCanvas.workIn). */
  const workIn = (card?: CardRef): CardWork => {
    checkAreas();
    const ex = excalidraw.current;
    const found = card && areaOf(card);
    if (!ex || !found) return "none";
    return showsOf(ex.getSceneElements(), found).some(isWork) ? "drawn" : "empty";
  };
  const workNow = useRef(workIn);
  workNow.current = workIn;

  // A card's area brought into view, and made beside the rest the first time: asked for through the link (the
  // canvas opened on a card, or a tab of the pinned card picked), and done once the drawing is in and on screen.
  const stage = useRef<HTMLDivElement>(null);
  const focusing = useRef<CardRef | null>(null);
  const [focusAsked, setFocusAsked] = useState(0);
  useEffect(() => {
    const ex = excalidraw.current;
    const card = focusing.current;
    if (!card || !ex || !ready || hidden) return;
    focusing.current = null;
    checkAreas(); // what you drew for the card shown till now counts for it, first
    const key = areaKey(card);
    const found = areaOf(card);
    let marks: readonly ExcalidrawElement[] = found
      ? ex.getSceneElements().filter((e) => e.customData?.area === found.key)
      : [];
    if (!found || !marks.length || found.key !== key) {
      // New, or its frame went with Reset the canvas: where it was, or else beside everything. A card asked again
      // takes over the area of the one it repeats, with your work there.
      const area = found?.area ?? placeArea(ex.getSceneElements(), getVisibleSceneBounds(ex.getAppState()));
      marks = putArea(ex, card, area, found?.key);
      const mine = showsOf(ex.getSceneElements(), { key, area }).filter(isWork);
      areaWork.current.set(key, studentHash(mine));
    }
    // Its top, and a little above, as wide as the room there is (up to full size): you write down from there.
    const frame = marks.find((e) => e.type === "rectangle");
    if (!frame) return;
    const room = clearOf(stage.current);
    const { width, height } = ex.getAppState();
    const free = Math.max(1, width - room.left - room.right) / Math.max(1, height - room.top - room.bottom);
    const top = { ...frame, y: frame.y - HEADROOM, height: Math.min(frame.height + HEADROOM, frame.width / free) };
    ex.scrollToContent([top], {
      fitToViewport: true,
      viewportZoomFactor: 0.95,
      minZoom: 0.4,
      maxZoom: 1,
      animate: true,
      canvasOffsets: room,
    });
  }, [focusAsked, ready, hidden, checkAreas, areaOf, putArea]);

  // Draw each reply's additions once, as it arrives (or on the next visit, if it came in while you were away), also
  // while the canvas is hidden: they're there when you open it. A reply with nothing to draw isn't worth a save of
  // the whole drawing while hidden (a canvas mounted ahead of time, under a chat going on): it's noted with the
  // next save, and seeing it again on a later visit draws nothing. A reply that draws waits until what was saved
  // elsewhere since is in (sync): another tab or a phone may have drawn it already, and a board left out of date
  // would draw it over a drawing that's gone.
  useEffect(() => {
    if (!ready || !excalidraw.current || !conv.data) return;
    const all = conv.data.messages;
    const waiting = () =>
      all.flatMap((m, i) => {
        if (m.role !== "assistant" || m.status === "running" || page.current.applied.includes(m.id)) return [];
        return [{ m, i, actions: m.status === "ready" ? parseReply(m.text).actions : ([] as Action[]) }];
      });
    const replies = waiting();
    if (!replies.length) return;
    let live = true;
    const apply = () => {
      const ex = excalidraw.current;
      if (!live || !ex) return;
      for (const { m, i, actions } of waiting()) {
        page.current.applied.push(m.id);
        if (actions.length || !hiddenNow.current) touch();
        const asked = all.slice(0, i).findLast((u) => u.role === "user");
        const frame = (asked?.canvas?.snapshot && page.current.frames[asked.canvas.snapshot]) || IDENTITY;
        try {
          addToCanvas(ex, actions, frame, m.id, !hiddenNow.current);
        } catch (e) {
          ex.setToast({ message: `Couldn't draw the tutor's reply: ${(e as Error).message}`, closable: true });
        }
        // Notes speak for themselves; a reply that's only words (or an error) opens the chat. Not while hidden:
        // you're reading the session's own chat then.
        if (!chatOpenNow.current && !hiddenNow.current) {
          if (actions.length) setUnread((n) => n + 1);
          else setChatOpen(true);
        }
      }
    };
    if (replies.some((r) => r.actions.length)) void sync().then(apply);
    else apply();
    return () => {
      live = false;
    };
  }, [conv.data, ready, touch, sync]);

  // Its images, once it's up. They load in parallel with Excalidraw, and a snapshot waits for them.
  useEffect(() => {
    if (!ready) return;
    let live = true;
    void images
      .then(({ files, missing }) => {
        const ex = excalidraw.current;
        if (!live || !ex) return;
        if (files.length) ex.addFiles(files);
        const message = `${missing} image${missing === 1 ? "" : "s"} couldn't be loaded.`;
        if (missing) ex.setToast({ message, closable: true });
      })
      .finally(settled.resolve);
    return () => {
      live = false;
    };
  }, [ready, images, settled]);

  // Cards' areas were once marked out with a dashed frame and a label: in a drawing from then, they go as it comes
  // in, saved like any edit, so it happens once.
  useEffect(() => {
    const ex = excalidraw.current;
    if (!ready || !ex) return;
    const all = ex.getSceneElementsIncludingDeleted();
    const elements = withoutOldMarks(all);
    if (elements.some((e, i) => e !== all[i])) ex.updateScene({ elements, captureUpdate: CaptureUpdateAction.NEVER });
  }, [ready]);

  // Once the drawing is in: what was saved elsewhere since it was fetched comes in, and so does work this browser
  // kept from a visit that couldn't save it as it went (save.ts, the journal). When the page is idle, so opening
  // doesn't wait for either.
  useEffect(() => {
    if (ready) return whenIdle(start, 1000);
  }, [ready, start]);
  // Shown again after a while out of sight: what was saved elsewhere meanwhile (a phone, another tab) comes in,
  // after the first frame, so showing it doesn't wait for that either.
  const hiddenBefore = useRef(hidden);
  useEffect(() => {
    if (!ready) return;
    const shownAgain = hiddenBefore.current && !hidden;
    hiddenBefore.current = hidden;
    if (shownAgain) requestAnimationFrame(() => setTimeout(sync));
  }, [hidden, ready, sync]);

  const attached = useRef(false); // the board is mounted and attached to the session's link

  /**
   * Whether answers on the canvas go with a picture of it, the whole drawing: yes while any of them has work of
   * yours there for it (in its area, or with no area, drawn since it was asked). One with nothing doesn't go as on
   * the canvas: picked or typed as well, it goes as that, no longer marked (typedInstead), and if they all do, the
   * picture goes only if `whole` says so; with nothing else, the send stops here, before anything is changed or
   * goes up.
   */
  const answersShown = (
    elements: readonly ExcalidrawElement[],
    cards: CardRef[],
    given: Answers | undefined,
    whole: boolean,
  ): { pictured: boolean; answers: Answers | undefined } => {
    const owned = owners();
    // With no area, work drawn since the card was asked is what's for it (an unknown time: any work).
    const drawnSince = (card: CardRef) => {
      const asked = Date.parse(messagesNow.current.find((m) => m.id === card.messageId)?.created_at ?? "");
      return elements.some((e) => isWork(e) && !(e.updated < asked));
    };
    const empty = cards.filter((card) => {
      const found = areaOf(card);
      return found ? !showsOf(elements, found, owned).some(isWork) : !drawnSince(card);
    });
    const { answers, typed, stuck } = typedInstead(given, empty);
    if (stuck.length) throw new Refusal(`Nothing drawn for ${stuck.map(cardLabel).join(" or ")} yet.`);
    for (const card of typed) setOnCanvas(card, false);
    return { pictured: typed.length < cards.length || whole, answers };
  };

  /**
   * Snapshot your work, upload it and ask the tutor: what any send through the link does, from here or the chat.
   * A canvas that unmounts on the way (you went to another session or the board) stops there, rather than send
   * without the picture or save its page's state late.
   */
  const sendWork = async (send: CanvasSend): Promise<Conversation> => {
    const { kind, text, where, requireSnapshot, cards, whole = true } = send;
    const ex = excalidraw.current;
    if (!ex || !attached.current) throw new Refusal("The canvas isn't ready yet.");
    const stillHere = () => {
      if (!attached.current) throw new Error(CLOSED);
    };
    if (modelProblem) throw new Refusal(modelProblem);
    const elements = ex.getSceneElements();
    const [sent, real] = studentHashes(elements, (e) => !trivial(e)); // what the snapshot shows: taken this tick
    if (requireSnapshot && !cards?.length && sent === NOTHING_SENT) throw new Refusal("Draw your work first.");
    const { pictured, answers } = cards?.length
      ? answersShown(elements, cards, send.answers, whole)
      : { pictured: true, answers: send.answers };
    if (!pictured && answers && !text) throw new AsTyped(answers);
    dropEmpty(ex);
    const before = { sent: page.current.sent, real: work.current.real };
    page.current.sent = sent;
    work.current.real = { hash: real, sent };
    touch(true);
    link.setChanged(false);
    try {
      const shot = pictured ? await snapshot(ex) : null;
      stillHere();
      let snap: CanvasSnapshot | undefined;
      if (shot) {
        const photo = await api.uploadPhoto(new File([shot.blob], "canvas.png", { type: "image/png" }));
        stillHere();
        const frame = { ...shot.frame, scale: (shot.frame.scale * photo.width) / shot.width }; // in case the server shrank it
        // Where it sat, so the tutor's notes land on the work they're about, even if it's drawn while hidden. Saved
        // with the next save: the one `sent` went with may have gone while this uploaded.
        page.current.frames = keepLast({ ...page.current.frames, [photo.id]: frame }, 40);
        touch();
        const note: [number, number] = [Math.round(NOTE.width * frame.scale), Math.round(NOTE.height * frame.scale)];
        snap = { id: photo.id, width: photo.width, height: photo.height, note };
      }
      const c = await ask.mutateAsync({ kind, text, snapshot: snap, answers, where });
      if (attached.current) flush(); // sent: if the canvas went meanwhile, it saved all this as it unmounted
      return c;
    } catch (e) {
      if (attached.current) {
        page.current.sent = before.sent;
        work.current.real = before.real;
        touch(true);
        noteWork(ex.getSceneElements());
      }
      throw e;
    }
  };

  // The live side of the session's link: a send from the chat goes through this drawing, once it's in, and while
  // it's mounted (`attached`): a send waiting for it to load stops if it unmounts first.
  const sendNow = useRef(sendWork);
  sendNow.current = sendWork;
  useLayoutEffect(() => {
    attached.current = true;
    const detach = link.attach({
      send: async (request) => {
        await within(settled.promise, 15_000, "The canvas didn't load in time. Try again."); // or busy for good
        if (!attached.current) throw new Error(CLOSED);
        return sendNow.current(request);
      },
      focusCard: (card) => {
        focusing.current = card;
        setFocusAsked((n) => n + 1);
      },
      workIn: (card) => workNow.current(card),
    });
    return () => {
      attached.current = false;
      detach();
    };
  }, [link, settled]);
  useLayoutEffect(() => link.setVisible(!hidden), [link, hidden]);
  // Closing the canvas doesn't unmount it any more, so that's when your strokes go up: once the chat is on
  // screen, as the save has the whole scene to write out.
  useEffect(() => {
    if (hidden) requestAnimationFrame(() => setTimeout(flush));
  }, [hidden, flush]);

  // Help and the chat here send through the link as well, so a send from the session's chat can't overlap one.
  const sendHere = useCallback(
    async (kind: CanvasAskKind, text = "", answers?: Answers): Promise<boolean> => {
      try {
        await link.send({ kind, text, answers, where: "canvas", requireSnapshot: false });
        return true;
      } catch (e) {
        const message = `Couldn't ask the tutor: ${(e as Error).message}`;
        excalidraw.current?.setToast({ message, closable: true, duration: 8000 });
        return false;
      }
    },
    [link],
  );
  // The same asker from render to render, so the chat's messages don't render again for nothing.
  const asker = useMemo<DiagramAsker>(
    () => ({ ask: (text, answers) => sendHere("chat", text, answers), busy: busy || !!modelProblem }),
    [sendHere, busy, modelProblem],
  );

  // The chat beside it renders after the drawing is up, so it doesn't hold up the canvas, and not while hidden:
  // not even in a canvas mounted ahead of time, where laying it out would hold up the first frame of opening it.
  const [chatShown, setChatShown] = useState(false);
  useEffect(() => {
    if (ready && !hidden && !chatShown) startTransition(() => setChatShown(true));
  }, [ready, hidden, chatShown]);

  const { record } = saver;
  const onChange = useCallback(
    (elements: readonly OrderedExcalidrawElement[], appState: AppState, files: BinaryFiles) => {
      if (!readyNow.current) {
        readyNow.current = true;
        setReady(true);
        excalidraw.current?.setActiveTool({ type: "freedraw" }); // it's for writing
      }
      // Reset the canvas puts back all of Excalidraw's defaults, its white page (another gray, inverted) and its
      // pen among them. The page has no other way to change color, so this puts back ours, and the pen you had.
      if (appState.viewBackgroundColor !== PAGE) {
        excalidraw.current?.updateScene({
          appState: { viewBackgroundColor: PAGE, ...pen.current },
          captureUpdate: CaptureUpdateAction.NEVER,
        });
      } else {
        const { currentItemStrokeColor, currentItemStrokeWidth } = appState;
        pen.current = { currentItemStrokeColor, currentItemStrokeWidth };
      }
      const version = getSceneVersion(elements);
      if (version !== work.current.version) {
        work.current.version = version;
        noteWork(elements);
        lookAtAreas();
      }
      record(elements, appState, files);
    },
    [noteWork, lookAtAreas, record],
  );
  const setApi = useCallback((ex: ExcalidrawImperativeAPI) => (excalidraw.current = ex), []);
  const actions = useCallback(
    () => (
      <div className="canvas-actions">
        <button
          type="button"
          className="pill-button canvas-help"
          aria-label={busy ? "The tutor is thinking" : "Help from the tutor"} // Excalidraw has its own Help (shortcuts)
          disabled={busy || !!modelProblem}
          title={modelProblem ?? "The tutor looks at the whole canvas and adds a hint"}
          onClick={() => void sendHere("help")}
        >
          {busy ? "Thinking…" : "Help"}
        </button>
        <button
          type="button"
          className="outline-button canvas-chat-toggle"
          aria-pressed={chatOpen}
          onClick={() => {
            setChatOpen(!chatOpen);
            setUnread(0);
          }}
        >
          Chat{unread > 0 && <span className="canvas-unread">{unread}</span>}
        </button>
        <button
          type="button"
          className="outline-button canvas-close"
          aria-label="Close the canvas"
          title="Back to the chat (your work is saved)"
          onClick={() => close.current()}
        >
          <CloseIcon />
        </button>
      </div>
    ),
    [busy, modelProblem, sendHere, chatOpen, unread],
  );

  return (
    <div className="canvas-board" style={courseStyle(course)}>
      {saver.error && <p className="problem canvas-save-problem">Not saved: {saver.error}</p>}
      <div className={chatOpen ? "canvas-body chat-open" : "canvas-body"} style={chatSize.style}>
        <div
          ref={stage}
          className="canvas-stage"
          onPointerDownCapture={touched}
          onKeyDownCapture={touched}
          onPasteCapture={touched}
          onDropCapture={touched}
        >
          <CardPin messages={messages} link={link} busy={busy} problem={modelProblem} onClose={closeNow} />
          <Excalidraw
            excalidrawAPI={setApi}
            initialData={initial}
            onChange={onChange}
            theme="dark"
            name={session.title}
            aiEnabled={false}
            UIOptions={UI_OPTIONS}
            renderTopRightUI={actions}
          >
            {MENUS}
          </Excalidraw>
        </div>
        {chatOpen && (
          <aside className="canvas-chat" aria-label="Chat with the tutor">
            <ChatResizer size={chatSize.size} setSize={chatSize.setSize} />
            <header className="canvas-chat-head">
              <h3>{session.title}</h3>
              <button type="button" className="icon-button" aria-label="Close the chat" onClick={() => setChatOpen(false)}>
                <CloseIcon />
              </button>
            </header>
            {chatShown ? (
              <ChatMessages messages={messages} model={conv.data?.model} ask={asker} hidden={hidden} />
            ) : (
              <div className="canvas-chat-messages" />
            )}
            <div className="canvas-chat-composer">
              {modelProblem ? (
                <p className="quiet">{modelProblem}</p>
              ) : (
                <>
                  {!busy && messages.length > 0 && (
                    <div className="quick-replies" aria-label="Quick replies">
                      {session.quickReplies.map((q) => (
                        <button key={q.label} type="button" className="chip" onClick={() => void sendHere("chat", q.text)}>
                          {q.label}
                        </button>
                      ))}
                    </div>
                  )}
                  <Composer
                    draftKey={canvas.conversation_id === null ? `canvas:${canvas.id}` : `conversation:${canvas.conversation_id}`}
                    placeholder={session.placeholder}
                    label="Your message"
                    busy={busy}
                    onSend={(text, _photos, done) => void sendHere("chat", text).then((ok) => ok && done())}
                  />
                </>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}

// The chat beside the canvas starts with the latest few messages: it opens faster, and the rest are a click away.
const RECENT = 8;

function ChatMessages({ messages, model, ask, hidden }: {
  messages: Message[];
  model?: string | null;
  ask: DiagramAsker;
  hidden: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [all, setAll] = useState(false);
  const shown = useMemo(() => (all ? messages : messages.slice(-RECENT)), [messages, all]);
  const earlier = messages.length - shown.length;
  // Follow new messages to the end. Not while the canvas is hidden, which would lay out what nobody sees: it
  // catches up when the canvas shows again.
  const latest = `${messages.length}:${messages.at(-1)?.status}`;
  const seen = useRef("");
  useLayoutEffect(() => {
    const el = box.current;
    if (hidden || !el || seen.current === latest) return;
    seen.current = latest;
    el.scrollTop = el.scrollHeight;
  }, [latest, hidden]);
  return (
    <div className="canvas-chat-messages" ref={box}>
      {earlier > 0 && (
        <button type="button" className="text-button canvas-chat-earlier" onClick={() => setAll(true)}>
          Show {earlier} earlier {earlier === 1 ? "message" : "messages"}
        </button>
      )}
      {messages.length ? (
        <MessageList messages={shown} model={model} ask={ask} />
      ) : (
        <p className="quiet">Press Help when you're stuck, or ask here. The tutor sees the whole canvas each time.</p>
      )}
    </div>
  );
}

/**
 * The room the canvas's own controls and the pinned card take at its edges, so an area brought into view isn't
 * under them: the card is at the top right, or across the top on a phone.
 */
function clearOf(stage: HTMLElement | null): { top: number; right: number; bottom: number; left: number } {
  const room = { top: 72, right: 16, bottom: 16, left: 16 };
  const box = stage?.getBoundingClientRect();
  if (!box) return room;
  const pin = stage?.querySelector(".card-pin")?.getBoundingClientRect();
  if (pin && pin.width > box.width / 2) room.top = Math.max(room.top, pin.bottom - box.top + 12);
  else if (pin) room.right = box.right - pin.left + 12;
  const tools = stage?.querySelector(".App-menu__left")?.getBoundingClientRect();
  if (tools && tools.width > 0 && tools.right - box.left < box.width / 3) room.left = tools.right - box.left + 12;
  return room;
}

/** Puts a reply's additions on the canvas, and brings them into view if they landed off-screen. */
function addToCanvas(
  ex: ExcalidrawImperativeAPI,
  actions: Action[],
  frame: Frame,
  messageId: number,
  animate: boolean,
) {
  const { elements: added, files } = draw(actions, frame, messageId);
  if (!added.length) return;
  if (files.length) ex.addFiles(files); // a sketch's image, before the element that shows it
  ex.updateScene({ elements: [...ex.getSceneElementsIncludingDeleted(), ...added], captureUpdate: CaptureUpdateAction.IMMEDIATELY });
  const [x1, y1, x2, y2] = getVisibleSceneBounds(ex.getAppState());
  if (!added.every((e) => e.x >= x1 && e.y >= y1 && e.x + e.width <= x2 && e.y + e.height <= y2)) {
    ex.scrollToContent(added, { animate });
  }
}

function keepLast<T>(record: Record<string, T>, n: number): Record<string, T> {
  return Object.fromEntries(Object.entries(record).slice(-n));
}

/** A promise with its resolve at hand. */
function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** `promise`, or an error saying `problem` if it takes longer than `ms`. */
function within<T>(promise: Promise<T>, ms: number, problem: string): Promise<T> {
  let timer: number | undefined;
  const late = new Promise<never>((_, reject) => (timer = window.setTimeout(() => reject(new Error(problem)), ms)));
  return Promise.race([promise, late]).finally(() => window.clearTimeout(timer));
}
