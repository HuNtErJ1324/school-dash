import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import type { Message } from "../api";

// Getting around a long session: the rail of turns down its right side, and the jumps to the latest message and
// back to the top. On a wide screen the chat scrolls in its own box (styles.css), so the page's tabs stay in view;
// on a phone it scrolls with the page. Everything here works either way.

// Which it is depends only on the window's width (styles.css), so a box's answer is kept until that changes: asking
// is a computed-style read, which can make the browser work out every style on the page first.
const ownScrolls = new WeakMap<HTMLElement, { width: number; own: boolean }>();

/** Whether the chat scrolls in its own box, rather than with the page. */
function ownScroll(box: HTMLElement | null): box is HTMLElement {
  if (!box) return false;
  const width = window.innerWidth;
  let known = ownScrolls.get(box);
  if (known?.width !== width) {
    const y = getComputedStyle(box).overflowY;
    known = { width, own: y === "auto" || y === "scroll" };
    ownScrolls.set(box, known);
  }
  return known.own;
}

/** Where the chat shows through on screen: its box, or the window. */
function view(box: HTMLElement | null): { top: number; bottom: number } {
  if (!ownScroll(box)) return { top: 0, bottom: window.innerHeight };
  const r = box.getBoundingClientRect();
  return { top: r.top, bottom: r.bottom };
}

/** How far the chat is from its end, and whether it's longer than the view at all. */
function extent(box: HTMLElement | null): { left: number; long: boolean } {
  if (ownScroll(box)) return { left: box.scrollHeight - box.scrollTop - box.clientHeight, long: box.scrollHeight > box.clientHeight + 1 };
  const page = document.documentElement;
  return { left: page.scrollHeight - window.scrollY - window.innerHeight, long: page.scrollHeight > window.innerHeight + 1 };
}

/** How far down the chat is scrolled: its box, or the page. */
const scrolledTo = (box: HTMLElement | null): number => (ownScroll(box) ? box.scrollTop : window.scrollY);

const GAP = 12; // room above a message you jump to

/** Scroll the chat to its top (on a phone, the page's, tabs and all), its end, or a message. */
export function scrollChat(box: HTMLElement | null, to: "top" | "bottom" | Element, smooth = false): void {
  const behavior: ScrollBehavior = smooth && !matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "auto";
  if (ownScroll(box)) {
    const top = to === "top" ? 0 : to === "bottom" ? box.scrollHeight
      : box.scrollTop + to.getBoundingClientRect().top - box.getBoundingClientRect().top - GAP;
    box.scrollTo({ top, behavior });
  } else {
    const top = to === "top" ? 0 : to === "bottom" ? document.documentElement.scrollHeight
      : window.scrollY + to.getBoundingClientRect().top - GAP;
    window.scrollTo({ top, behavior });
  }
}

/**
 * Scroll the chat smoothly to one of its messages. Messages far from the view have only an estimate of their
 * height until they're first drawn (styles.css), so the scroll can stop short of it or past it: when it ends, it
 * goes the rest of the way, a few times at most. Scrolling yourself meanwhile (a wheel, a key, a touch) stops that,
 * and so does a while without any scrolling (a browser that doesn't say when a scroll ends); a slow phone's long
 * smooth scroll is still scrolling.
 */
export function scrollToMessage(box: HTMLElement | null, message: Element): void {
  const scroller: HTMLElement | Window = ownScroll(box) ? box : window;
  const done = new AbortController();
  const { signal } = done;
  let tries = 3;
  let still = 0;
  const moving = () => {
    clearTimeout(still);
    still = window.setTimeout(() => done.abort(), 3000);
  };
  signal.addEventListener("abort", () => clearTimeout(still));
  const there = () => Math.abs(message.getBoundingClientRect().top - view(box).top - GAP) <= 2;
  const again = () => {
    if (!tries--) done.abort();
    else scrollChat(box, message);
  };
  const rest = () => {
    if (!there()) return again();
    // The messages a scroll ends among are drawn at their real heights only in the frame after (styles.css), and
    // that can move this one again: on a slow phone a long scroll can end in one step, none of them drawn yet.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (signal.aborted) return;
        if (there()) done.abort();
        else again();
      }),
    );
  };
  scroller.addEventListener("scrollend", rest, { signal });
  scroller.addEventListener("scroll", moving, { signal, passive: true });
  for (const type of ["wheel", "touchstart", "keydown", "pointerdown"]) {
    window.addEventListener(type, () => done.abort(), { signal, capture: true, passive: true });
  }
  moving();
  scrollChat(box, message, true);
}

const SETTLE_QUIET_MS = 700; // the chat has settled once nothing has grown for this long, with the fonts in,
const SETTLE_MAX_MS = 8_000; // or at the latest this long after it first showed

/**
 * Where a reply that came in leaves a chat that was at its end: still at the end when the whole reply shows from
 * there ("end"); otherwise it's read from its start, so where it is when it landed in view ("stay"), or brought to
 * the top when it came in out of sight ("reply", `away`). `top` is where the reply starts on screen (null: no
 * reply), `left` how far the chat is from its end, and `view` where the chat shows on screen.
 */
export function landing(
  top: number | null,
  left: number,
  view: { top: number; bottom: number },
  away: boolean,
): "end" | "stay" | "reply" {
  if (top === null || top - left >= view.top) return "end";
  return away ? "reply" : "stay";
}

/**
 * Keep the chat at its end, if you're there: while it settles after opening (the recap line, fonts, math and
 * diagrams can still grow it, and a long chat fills in its earlier messages), and whenever its box changes size
 * (the window, or the reply box growing as you type). It has settled once the fonts are in and nothing has grown
 * for a moment; a reply landing settles it too, and only a reply that fits keeps you at the end: a longer one
 * shows from its start (`land`). Only your scrolling up leaves the end: the chat moving under you as it grows
 * doesn't. Off while `enabled` is false (the canvas covers the chat), and showing the chat again (a kept session)
 * doesn't start the settling over; a reply that landed out of sight is seen to as it shows, before that's painted.
 *
 * Returns `leave`, for a jump away from the end (to a turn, or the top): the chat stops keeping to its end at once,
 * not at the jump's first scroll, which can come after the chat has grown and been pulled back down. And `atEnd`,
 * whether you were at the end when it was last followed: a chat hidden meanwhile (a kept session) can have grown
 * out of sight, its earlier messages filled in above with nothing to keep the place, and shows again where it was.
 * And `land`, for messages that came in: to the end, or the latest reply's start when it doesn't fit (landing).
 */
export function useStayAtEnd(
  box: RefObject<HTMLElement | null>,
  enabled = true,
  answering = false,
): [leave: () => void, atEnd: RefObject<boolean>, land: (away: boolean) => void] {
  const settle = useRef({ since: 0, done: false });
  const atEnd = useRef(true);
  const land = useCallback((away: boolean) => {
    const el = box.current;
    if (!el) return;
    const reply = el.querySelector("[data-message]:last-child");
    const to = landing(reply?.getBoundingClientRect().top ?? null, extent(el).left, view(el), away);
    atEnd.current = to === "end";
    if (to === "end") scrollChat(el, "bottom");
    else if (to === "reply") scrollChat(el, reply!);
  }, [box]);
  // Before the reply is painted, and before the reply box's new size (its quick replies are back) would keep you
  // at the end. Under the canvas it waits for the chat to show again; hidden (a kept session), its effects do.
  const wasAnswering = useRef(answering);
  useLayoutEffect(() => {
    if (!enabled) return;
    const landed = wasAnswering.current && !answering;
    wasAnswering.current = answering;
    if (!landed) return;
    settle.current.done = true;
    const el = box.current;
    if (!el) return;
    if (atEnd.current) land(false);
    // Once the reply has been drawn, see whether you're still at the end: math and diagrams can grow it after, and
    // the chat showing again (a kept session) mustn't take you past what you're reading.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        atEnd.current = extent(el).left < 8;
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [answering, box, enabled, land]);

  useEffect(() => {
    const el = box.current;
    if (!el || !enabled) return;
    const s = settle.current;
    s.since ||= Date.now();
    atEnd.current = extent(el).left < 8;
    let at = scrolledTo(el);
    const scrolled = () => {
      const now = scrolledTo(el);
      if (extent(el).left < 8) atEnd.current = true;
      else if (now < at) atEnd.current = false; // you scrolled up
      at = now;
    };
    const stay = () => {
      if (atEnd.current) scrollChat(el, "bottom");
    };
    let live = true;
    let quiet = 0;
    const done = () => {
      s.done = true;
      grown.disconnect();
    };
    const settled = () => {
      if (!live) return;
      if (document.fonts.status === "loaded" || Date.now() - s.since > SETTLE_MAX_MS) done();
      else void document.fonts.ready.then(wait);
    };
    const wait = () => {
      if (!live) return;
      clearTimeout(quiet);
      quiet = window.setTimeout(settled, SETTLE_QUIET_MS);
    };
    const grown = new ResizeObserver(() => {
      if (s.done || Date.now() - s.since > SETTLE_MAX_MS) return done();
      stay();
      wait();
    });
    if (!s.done) for (const child of el.children) grown.observe(child);
    const resized = new ResizeObserver(() => ownScroll(el) && stay()); // with the page, its height is the chat's
    resized.observe(el);
    el.addEventListener("scroll", scrolled, { passive: true });
    window.addEventListener("scroll", scrolled, { passive: true });
    window.addEventListener("resize", stay);
    return () => {
      live = false;
      clearTimeout(quiet);
      grown.disconnect();
      resized.disconnect();
      el.removeEventListener("scroll", scrolled);
      window.removeEventListener("scroll", scrolled);
      window.removeEventListener("resize", stay);
    };
  }, [box, enabled]);
  const leave = useCallback(() => {
    atEnd.current = false;
  }, []);
  return [leave, atEnd, land];
}

const messageIn = (box: HTMLElement | null, id: number) => box?.querySelector(`[data-message="${id}"]`) ?? null;

/**
 * Which of your turns you're reading (the last one whose message is above the top third of the view, or the last
 * turn once you're at the end), whether you're more than a screen from the end, and whether there's anything to
 * scroll. `version` changes when the messages do, since a reply arriving moves the end without a scroll. Not
 * followed while `enabled` is false (the canvas covers the chat): it's measured again when the chat shows.
 */
export function useChatPosition(box: RefObject<HTMLElement | null>, turns: number[], version: string, enabled = true) {
  const [where, setWhere] = useState({ active: null as number | null, away: false, long: false });
  const key = turns.join(",");
  useEffect(() => {
    const el = box.current;
    if (!el || !enabled) return;
    const ids = key ? key.split(",").map(Number) : [];
    // The turns' messages, found once. A long chat fills in its earlier messages just after it opens (Chat.tsx), so
    // any not there yet are looked for again until they are.
    let rows: (Element | null)[] = [];
    const found = () => {
      if (rows.length < ids.length || rows.includes(null)) rows = ids.map((id, i) => rows[i] ?? messageIn(el, id));
      return rows;
    };
    let frame = 0;
    const measure = () => {
      frame = 0;
      const v = view(el);
      const line = v.top + (v.bottom - v.top) / 3;
      let active = ids[0] ?? null;
      const messages = found();
      for (const [i, m] of messages.entries()) {
        if (!m || m.getBoundingClientRect().top > line) break;
        active = ids[i];
      }
      const { left, long } = extent(el);
      if (left < 4 && ids.length) active = ids[ids.length - 1];
      const away = left > v.bottom - v.top;
      setWhere((w) => (w.active === active && w.away === away && w.long === long ? w : { active, away, long }));
    };
    const later = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    const resized = new ResizeObserver(later);
    resized.observe(el);
    el.addEventListener("scroll", later, { passive: true });
    window.addEventListener("scroll", later, { passive: true });
    window.addEventListener("resize", later);
    return () => {
      cancelAnimationFrame(frame);
      resized.disconnect();
      el.removeEventListener("scroll", later);
      window.removeEventListener("scroll", later);
      window.removeEventListener("resize", later);
    };
  }, [box, key, version, enabled]);
  return where;
}

/** A turn's name in the rail: the start of what you wrote, or what you did. */
export function turnLabel(m: Message): string {
  const words = (text: string) => text.replace(/\s+/g, " ").trim();
  if (m.answers) {
    const a = m.answers;
    const given = a.cards.filter((c) => c.choice !== null || c.answer.trim() || c.thinking.trim() || c.on_canvas);
    const drawn = given[0]?.on_canvas ? "on the canvas" : "";
    const said = words(a.roadmap?.note || a.reading || given[0]?.answer || given[0]?.thinking || drawn);
    const did = a.roadmap
      ? a.roadmap.accepted ? "Took the roadmap" : "Asked to change the roadmap"
      : !given.length ? "Skipped the questions"
        : given.length === 1 ? "Answered" : `Answered ${given.length} questions`;
    return said ? `${did}: ${said}` : did;
  }
  const text = words(m.text);
  if (text) return text;
  if (m.canvas) return m.canvas.kind === "help" ? "Asked for help on the canvas" : "Sent the canvas";
  return m.photos.length ? "Sent a photo" : "Message";
}

/**
 * Your turns down the right side of the chat, one dash each, the one you're reading lit. Point at the rail (or tap
 * it, or tab to it) and the start of each turn shows beside it; pick one to jump there. Arrow keys move along it.
 */
export function TurnRail({ turns, active, onJump }: {
  turns: Message[];
  active: number | null;
  onJump: (id: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pointed, setPointed] = useState<number | null>(null); // the dash under the pointer, or focused
  const rail = useRef<HTMLElement>(null);
  const panel = useRef<HTMLOListElement>(null);
  const tapped = useRef(false); // a tap that opened the rail: it shows the turns, it doesn't jump yet
  const touch = useRef(false); // the last pick was a tap: close after jumping

  // A tap anywhere else closes it (with a mouse, leaving does).
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!rail.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  // Keep the turn you're pointing at, or reading, in view in the list.
  const shown = pointed ?? active;
  useEffect(() => {
    const list = panel.current;
    const item = list?.querySelector<HTMLElement>(`[data-turn="${shown}"]`);
    if (!list || !item) return;
    if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop - 6;
    else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight + 6;
    }
  }, [open, shown]);

  if (turns.length < 2) return null;
  const at = Math.max(0, turns.findIndex((m) => m.id === active));
  const jump = (id: number) => {
    if (tapped.current) {
      tapped.current = false;
      return;
    }
    onJump(id);
    if (touch.current) setOpen(false);
  };
  const dashes = () => [...(rail.current?.querySelectorAll<HTMLButtonElement>(".turn-dash") ?? [])];

  return (
    <nav
      ref={rail}
      className={open ? "turn-rail open" : "turn-rail"}
      aria-label="Turns in this session"
      onPointerEnter={(e) => e.pointerType === "mouse" && setOpen(true)}
      onPointerLeave={(e) => {
        if (e.pointerType !== "mouse") return;
        setOpen(false);
        setPointed(null);
      }}
      onPointerDown={(e) => {
        touch.current = e.pointerType !== "mouse";
        if (touch.current && !open) {
          tapped.current = true;
          setOpen(true);
        }
      }}
      onClick={() => {
        tapped.current = false;
      }}
      onFocus={() => setOpen(true)}
      onBlur={(e) => {
        if (rail.current?.contains(e.relatedTarget as Node | null)) return;
        setOpen(false);
        setPointed(null);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") setOpen(false);
      }}
    >
      {open && (
        <ol ref={panel} className="turn-panel" aria-hidden="true">
          {turns.map((m, i) => (
            <li key={m.id}>
              <button
                type="button"
                tabIndex={-1}
                data-turn={m.id}
                className={m.id === pointed ? "turn-item pointed" : "turn-item"}
                aria-current={m.id === active ? "true" : undefined}
                onClick={() => jump(m.id)}
              >
                <span className="turn-number">{i + 1}</span>
                <span className="turn-text">{turnLabel(m)}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
      <ol className="turn-dashes">
        {turns.map((m, i) => (
          <li key={m.id}>
            <button
              type="button"
              className="turn-dash"
              tabIndex={i === at ? 0 : -1}
              aria-label={`Turn ${i + 1}: ${turnLabel(m).slice(0, 120)}`}
              aria-current={m.id === active ? "true" : undefined}
              onPointerEnter={() => setPointed(m.id)}
              onFocus={() => setPointed(m.id)}
              onClick={() => jump(m.id)}
              onKeyDown={(e) => {
                const step = { ArrowDown: 1, ArrowUp: -1, Home: -turns.length, End: turns.length }[e.key];
                if (step === undefined) return;
                e.preventDefault();
                dashes()[Math.min(turns.length - 1, Math.max(0, i + step))]?.focus();
              }}
            />
          </li>
        ))}
      </ol>
    </nav>
  );
}
