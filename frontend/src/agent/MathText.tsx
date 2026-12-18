import "katex/dist/katex.min.css";

import katex from "katex";
import { useDeferredValue, useMemo } from "react";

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

// The live preview draws the same formulas on every keystroke: keep the recent ones.
const drawn = new Map<string, string | null>();

function draw(tex: string, display: boolean): string | null {
  const key = `${display ? "D" : "I"}${tex}`;
  let html = drawn.get(key);
  if (html === undefined) {
    try {
      // A mistake shows as the source in red rather than throwing; trust stays off, so no links or HTML.
      html = katex.renderToString(tex, { displayMode: display, throwOnError: false, strict: false });
    } catch {
      html = null;
    }
    if (drawn.size >= 400) drawn.clear();
    drawn.set(key, html);
  }
  return html;
}

function Pieces({ pieces }: { pieces: MathPiece[] }) {
  return (
    <span className="math-text">
      {pieces.map((p, i) => {
        if (p.kind === "text") return p.text;
        const html = draw(p.tex, p.display);
        return html === null ? (
          <code key={i}>{p.tex}</code>
        ) : (
          <span key={i} dangerouslySetInnerHTML={{ __html: html }} />
        );
      })}
    </span>
  );
}

/** Text you wrote, with its math drawn. Put it where line breaks are kept (white-space: pre-wrap). */
export function MathText({ text }: { text: string }) {
  const pieces = useMemo(() => splitMath(text), [text]);
  return <Pieces pieces={pieces} />;
}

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
