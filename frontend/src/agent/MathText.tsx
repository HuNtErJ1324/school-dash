import "katex/dist/katex.min.css";

import katex from "katex";
import { memo, useDeferredValue, useMemo } from "react";

/**
 * Your own words with their math drawn: $inline$ or \(inline\), and $$display$$ or \[display\], as the tutor
 * writes it. Everything else stays as typed, line breaks included; it isn't read as markdown, so a * or an _ in
 * an answer is just that. What goes to the tutor is always the text as typed.
 */

export type MathPiece = { kind: "text"; text: string } | { kind: "math"; tex: string; display: boolean };

// $…$ follows pandoc's rule, so prices aren't math: no space just inside either $, no digit right after the
// closing one, and no line break inside. \$ is a dollar sign.
const MATH =
  /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<![\\$])\$(?![\s$])((?:\\[\s\S]|[^$\\\n])+?)(?<!\s)\$(?!\d)/g;

export function splitMath(text: string): MathPiece[] {
  const pieces: MathPiece[] = [];
  const words = (s: string) => {
    if (s) pieces.push({ kind: "text", text: s.replace(/\\\$/g, "$") });
  };
  let last = 0;
  for (const m of text.matchAll(MATH)) {
    const tex = (m[1] ?? m[2] ?? m[3] ?? m[4]).trim();
    if (!tex) continue;
    words(text.slice(last, m.index));
    pieces.push({ kind: "math", tex, display: m[1] !== undefined || m[2] !== undefined });
    last = m.index + m[0].length;
  }
  words(text.slice(last));
  // A displayed equation is a line of its own already: the line breaks typed around it would add blank lines.
  pieces.forEach((p, i) => {
    if (p.kind !== "math" || !p.display) return;
    const before = pieces[i - 1];
    const after = pieces[i + 1];
    if (before?.kind === "text") before.text = before.text.replace(/\n$/, "");
    if (after?.kind === "text") after.text = after.text.replace(/^\n/, "");
  });
  return pieces;
}

export const hasMath = (pieces: MathPiece[]) => pieces.some((p) => p.kind === "math");

/**
 * A formula as KaTeX draws it: the class of its outer span ("katex", "katex-display", or none for anything else,
 * which then keeps its own span inside `html`), what goes in that span, and how many characters it draws, its
 * MathML copy for screen readers aside.
 */
export interface DrawnMath {
  className: string | undefined;
  html: string;
  chars: number;
}

// Chats, previews and the markdown's punctuation rule (Markdown.tsx) draw the same formulas over and over: keep
// enough for a long session's worth, the least recently used going first.
const drawings = new Map<string, DrawnMath | null>();
const KEPT = 1500;
const OUTER = /^<span class="(katex|katex-display)">([\s\S]*)<\/span>$/;

export function drawMath(tex: string, display: boolean): DrawnMath | null {
  const key = `${display ? "D" : "I"}${tex}`;
  let math = drawings.get(key);
  if (math !== undefined) {
    drawings.delete(key);
  } else {
    try {
      // A mistake shows as the source in red rather than throwing; trust stays off, so no links or HTML.
      const html = katex.renderToString(tex, { displayMode: display, throwOnError: false, strict: false });
      const outer = OUTER.exec(html);
      const drawn = html.slice(html.indexOf('class="katex-html"')).replace(/^[^>]*>/, "");
      const chars = drawn.replace(/<[^>]*>/g, "").replace(/&(?:#x?[\da-f]+|\w+);/gi, "&").length;
      math = outer ? { className: outer[1], html: outer[2], chars } : { className: undefined, html, chars };
    } catch {
      math = null;
    }
    if (drawings.size >= KEPT) drawings.delete(drawings.keys().next().value!);
  }
  drawings.set(key, math);
  return math;
}

/**
 * One formula. KaTeX's HTML goes in as is, which is what makes long chats of math quick to show: it's only ever
 * KaTeX's own markup, with trust off. The outer span is React's, so the page gets exactly KaTeX's elements.
 */
export function Tex({ tex, display }: { tex: string; display: boolean }) {
  const math = drawMath(tex, display);
  if (math === null) return <code>{tex}</code>;
  return <span className={math.className} dangerouslySetInnerHTML={{ __html: math.html }} />;
}

function Pieces({ pieces }: { pieces: MathPiece[] }) {
  return (
    <span className="math-text">
      {pieces.map((p, i) => (p.kind === "text" ? p.text : <Tex key={i} tex={p.tex} display={p.display} />))}
    </span>
  );
}

/** Text you wrote, with its math drawn. Put it where line breaks are kept (white-space: pre-wrap). */
export const MathText = memo(function MathText({ text }: { text: string }) {
  const pieces = useMemo(() => splitMath(text), [text]);
  return <Pieces pieces={pieces} />;
});

/**
 * What a box's text will look like, while you type it: shown only once there's math in it. Hidden from screen
 * readers, who have the same text in the box itself.
 */
export function MathPreview({ text }: { text: string }) {
  const shown = useDeferredValue(text); // typing stays quick in a long answer
  const pieces = useMemo(() => splitMath(shown), [shown]);
  if (!hasMath(pieces)) return null;
  return (
    <span className="math-preview" aria-hidden="true">
      <Pieces pieces={pieces} />
    </span>
  );
}
