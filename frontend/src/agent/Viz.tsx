import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import type { Answers } from "../api";
import { CloseIcon } from "../ui/icons";

/**
 * A way to ask the conversation a diagram or a question card is in: a broken diagram offers to send the tutor
 * its error, and cards send their answers (`answers`, with `text` beside them, often empty). `ask` resolves to
 * whether it was sent. Chats provide it (MessageList); a brief, which has no conversation, doesn't.
 */
export interface DiagramAsker {
  ask: (text: string, answers?: Answers) => Promise<boolean>;
  busy: boolean;
}

export const DiagramAsk = createContext<DiagramAsker | null>(null);

/**
 * An interactive diagram from the agent: the web page in a ```viz block (the agent's AGENTS.md,
 * "Diagrams"), run in a frame of its own. The frame is sandboxed without allow-same-origin, so it can't read the
 * dashboard, its API or its storage, open windows or navigate the page, and its CSP lets it load nothing but the
 * libraries under /viz/ (vite.config.ts) and connect nowhere. It can still take the frame to another page, as
 * any frame can (and that request goes out), but it doesn't get to stay there, where a diagram planted by a
 * document in the library could show, say, a working lookalike sign-in in the chat: the chat stops a diagram
 * whose page stops answering (Frame).
 *
 * Full screen lifts this same figure into the top layer as a popover, over everything (a brief's dialog, a
 * session's canvas), without moving it: a frame that moves reloads, and the student would lose their place.
 *
 * The frame starts once the figure comes near the screen, and then stays: a long chat's diagrams don't all load
 * when it opens. Until then a box as tall as the page was last time keeps its room.
 */
export function Viz({ source }: { source: string }) {
  const token = useMemo(newToken, []);
  const figure = useRef<HTMLElement>(null);
  const near = useNear(figure);
  const [height, setHeight] = useState(() => heights.get(source) ?? START_HEIGHT);
  const [error, setError] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [asked, setAsked] = useState(false);
  const conversation = useContext(DiagramAsk);
  const firstError = useCallback((message: string) => setError((had) => had ?? message), []);
  const sized = useCallback(
    (height: number) => {
      setHeight(height);
      heights.delete(source);
      if (heights.size >= 200) heights.delete(heights.keys().next().value!);
      heights.set(source, height);
    },
    [source],
  );
  const stop = useCallback(() => setStopped(true), []);
  const exitFull = useCallback(() => {
    // Where there are no popovers, asking whether one is open throws.
    if (CAN_LIFT && figure.current?.matches(":popover-open")) figure.current.hidePopover();
  }, []);

  useEffect(() => {
    const el = figure.current;
    if (!el) return;
    // Esc (outside the frame), the button, or the frame closing it all end here.
    const toggled = (e: Event) => {
      const open = (e as ToggleEvent).newState === "open";
      setFull(open);
      if (open) el.querySelector("iframe")?.focus(); // so its keys (Space, the arrows) work right away
    };
    el.addEventListener("toggle", toggled);
    return () => {
      el.removeEventListener("toggle", toggled);
      // Its chat hidden (a kept session, React's <Activity>): it mustn't stay over the next page, unseen, keeping it
      // from scrolling (styles.css), and it's back in the chat when that shows again. The app may have closed it
      // already (App.tsx), its toggle event still to come.
      if (CAN_LIFT && el.matches(":popover-open")) el.hidePopover();
      setFull(false);
    };
  }, []);
  useEffect(() => {
    if (stopped) exitFull();
  }, [stopped, exitFull]);

  const broken = stopped ? "it went to another page or stopped responding" : error;
  return (
    <figure
      ref={figure}
      className="viz"
      popover="auto"
      aria-label={full ? "Interactive diagram, full screen" : undefined}
    >
      {!stopped &&
        (near ? (
          <Frame
            source={source}
            token={token}
            height={full ? undefined : height}
            onHeight={sized}
            onError={firstError}
            onLeave={stop}
            onEscape={exitFull}
          />
        ) : (
          <div className="viz-placeholder" style={{ height }} />
        ))}
      <figcaption>
        {stopped ? (
          <span className="problem">The diagram went to another page or stopped responding, so it was closed.</span>
        ) : error ? (
          <span className="problem">The diagram hit an error: {error}</span>
        ) : null}
        {broken && conversation && (
          <button
            type="button"
            className="text-button"
            disabled={asked || conversation.busy}
            title="Sends the tutor the error so it can send a working version"
            onClick={() => {
              setAsked(true);
              const text = `Your diagram didn't work (${broken}). Please send a fixed version.`;
              void conversation.ask(text).then(setAsked); // back to the button if it couldn't be sent
            }}
          >
            {asked ? "Asked the tutor" : "Ask the tutor to fix it"}
          </button>
        )}
        {!stopped &&
          (full ? (
            <button
              type="button"
              className="icon-button"
              aria-label="Exit full screen"
              title="Exit full screen (Esc)"
              onClick={exitFull}
            >
              <CloseIcon />
            </button>
          ) : (
            CAN_LIFT && (
              <button type="button" className="text-button" onClick={() => figure.current?.showPopover()}>
                Full screen
              </button>
            )
          ))}
      </figcaption>
      {(error || stopped) && !full && (
        <details>
          <summary>Its code</summary>
          <pre>
            <code>{source}</code>
          </pre>
        </details>
      )}
    </figure>
  );
}

const CAN_LIFT = "showPopover" in HTMLElement.prototype; // full screen needs popovers (Safari 17, Firefox 125)
const START_HEIGHT = 300; // until the page says how tall it is
const MIN_HEIGHT = 32;
const MAX_HEIGHT = 1600; // styles.css also caps it at most of the screen
const ASK_EVERY = 1000; // ms
const PATIENCE = 3; // questions in a row the page can leave unanswered

// How tall each diagram's page said it was, so it takes the same room when the chat is opened again.
const heights = new Map<string, number>();

/** Whether `el` has come within a screen or so of the view, in its scrolling box or the page. It stays true. */
function useNear(el: RefObject<Element | null>): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const target = el.current;
    if (near || !target) return;
    const seen = new IntersectionObserver(([entry]) => entry?.isIntersecting && setNear(true), {
      rootMargin: "800px 0px",
      scrollMargin: "800px 0px",
    });
    seen.observe(target);
    return () => seen.disconnect();
  }, [el, near]);
  return near;
}

/** The frame's secret, which only its page (FRAME_SCRIPT) can say. */
function newToken(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(36)).join("");
}

/**
 * The frame, and what its page tells the chat (FRAME_SCRIPT): how tall it is, what went wrong, and Esc, which
 * otherwise stays inside the frame once the student has clicked in it.
 *
 * Once the page has said it's there, the chat also asks it every second whether it still is, and calls onLeave
 * when it stops answering with the token: the frame has gone to another page (nothing in a sandboxed frame can
 * cancel that, or reliably say goodbye first, and the page may never finish loading) or the diagram has hung.
 * Tampering on the page can only stop the answers, never fake them. Not while the dashboard is hidden, when the
 * browser may hold the page's answers back.
 */
function Frame({ source, token, height, onHeight, onError, onLeave, onEscape }: {
  source: string;
  token: string;
  height?: number;
  onHeight?: (height: number) => void;
  onError: (message: string) => void;
  onLeave: () => void;
  onEscape?: () => void;
}) {
  const doc = useMemo(() => vizDocument(source, token), [source, token]);
  const frame = useRef<HTMLIFrameElement>(null);
  const heard = useRef(false); // from the page yet (a lazy frame waits to load)
  const unanswered = useRef(0);
  useEffect(() => {
    const listen = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const said: unknown = (e.data as { viz?: unknown } | null)?.viz;
      if (!said || typeof said !== "object") return;
      const { height, error, escape, here } = said as Record<string, unknown>;
      if (typeof height === "number" && Number.isFinite(height)) {
        onHeight?.(Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, height))));
      }
      if (typeof error === "string" && error) onError(error.slice(0, 300));
      if (escape === true) onEscape?.();
      if (here === token) {
        heard.current = true;
        unanswered.current = 0;
      }
    };
    const ask = () => {
      const page = frame.current?.contentWindow;
      if (!heard.current || !page || document.hidden) return;
      if (unanswered.current++ >= PATIENCE) onLeave();
      else page.postMessage("viz?", "*");
    };
    const hidden = () => (unanswered.current = 0); // what it couldn't answer while hidden doesn't count
    window.addEventListener("message", listen);
    document.addEventListener("visibilitychange", hidden);
    const asking = setInterval(ask, ASK_EVERY);
    return () => {
      window.removeEventListener("message", listen);
      document.removeEventListener("visibilitychange", hidden);
      clearInterval(asking);
    };
  }, [token, onHeight, onError, onLeave, onEscape]);
  return (
    <iframe
      ref={frame}
      title="Interactive diagram"
      sandbox="allow-scripts"
      srcDoc={doc}
      referrerPolicy="no-referrer"
      loading="lazy"
      style={height === undefined ? undefined : { height }}
    />
  );
}

// The dashboard's palette (styles.css), handed to the page as the same CSS variables.
const PALETTE = ["--bg", "--bg-raised", "--bg-inset", "--text", "--subtle", "--muted", "--border", "--border-bright",
  "--rose", "--gold", "--iris", "--foam", "--pine", "--love"];  // prettier-ignore

/**
 * Runs first in every diagram: tells the chat the page's height as it changes, any error (a script that throws
 * or fails to load, something the CSP blocked), so a broken diagram says why instead of sitting blank, and Esc.
 * And it answers the chat's "still there?" with the frame's token (Frame). The diagram's own code runs after it,
 * so it takes itself out of the page first, token and all, before that code could read it.
 *
 * A frame with no origin has no storage (reading localStorage throws) and no alert boxes (they're skipped), so
 * diagrams get storage that lasts as long as the page, and a call to alert, confirm or prompt says it didn't work.
 */
const FRAME_SCRIPT = `(() => {
  "use strict";
  document.currentScript.remove();
  const up = parent, post = (viz) => up.postMessage({ viz }, "*");
  for (const name of ["localStorage", "sessionStorage"]) {
    try { window[name].length; continue; } catch {}
    const data = new Map(), key = String;
    const store = {
      getItem: (k) => (data.has(key(k)) ? data.get(key(k)) : null),
      setItem: (k, v) => void data.set(key(k), String(v)),
      removeItem: (k) => void data.delete(key(k)),
      clear: () => data.clear(),
      key: (i) => [...data.keys()][i] ?? null,
      get length() { return data.size; },
    };
    try { Object.defineProperty(window, name, { value: store, configurable: true }); } catch {}
  }
  for (const name of ["alert", "confirm", "prompt"]) {
    window[name] = () => (post({ error: name + "() can't open a box in a diagram" }), name === "confirm" ? false : null);
  }
  const here = () => post({ here: TOKEN });
  addEventListener("message", (e) => e.source === up && here());
  here();
  let height = -1;
  const measure = () => {
    const h = Math.ceil(Math.max(document.documentElement.getBoundingClientRect().height, document.body ? document.body.scrollHeight : 0));
    if (h !== height) post({ height: (height = h) });
  };
  const sizes = new ResizeObserver(measure);
  sizes.observe(document.documentElement);
  addEventListener("DOMContentLoaded", () => sizes.observe(document.body));
  addEventListener("load", measure);
  addEventListener("error", (e) => {
    const failed = e.target instanceof Element ? e.target.src || e.target.href : null;
    post({ error: failed ? "couldn't load " + failed : e.message || "a script failed" });
  }, true);
  addEventListener("unhandledrejection", (e) => post({ error: String((e.reason && e.reason.message) || e.reason) }));
  addEventListener("securitypolicyviolation", (e) =>
    post({ error: "blocked " + (e.blockedURI || e.violatedDirective) + " (a diagram can load only the libraries under /viz/)" }));
  addEventListener("keydown", (e) => e.key === "Escape" && post({ escape: true }));
})();`;

/** The page the frame runs: the agent's HTML, after the frame's rules, its palette and FRAME_SCRIPT. */
export function vizDocument(source: string, token: string): string {
  const lib = new URL("/viz/", window.location.href).href;
  const csp = [
    "default-src 'none'",
    // The page is the agent's code to begin with, so eval adds nothing it couldn't do (and p5 needs it).
    `script-src 'unsafe-inline' 'unsafe-eval' ${lib}`,
    `style-src 'unsafe-inline' ${lib}`,
    `font-src ${lib}`,
    "img-src data: blob:",
    "media-src data: blob:",
  ].join("; ");
  const imports = { imports: { three: `${lib}three/three.module.js`, "three/addons/": `${lib}three/addons/` } };
  const css = getComputedStyle(document.documentElement);
  const palette = PALETTE.map((name) => `${name}: ${css.getPropertyValue(name).trim()};`).join(" ");
  return `<!doctype html>
<html><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<script type="importmap">${JSON.stringify(imports)}</script>
<script>${FRAME_SCRIPT.replace("TOKEN", JSON.stringify(token))}</script>
<style>
@font-face { font-family: "CommitMono"; src: url("${lib}fonts/CommitMonoNF-Regular.woff2") format("woff2"); font-weight: 400; font-display: swap; }
@font-face { font-family: "CommitMono"; src: url("${lib}fonts/CommitMonoNF-Bold.woff2") format("woff2"); font-weight: 700; font-display: swap; }
:root { color-scheme: dark; ${palette} }
html { scrollbar-color: var(--border-bright) var(--bg-raised); scrollbar-width: thin; }
html, body { margin: 0; }
body { padding: 10px; background: var(--bg-raised); color: var(--text); font: 13px/1.5 "CommitMono", ui-monospace, monospace; }
button, input, select, textarea { font: inherit; color: inherit; }
button { padding: 3px 10px; background: var(--bg-inset); border: 1px solid var(--border-bright); cursor: pointer; }
button:hover:not(:disabled) { border-color: var(--rose); color: var(--rose); }
button:disabled { opacity: 0.5; cursor: default; }
input, select, textarea { background: var(--bg-inset); border: 1px solid var(--border); }
input[type="range"], input[type="checkbox"], input[type="radio"] { accent-color: var(--foam); }
button, select, input[type="range"] { touch-action: manipulation; }
@media (pointer: coarse) {
  button, select { min-height: 36px; padding: 4px 12px; }
  input[type="range"] { height: 32px; }
}
svg { max-width: 100%; }
</style>
</head><body>
${source}
</body></html>`;
}
