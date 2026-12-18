/**
 * Reading the tutor's replies: the chat text, and what to add to the canvas. Kept apart from annotate.ts
 * (which draws it) so the chat can strip canvas blocks without loading Excalidraw.
 */

export type Point = [number, number];
/** A region: its top-left corner, then its width and height. */
export type Box = [number, number, number, number];
export type Mark = "check" | "cross" | "question";

/**
 * What the tutor adds to the canvas, from the fenced ```canvas block that ends its reply (the agent's
 * AGENTS.md, "The shared canvas"). Points and sizes are pixels in the snapshot it was looking at.
 */
export type Action =
  | { note: string; at: Point; point_to?: Point }
  | { circle: Box }
  | { highlight: Box }
  | { mark: Mark; at: Point } // a tick, a cross or a question mark, centered on the point
  | { line: Point[] }
  | { arrow: Point[]; label?: string } // its head is at the last point
  | { text: string; at: Point } // bare writing, no box
  | { sketch: string; at: Point; width: number } // an SVG drawing of the tutor's
  | { problem: string } // shown pinned over the canvas (CanvasBoard's ProblemCard), with its math rendered
  | { title: string };

const BLOCK = /```canvas[^\n]*\n([\s\S]*?)```/g;

const MAX_POINTS = 24;
const MAX_SKETCH = 40_000; // characters of SVG

/** A reply's chat text without its canvas block, and the block's actions. Malformed ones are dropped. */
export function parseReply(text: string): { chat: string; actions: Action[] } {
  const actions: Action[] = [];
  const chat = text.replace(BLOCK, (_, body: string) => {
    try {
      const parsed: unknown = JSON.parse(body);
      for (const a of Array.isArray(parsed) ? parsed : [parsed]) {
        const action = valid(a);
        if (action) actions.push(action);
      }
    } catch {
      // not JSON: nothing goes on the canvas
    }
    return "";
  });
  return { chat: chat.trim(), actions };
}

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isPoint = (v: unknown): v is Point => Array.isArray(v) && v.length === 2 && v.every(isNumber);
const isBox = (v: unknown): v is Box => Array.isArray(v) && v.length === 4 && v.every(isNumber);
const isPath = (v: unknown): v is Point[] => Array.isArray(v) && v.length >= 2 && v.length <= MAX_POINTS && v.every(isPoint);

const MARKS: Record<string, Mark> = { check: "check", tick: "check", "✓": "check", cross: "cross", x: "cross", "✗": "cross", question: "question", "?": "question" };

function valid(a: unknown): Action | null {
  if (!a || typeof a !== "object") return null;
  const o = a as Record<string, unknown>;
  if (typeof o.note === "string" && o.note.trim() && isPoint(o.at)) {
    return { note: o.note.trim().slice(0, 400), at: o.at, ...(isPoint(o.point_to) && { point_to: o.point_to }) };
  }
  if (isBox(o.circle)) return { circle: o.circle };
  if (isBox(o.highlight)) return { highlight: o.highlight };
  if (typeof o.mark === "string" && isPoint(o.at)) {
    const mark = MARKS[o.mark.trim().toLowerCase()];
    return mark ? { mark, at: o.at } : null;
  }
  if (isPath(o.line)) return { line: o.line };
  if (isPath(o.arrow)) {
    const label = typeof o.label === "string" ? o.label.trim().slice(0, 80) : "";
    return { arrow: o.arrow, ...(label && { label }) };
  }
  if (typeof o.sketch === "string" && isPoint(o.at)) {
    const svg = o.sketch.trim();
    if (!/^<svg[\s>]/i.test(svg) || svg.length > MAX_SKETCH) return null;
    return { sketch: svg, at: o.at, width: isNumber(o.width) && o.width > 0 ? o.width : 0 }; // 0: its own width
  }
  if (typeof o.text === "string" && o.text.trim() && isPoint(o.at)) return { text: o.text.trim().slice(0, 300), at: o.at };
  if (typeof o.problem === "string" && o.problem.trim()) return { problem: o.problem.trim() };
  if (typeof o.title === "string" && o.title.trim()) return { title: o.title.trim().slice(0, 200) };
  return null;
}

/** A reply as the chat shows it: its words, or a word that it drew on the canvas. */
export function chatText(text: string): string {
  return parseReply(text).chat || "*Added to the canvas.*";
}
