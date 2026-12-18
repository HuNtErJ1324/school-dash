import "katex/dist/katex.min.css";

import type { Element, ElementContent, Root } from "hast";
import { memo, useEffect, useRef, type ReactElement, type RefObject } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components, type ExtraProps, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";

import { docHref } from "../api";
import { drawMath, Tex } from "./MathText";
import { Viz } from "./Viz";

export { duration, resourceHref, Resources } from "./Resources";

/** The agent cites library documents as doc:41 or doc:41#page=12; those open the document at that page. */
function transform(url: string): string {
  const doc = /^doc:(\d+)(?:#page=(\d+))?$/.exec(url);
  return doc ? docHref(Number(doc[1]), doc[2]) : defaultUrlTransform(url);
}

/** The page in a ```viz code block, or null for any other block. */
function vizSource(pre: ExtraProps["node"]): string | null {
  const code = pre?.children[0];
  if (code?.type !== "element" || code.tagName !== "code") return null;
  const classes = code.properties.className;
  if (!Array.isArray(classes) || !classes.includes("language-viz")) return null;
  return code.children.map((c) => (c.type === "text" ? c.value : "")).join("");
}

const OPENING = /[([{"'“‘]+$/;
const CLOSING = /^[.,;:!?)\]}"'”’]+/;

const hasClass = (el: Element, name: string) =>
  Array.isArray(el.properties.className) && el.properties.className.includes(name);

const textOf = (node: ElementContent): string =>
  node.type === "text" ? node.value : node.type === "element" ? node.children.map(textOf).join("") : "";

/** A formula for COMPONENTS to draw: its TeX, and whether it's displayed on a line of its own. */
const formula = (from: Element, display: boolean): Element => ({
  type: "element",
  tagName: "span",
  properties: { dataTex: textOf(from), dataMath: display ? "display" : "inline" },
  children: [],
});

const MATH = ["math-inline", "math-display", "language-math"];

/**
 * remark-math's math (<code class="math-inline">, and <pre><code class="math-display"> or a ```math block), as
 * formulas that COMPONENTS draws with KaTeX straight into the page. rehype-katex, which this replaces, parses
 * KaTeX's HTML back into a tree for React to rebuild node by node: most of the cost of a reply full of math.
 */
function rehypeMath() {
  const swap = (node: Root | Element) => {
    const kids = node.children as ElementContent[];
    kids.forEach((kid, i) => {
      if (kid.type !== "element") return;
      const code = kid.tagName === "pre" ? kid.children[0] : undefined;
      const block = code?.type === "element" && code.tagName === "code" && hasClass(code, "language-math");
      if (block) kids[i] = formula(kid, true);
      else if (MATH.some((name) => hasClass(kid, name))) kids[i] = formula(kid, hasClass(kid, "math-display"));
      else swap(kid);
    });
  };
  return swap;
}

/**
 * Inline math and the punctuation touching it ("$x_0$." or "dom($f$)") in one nowrap span (styles.css), so a
 * narrow chat doesn't start a line with the period or the parenthesis. Only short math: the span can't wrap at
 * all, and a long formula wrapping matters more than where its period lands. Runs after rehypeMath.
 */
function rehypeMathPunctuation() {
  const glue = (node: Root | Element) => {
    const kids = node.children as ElementContent[];
    kids.forEach((kid, i) => {
      if (kid.type !== "element" || kid.tagName === "pre") return;
      const tex = kid.properties.dataTex;
      if (typeof tex !== "string") return glue(kid);
      const math = kid.properties.dataMath === "inline" ? drawMath(tex, false) : null;
      if (math?.className !== "katex" || math.chars > 20) return; // not a mistake in red, either
      const before = kids[i - 1];
      const after = kids[i + 1];
      const open = before?.type === "text" ? (OPENING.exec(before.value)?.[0] ?? "") : "";
      const close = after?.type === "text" ? (CLOSING.exec(after.value)?.[0] ?? "") : "";
      if (!open && !close) return;
      const span: Element = { type: "element", tagName: "span", properties: { className: ["nobr"] }, children: [kid] };
      if (open && before?.type === "text") {
        before.value = before.value.slice(0, -open.length);
        span.children.unshift({ type: "text", value: open });
      }
      if (close && after?.type === "text") {
        after.value = after.value.slice(close.length);
        span.children.push({ type: "text", value: close });
      }
      kids[i] = span;
    });
  };
  return glue;
}

// Made once: a new `pre` each render would be a new component type to React, which would then reload every
// diagram (and lose the student's place in it) whenever the chat refreshes. And the cached trees below hold these.
const COMPONENTS: Components = {
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
  pre: ({ node, ...props }) => {
    const viz = vizSource(node);
    return viz === null ? <pre {...props} /> : <Viz source={viz} />;
  },
  // rehypeMath's formulas; any other span is the punctuation's nobr.
  span: ({ node, ...props }) => {
    const tex = node?.properties.dataTex;
    if (typeof tex !== "string") return <span {...props} />;
    return <Tex tex={tex} display={node?.properties.dataMath === "display"} />;
  },
};

const OPTIONS = {
  remarkPlugins: [remarkGfm, remarkMath],
  rehypePlugins: [rehypeMath, rehypeMathPunctuation],
  urlTransform: transform,
  components: COMPONENTS,
} satisfies Options;

// Each text's elements, the least recently used first. A message doesn't change once it's ready, so opening a chat
// again, a poll, or typing in a question card under a reply doesn't parse its markdown again.
const trees = new Map<string, ReactElement>();
const TREES = 400;

/** The elements for some markdown: what <Markdown> shows inside its box. */
export function markdownTree(text: string): ReactElement {
  let tree = trees.get(text);
  if (tree) {
    trees.delete(text);
  } else {
    // react-markdown's synchronous Markdown uses no hooks: calling it gives the elements rendering it would.
    tree = ReactMarkdown({ ...OPTIONS, children: text });
    if (trees.size >= TREES) trees.delete(trees.keys().next().value!);
  }
  trees.set(text, tree);
  return tree;
}

// The fonts a reply uses (KaTeX's, and the bold and italic of the site's own) load only once something on the page
// uses them, so a chat that shows before they're here reflows when they arrive, and can slip from its end. Asking
// for them now gets them while the chat is on its way.
const FONTS = ["1em KaTeX_Main", "italic 1em KaTeX_Math", "1em KaTeX_Size3", "bold 1em CommitMono Nerd Font",
  "italic 1em CommitMono Nerd Font"];  // prettier-ignore
if (typeof document !== "undefined") for (const font of FONTS) document.fonts?.load(font).catch(() => {});

/**
 * The agent's markdown, with $math$ and $$display math$$. Raw HTML in it is shown as text, never run; the one
 * exception is a ```viz block, an interactive diagram, which runs sealed in a frame of its own (Viz.tsx).
 */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const root = useRef<HTMLDivElement>(null);
  useFitEquations(root, text);
  return (
    <div ref={root} className="md">
      {markdownTree(text)}
    </div>
  );
});

/**
 * Displayed equations wrap at their = and + signs (styles.css). One that still can't fit, such as a single wide
 * fraction, shrinks until it does (down to 60%) instead of scrolling sideways, and again whenever the width
 * changes (a narrow chat panel, a resized one) or KaTeX's fonts arrive.
 *
 * One ResizeObserver watches every reply that has any, and fits them all in one go: every width read before any
 * size is set, so a long chat costs one layout, not one per equation. It hears only of replies the browser has laid
 * out, so a message off screen in a long chat (content-visibility, styles.css) is fitted when it comes near, before
 * it's painted.
 */
function useFitEquations(root: RefObject<HTMLDivElement | null>, text: string) {
  useEffect(() => {
    const el = root.current;
    const eqs = el ? [...el.querySelectorAll<HTMLElement>(".katex-display")] : [];
    if (!el || !eqs.length) return;
    replies.set(el, { width: -1, eqs });
    widths ??= watchWidths();
    widths.observe(el);
    return () => {
      replies.delete(el);
      widths?.unobserve(el);
    };
  }, [root, text]);
}

const replies = new Map<globalThis.Element, { width: number; eqs: HTMLElement[] }>();
let widths: ResizeObserver | undefined;

function watchWidths(): ResizeObserver {
  // Fonts that arrive change the widths too. (Reading document.fonts.ready instead lays out the whole page.)
  document.fonts?.addEventListener("loadingdone", () => {
    const shown = [...replies].filter(([el]) => el.checkVisibility?.({ contentVisibilityAuto: true }) ?? true);
    fit(shown.flatMap(([, reply]) => reply.eqs));
  });
  return new ResizeObserver((entries) => {
    const due = entries.flatMap(({ target, contentRect }) => {
      const reply = replies.get(target);
      const width = Math.round(contentRect.width);
      if (!reply || !width || width === reply.width) return [];
      reply.width = width;
      return reply.eqs;
    });
    fit(due);
  });
}

function fit(eqs: HTMLElement[]) {
  for (const eq of eqs) if (eq.style.fontSize) eq.style.fontSize = "";
  const sizes = eqs.map((eq) => [eq.scrollWidth, eq.clientWidth]);
  eqs.forEach((eq, i) => {
    const [wide, room] = sizes[i];
    // A little slack: rounding would otherwise leave it a pixel too wide, and a scrollbar for that pixel.
    if (wide > room + 1) eq.style.fontSize = `${Math.max(0.6, (room - 3) / wide)}em`;
  });
}
