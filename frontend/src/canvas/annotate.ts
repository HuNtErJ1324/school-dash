import { convertToExcalidrawElements, exportToBlob, FONT_FAMILY, getCommonBounds } from "@excalidraw/excalidraw";
import type { ExcalidrawElementSkeleton } from "@excalidraw/excalidraw/data/transform";
import type { ExcalidrawElement, FileId } from "@excalidraw/excalidraw/element/types";
import type { BinaryFileData, DataURL, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import { type Action, type Point } from "./reply";

export { type Action, parseReply } from "./reply";

/** Where a snapshot sits on the canvas: a pixel (px, py) in it is the point (x + px / scale, y + py / scale). */
export interface Frame {
  x: number;
  y: number;
  scale: number;
}

export const IDENTITY: Frame = { x: 0, y: 0, scale: 1 };

const PADDING = 24;
// Small enough that Claude sees the picture as sent, unscaled, so the pixels it names are the ones we drew:
// the long side at most 1568 px and about 1.15 megapixels. Small drawings are enlarged up to 2x to read.
const MAX_SIDE = 1568;
const MAX_PIXELS = 1_150_000;
const MAX_SCALE = 2;

/** A tutor's note, in canvas units. Its height grows with the text; this is a typical two lines. */
export const NOTE = { width: 260, height: 90 };

/**
 * A picture of what's drawn on the canvas, on white, and where it sits: fitted to the drawing, leaving out the
 * areas' unseen frames (an empty one would only add blank room, and shrink the rest). Null when there's nothing
 * to show.
 */
export async function snapshot(
  api: ExcalidrawImperativeAPI,
): Promise<{ blob: Blob; frame: Frame; width: number; height: number } | null> {
  const elements = api.getSceneElements().filter((e) => e.customData?.area === undefined);
  if (!elements.length) return null;
  const [minX, minY, maxX, maxY] = getCommonBounds(elements);
  const w = maxX - minX + 2 * PADDING;
  const h = maxY - minY + 2 * PADDING;
  const scale = Math.min(MAX_SCALE, MAX_SIDE / w, MAX_SIDE / h, Math.sqrt(MAX_PIXELS / (w * h)));
  const width = Math.max(1, Math.floor(w * scale));
  const height = Math.max(1, Math.floor(h * scale));
  const blob = await exportToBlob({
    elements,
    files: api.getFiles(),
    mimeType: "image/png",
    exportPadding: PADDING,
    appState: { exportBackground: true, viewBackgroundColor: "#ffffff", exportWithDarkMode: false },
    getDimensions: () => ({ width, height, scale }),
  });
  return { blob, width, height, frame: { x: minX - PADDING, y: minY - PADDING, scale } };
}

// The tutor writes in foam on the overlay, so its notes never pass for the student's own work. Excalidraw's dark
// mode inverts the drawing, so these come out as the site's --foam and --bg-inset; exported light for the
// tutor's snapshots, they're dark teal on pale lavender.
const INK = "#003b46";
const NOTE_FILL = "#e8e5ff";

/** Marks what the tutor drew, with the reply it came from. */
export const tutorMark = (messageId: number) => ({ tutor: messageId });

// A highlighter's tint. Mid-lightness, so it reads as amber both inverted (dark mode) and exported light.
const HIGHLIGHT = "#c98a00";
const MARK = 26; // a tick or a cross, in canvas units
const SKETCH_WIDTH = { min: 60, max: 1400 };

/** What one reply adds: elements, and the image files its sketches need (add those to Excalidraw first). */
export interface Drawing {
  elements: ExcalidrawElement[];
  files: BinaryFileData[];
}

/** Everything the tutor drew in one reply, placed by the frame of the snapshot it looked at. */
export function draw(actions: Action[], frame: Frame, messageId: number): Drawing {
  const toCanvas = ([px, py]: Point): Point => [frame.x + px / frame.scale, frame.y + py / frame.scale];
  const out: ExcalidrawElement[] = [];
  const files: BinaryFileData[] = [];
  actions.forEach((a, i) => {
    const group = `tutor-${messageId}-${i}`;
    let parts: ExcalidrawElement[] = [];
    if ("mark" in a) {
      const [x, y] = toCanvas(a.at);
      const s = MARK / 2;
      if (a.mark === "check") parts = convertToExcalidrawElements([path([[x - s, y], [x - s * 0.3, y + s * 0.8], [x + s, y - s]], { strokeWidth: 4 })]);
      else if (a.mark === "cross") {
        const k = s * 0.8;
        parts = convertToExcalidrawElements([
          path([[x - k, y - k], [x + k, y + k]], { strokeWidth: 4 }),
          path([[x + k, y - k], [x - k, y + k]], { strokeWidth: 4 }),
        ]);
      } else parts = convertToExcalidrawElements([writing("?", x - 8, y - 20, 32)]);
    } else if ("line" in a) {
      parts = convertToExcalidrawElements([path(a.line.map(toCanvas))]);
    } else if ("arrow" in a) {
      const points = a.arrow.map(toCanvas);
      const shaft = { ...path(points, { roughness: 0 }), type: "arrow", endArrowhead: "arrow" };
      const length = points.slice(1).reduce((sum, p, j) => sum + Math.hypot(p[0] - points[j][0], p[1] - points[j][1]), 0);
      const width = (a.label?.length ?? 0) * 8.5; // about what 16 px Nunito takes
      if (!a.label) parts = convertToExcalidrawElements([shaft as ExcalidrawElementSkeleton]);
      else if (length > width + 80) {
        // Room for the label on the arrow itself, where Excalidraw puts it.
        const label = { text: a.label, fontSize: 16, fontFamily: FONT_FAMILY.Nunito, strokeColor: INK };
        parts = convertToExcalidrawElements([{ ...shaft, label } as ExcalidrawElementSkeleton]);
      } else {
        // On a short arrow the label would cover the shaft, so it goes behind the tail instead.
        const [[tx, ty], [nx, ny]] = points;
        const d = Math.hypot(tx - nx, ty - ny) || 1;
        const cx = tx + ((tx - nx) / d) * (width / 2 + 8);
        const cy = ty + ((ty - ny) / d) * 20;
        parts = convertToExcalidrawElements([shaft as ExcalidrawElementSkeleton, writing(a.label, cx - width / 2, cy - 11, 16)]);
      }
    } else if ("highlight" in a) {
      const [x, y] = toCanvas([a.highlight[0], a.highlight[1]]);
      const pad = 3;
      parts = convertToExcalidrawElements([
        {
          type: "rectangle",
          x: x - pad,
          y: y - pad,
          width: Math.abs(a.highlight[2]) / frame.scale + 2 * pad,
          height: Math.abs(a.highlight[3]) / frame.scale + 2 * pad,
          strokeColor: "transparent",
          backgroundColor: HIGHLIGHT,
          fillStyle: "solid",
          opacity: 35,
          roughness: 0,
          roundness: { type: 3 },
        },
      ]);
    } else if ("sketch" in a) {
      const svg = sketch(a.sketch);
      if (svg) {
        const [x, y] = toCanvas(a.at);
        const width = Math.min(Math.max((a.width || svg.width) / frame.scale, SKETCH_WIDTH.min), SKETCH_WIDTH.max);
        const fileId = group as FileId;
        files.push(imageFile(fileId, svg.dataURL, "image/svg+xml"));
        parts = convertToExcalidrawElements([{ type: "image", x, y, width, height: (width * svg.height) / svg.width, fileId, status: "saved" }]);
      }
    } else if ("text" in a) {
      const [x, y] = toCanvas(a.at);
      parts = convertToExcalidrawElements([writing(a.text, x, y, 20)]);
    } else if ("note" in a) {
      const [x, y] = toCanvas(a.at);
      parts = convertToExcalidrawElements([
        {
          type: "rectangle",
          x,
          y,
          width: NOTE.width,
          height: 40, // grows to fit the text
          strokeColor: INK,
          backgroundColor: NOTE_FILL,
          fillStyle: "solid",
          strokeWidth: 1,
          roughness: 0,
          roundness: { type: 3 },
          label: { text: a.note, fontSize: 16, fontFamily: FONT_FAMILY.Nunito, textAlign: "left", verticalAlign: "top", strokeColor: INK },
        },
      ]);
      const box = parts.find((e) => e.type === "rectangle");
      if (a.point_to && box) {
        const [tx, ty] = toCanvas(a.point_to);
        // From the edge of the note nearest the spot; no arrow when the note sits on it.
        const sx = Math.min(Math.max(tx, box.x), box.x + box.width);
        const sy = Math.min(Math.max(ty, box.y), box.y + box.height);
        if (Math.hypot(tx - sx, ty - sy) > 12) parts.push(...convertToExcalidrawElements([arrow(sx, sy, tx, ty)]));
      }
    } else if ("circle" in a) {
      const [x, y] = toCanvas([a.circle[0], a.circle[1]]);
      const pad = 8;
      parts = convertToExcalidrawElements([
        {
          type: "ellipse",
          x: x - pad,
          y: y - pad,
          width: a.circle[2] / frame.scale + 2 * pad,
          height: a.circle[3] / frame.scale + 2 * pad,
          strokeColor: INK,
          backgroundColor: "transparent",
          strokeWidth: 2,
          roughness: 1,
        },
      ]);
    }
    out.push(...parts.map((e) => ({ ...e, groupIds: [group], customData: tutorMark(messageId) })));
  });
  return { elements: out, files };
}

/** A line through points given in canvas units, in the tutor's ink. Its box is the points' own. */
function path(points: Point[], style: { strokeWidth?: number; roughness?: number } = {}): ExcalidrawElementSkeleton {
  const [x, y] = points[0];
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return {
    type: "line",
    x,
    y,
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
    points: points.map(([px, py]) => [px - x, py - y]),
    strokeColor: INK,
    strokeWidth: 2,
    roughness: 1,
    ...style,
  } as ExcalidrawElementSkeleton;
}

/** Bare writing in the tutor's ink, its top-left corner at (x, y). */
function writing(text: string, x: number, y: number, fontSize: number): ExcalidrawElementSkeleton {
  return { type: "text", text, x, y, fontSize, fontFamily: FONT_FAMILY.Nunito, strokeColor: INK };
}

const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * A sketch as an image Excalidraw can place: the tutor's SVG with a size of its own (browsers need one to draw an
 * SVG image), drawn in the tutor's ink wherever it says `currentColor`. Excalidraw shows SVG images inverted in
 * dark mode like the rest of the drawing, so dark strokes come out light. Shown as an image it can't run scripts
 * or load anything; those are stripped anyway, since the file is also kept on the server. Null if it isn't SVG.
 */
function sketch(source: string): { dataURL: string; width: number; height: number } | null {
  const named = /^<svg\b[^>]*\sxmlns=/i.test(source) ? source : source.replace(/^<svg\b/i, `<svg xmlns="${SVG_NS}"`);
  const doc = new DOMParser().parseFromString(named, "image/svg+xml");
  const svg = doc.documentElement;
  if (svg.localName !== "svg" || doc.getElementsByTagName("parsererror").length) return null;
  svg.querySelectorAll("script, foreignObject, iframe").forEach((e) => e.remove());
  for (const e of [svg, ...svg.querySelectorAll("*")]) {
    for (const attr of [...e.attributes]) {
      const external = /^(href|xlink:href)$/i.test(attr.name) && !attr.value.startsWith("#");
      if (/^on/i.test(attr.name) || external) e.removeAttribute(attr.name);
    }
  }
  const box = (svg.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  let [width, height] = box.length === 4 && box.every(Number.isFinite) ? [box[2], box[3]] : [parseFloat(svg.getAttribute("width") ?? ""), parseFloat(svg.getAttribute("height") ?? "")];
  if (!(width > 0 && height > 0)) [width, height] = [320, 200];
  if (!svg.hasAttribute("viewBox")) svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  if (!svg.hasAttribute("color")) svg.setAttribute("color", INK);
  if (!svg.hasAttribute("font-family")) svg.setAttribute("font-family", "Nunito, system-ui, sans-serif");
  const bytes = new TextEncoder().encode(new XMLSerializer().serializeToString(svg));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return { dataURL: `data:image/svg+xml;base64,${btoa(binary)}`, width, height };
}

/** A question card's own area of the canvas, in canvas units: a page for its work. */
export interface Area {
  x: number;
  y: number;
  width: number;
  height: number;
  made?: number; // when it was made (or the work it was made around began): where areas overlap, it says whose
  claimed?: boolean; // made around work drawn for the card: it goes again if that work does
}

const PAGE_SIZE = { width: 560, height: 720 }; // a portrait page: work runs down it
const AREA_GAP = 120; // between a new area and what's already there
export const HEADROOM = 40; // a little above the area is still the area's: where its first line may start
const RUN_ON = 240; // writing that runs on below the area is still the area's
const SIDE = 120; // and so is a stroke that reaches this close past its sides
const RUN = 80; // and the next stroke along a line of writing that ran past them, this close to the last
const AROUND = 40; // room left above and beside work that an area is made around
const TAP = 8; // a mark smaller than this each way is a tap or a slip of the pen, not work

/** Where a new area goes: beside everything already on the canvas, or where you're looking when it's empty. */
export function placeArea(
  elements: readonly ExcalidrawElement[],
  view: readonly [number, number, number, number],
): Area {
  const shown = elements.filter((e) => !e.isDeleted);
  const made = Date.now();
  if (!shown.length) return { x: view[0] + 60, y: view[1] + 60 + HEADROOM, ...PAGE_SIZE, made };
  const [, minY, maxX] = getCommonBounds(shown);
  return { x: maxX + AREA_GAP, y: minY + HEADROOM, ...PAGE_SIZE, made };
}

/**
 * What marks an area: a frame that draws nothing, locked so that drawing in it can't move or select it (nor an
 * arrow catch on it), and tagged with the area's key so it never counts as your work (link.ts isStudentWork). It's
 * unseen, and left out of pictures of the canvas (snapshot); it's what's brought into view for the card.
 */
export function areaMarkers(key: string, area: Area): ExcalidrawElement[] {
  const parts = convertToExcalidrawElements([
    {
      type: "rectangle",
      x: area.x,
      y: area.y,
      width: area.width,
      height: area.height,
      strokeColor: "transparent",
      backgroundColor: "transparent",
      strokeWidth: 1,
      roughness: 0,
    },
  ]);
  return parts.map((e) => ({ ...e, locked: true, customData: { area: key } }));
}

/**
 * The drawing without the marks of these areas (by key; none for undefined): deleted as Excalidraw
 * deletes, a version up, so a merge with a copy saved elsewhere keeps them gone. Everything else as it is.
 */
export function withoutMarks<E extends ExcalidrawElement>(
  elements: readonly E[],
  keys: readonly (string | undefined)[],
): E[] {
  const gone = new Set(keys.filter((k) => k !== undefined));
  return elements.map((e) => {
    const tag = e.customData?.area;
    if (e.isDeleted || typeof tag !== "string" || !gone.has(tag)) return e;
    return edited(e, { isDeleted: true });
  });
}

/**
 * The drawing without what areas were once marked out with: a dashed frame (made to draw nothing, as frames are
 * now) and a label ("Q2 · 2:05 PM", deleted). Edited as Excalidraw edits, a version up; everything else as it is.
 */
export function withoutOldMarks<E extends ExcalidrawElement>(elements: readonly E[]): E[] {
  return elements.map((e) => {
    if (e.isDeleted || e.customData?.area === undefined) return e;
    if (e.type === "text") return edited(e, { isDeleted: true });
    return e.type === "rectangle" && e.strokeColor !== "transparent" ? edited(e, { strokeColor: "transparent" }) : e;
  });
}

/** An element changed as Excalidraw changes one: a version up, so a merge elsewhere takes it as the later edit. */
const edited = <E extends ExcalidrawElement>(e: E, change: Partial<ExcalidrawElement>): E => {
  const versionNonce = Math.floor(Math.random() * 2 ** 31);
  return { ...e, ...change, version: e.version + 1, versionNonce, updated: Date.now() };
};

/**
 * Where a card's area goes when its work was started before it had one (drawn while the card was pinned over the
 * canvas): around that work, from just above and to the left of it, a page or more. It dates from that work.
 */
export function areaAround(work: readonly ExcalidrawElement[]): Area {
  const [x1, y1, x2, y2] = getCommonBounds(work);
  return {
    x: x1 - AROUND,
    y: y1 - AROUND,
    width: Math.max(PAGE_SIZE.width, x2 - x1 + 2 * AROUND),
    height: Math.max(PAGE_SIZE.height, y2 - y1 + 2 * AROUND),
    made: Math.min(...work.map((e) => e.updated)),
  };
}

type Box = readonly [number, number, number, number];
// Each element's bounds as of its version: a stroke being drawn changes in place, a version up each time.
const boxes = new WeakMap<ExcalidrawElement, { version: number; box: Box }>();
const boxOf = (e: ExcalidrawElement): Box => {
  const kept = boxes.get(e);
  if (kept?.version === e.version) return kept.box;
  const box = getCommonBounds([e]) as Box;
  boxes.set(e, { version: e.version, box });
  return box;
};

/** Whether an element's middle is in an area, or just below it, where writing runs on. */
const middleIn = ([x1, y1, x2, y2]: Box, area: Area) => {
  const x = (x1 + x2) / 2;
  const y = (y1 + y2) / 2;
  return x >= area.x && x <= area.x + area.width && y >= area.y - HEADROOM && y <= area.y + area.height + RUN_ON;
};

/** How far an element's middle is from an area, the room above and run-on below included: 0 when it's in it. */
const away = ([x1, y1, x2, y2]: Box, area: Area) => {
  const x = (x1 + x2) / 2;
  const y = (y1 + y2) / 2;
  const dx = Math.max(area.x - x, 0, x - area.x - area.width);
  const dy = Math.max(area.y - HEADROOM - y, 0, y - area.y - area.height - RUN_ON);
  return Math.hypot(dx, dy);
};

/** Whether an element is in an area itself (its middle is), not only beside it: work that's plainly for that card. */
export const inArea = (e: ExcalidrawElement, area: Area): boolean => middleIn(boxOf(e), area);

/**
 * A tap or a slip of the pen rather than work: a dot, or a mark under TAP each way, or writing with nothing in it.
 * A tap on the drawing (to fold the card on a phone, say) leaves a dot, which shouldn't make anything an answer.
 */
export function trivial(e: ExcalidrawElement): boolean {
  if (e.type === "freedraw" && e.points.length < 3) return true;
  if (e.type === "text") return !e.text.trim();
  if (e.type === "image") return false;
  // Its own size, a line's or a stroke's from its points: cheap enough to ask of every element as you draw.
  return Math.abs(e.width) < TAP && Math.abs(e.height) < TAP;
}

/** Whether an element is the student's: not the tutor's, nor an area's mark. */
const ofStudent = (e: ExcalidrawElement) => e.customData?.tutor === undefined && e.customData?.area === undefined;

/** Whether an element reaches within SIDE of an area's sides, level with it (the room above and run-on included). */
const nearTo = ([x1, y1, x2, y2]: Box, area: Area) =>
  x2 >= area.x - SIDE &&
  x1 <= area.x + area.width + SIDE &&
  y2 >= area.y - HEADROOM &&
  y1 <= area.y + area.height + RUN_ON;

/**
 * What a card's area shows (`key`, `area`): its own frame, and what's in it, the tutor's and yours. Yours
 * counts a little past its sides too, where a line of working runs on: a stroke that reaches within SIDE of them,
 * and along the same line, each next stroke close to the last. Not what's in another area (`areas`, by key): the
 * one beside it, or an earlier question's. What's in no area is one area's at most, so a stroke in the gap between
 * two is never both's: the area of the card shown as it was drawn (`drawnFor`, element id to area key), when known
 * and as near as any or its work runs on to it; else of the areas it's near, the nearest with work of yours in it,
 * or else the nearest. Where two areas overlap
 * (one made around work begun beside an earlier one), what's in both is the latest one's that was there when it was
 * drawn: an earlier question's work and the tutor's notes on it stay out of the newer one's picture. Deleted
 * elements are never in it.
 */
export function inAreaOf(
  elements: readonly ExcalidrawElement[],
  key: string,
  area: Area,
  areas: Record<string, Area> = {},
  drawnFor?: ReadonlyMap<string, string>,
): ExcalidrawElement[] {
  const others = Object.entries(areas).filter(([k]) => k !== key);
  const all: [string, Area][] = [[key, area], ...others];
  const made = (a: Area) => a.made ?? 0;
  const mine = (e: ExcalidrawElement, box: Box) => {
    const also = others.flatMap(([, a]) => (middleIn(box, a) ? [a] : []));
    if (!also.length) return true;
    const then = also.filter((a) => made(a) <= e.updated);
    // The latest area there as it was drawn; drawn before any of them, the first.
    return made(area) <= e.updated
      ? then.every((a) => made(a) <= made(area))
      : !then.length && also.every((a) => made(a) >= made(area));
  };
  // Whether an area has work of yours in it, found the first time it's asked.
  const worked = new Map<string, boolean>();
  const hasWork = ([k, a]: [string, Area]) => {
    let w = worked.get(k);
    if (w === undefined) {
      w = elements.some((e) => !e.isDeleted && ofStudent(e) && !trivial(e) && middleIn(boxOf(e), a));
      worked.set(k, w);
    }
    return w;
  };
  // Whether a stroke in no area is this one's rather than another's (an even tie goes by key).
  // The strokes drawn for an area's card, in no area, that run on from its work, line by line (found once).
  const runs = new Map<string, Set<string>>();
  const runOf = (k: string, a: Area) => {
    let run = runs.get(k);
    if (run) return run;
    const lines: Box[] = [];
    const loose: [string, Box][] = [];
    for (const e of elements) {
      if (e.isDeleted || !ofStudent(e)) continue;
      const box = boxOf(e);
      if (middleIn(box, a)) lines.push(box);
      else if (drawnFor?.get(e.id) === k && !all.some(([, b]) => middleIn(box, b))) loose.push([e.id, box]);
    }
    run = new Set();
    for (let grew = true; grew; ) {
      grew = false;
      for (const [id, [x1, y1, x2, y2]] of loose) {
        const next = lines.some(([a1, b1, a2, b2]) => y2 >= b1 && y1 <= b2 && Math.max(x1 - a2, a1 - x2) <= RUN);
        if (run.has(id) || !next) continue;
        run.add(id);
        lines.push([x1, y1, x2, y2]);
        grew = true;
      }
    }
    runs.set(k, run);
    return run;
  };
  const owns = (e: ExcalidrawElement, box: Box) => {
    const close = all.filter(([, a]) => nearTo(box, a));
    // The card shown as it was drawn, if its area is as near as any it's near, or its work runs on to it: in another
    // card's margin, nearer that one, it's that one's working, though another card was shown.
    const owner = drawnFor?.get(e.id);
    const drawnIn = owner === undefined ? undefined : all.find(([k]) => k === owner)?.[1];
    if (drawnIn && (close.every(([, a]) => away(box, drawnIn) <= away(box, a)) || runOf(owner!, drawnIn).has(e.id))) {
      return owner === key;
    }
    // Between areas it's near: the one with work in it, if only one has. Near none (a line run on past one), the
    // nearest of them all.
    const withWork = close.length > 1 ? close.filter(hasWork) : [];
    let best: [string, number] | null = null;
    for (const [k, a] of withWork.length ? withWork : close.length ? close : all) {
      const d = away(box, a);
      if (!best || d < best[1] || (d === best[1] && k < best[0])) best = [k, d];
    }
    return best?.[0] === key;
  };
  const top = area.y - HEADROOM;
  const bottom = area.y + area.height + RUN_ON;
  const near = (box: Box) => nearTo(box, area);
  const shown: ExcalidrawElement[] = [];
  const lines: Box[] = []; // your strokes in it, which a line of writing runs on from
  let beside: ExcalidrawElement[] = []; // your strokes level with it, farther out
  for (const e of elements) {
    if (e.isDeleted) continue;
    const tag = e.customData?.area;
    if (tag !== undefined) {
      if (tag === key) shown.push(e);
      continue;
    }
    const box = boxOf(e);
    const yours = e.customData?.tutor === undefined;
    if (middleIn(box, area)) {
      if (!mine(e, box)) continue;
      shown.push(e);
    } else if (others.some(([, a]) => middleIn(box, a))) continue;
    else if (near(box)) {
      if (!owns(e, box)) continue;
      shown.push(e);
    } else {
      if (yours && box[3] >= top && box[1] <= bottom && owns(e, box)) beside.push(e);
      continue;
    }
    if (yours) lines.push(box);
  }
  // Runs on, stroke by stroke: each one close beside one already in, and level with it (never another area's, left
  // out above).
  for (let grew = true; grew && beside.length; ) {
    grew = false;
    beside = beside.filter((e) => {
      const [x1, y1, x2, y2] = boxOf(e);
      const next = lines.some(([a1, b1, a2, b2]) => y2 >= b1 && y1 <= b2 && Math.max(x1 - a2, a1 - x2) <= RUN);
      if (!next) return true;
      shown.push(e);
      lines.push(boxOf(e));
      grew = true;
      return false;
    });
  }
  return shown;
}

function arrow(sx: number, sy: number, tx: number, ty: number): ExcalidrawElementSkeleton {
  return {
    type: "arrow",
    x: sx,
    y: sy,
    points: [
      [0, 0],
      [tx - sx, ty - sy],
    ],
    strokeColor: INK,
    strokeWidth: 2,
    roughness: 0,
    endArrowhead: "arrow",
  } as ExcalidrawElementSkeleton;
}

/** An image file for Excalidraw from a data URL. */
export function imageFile(id: string, dataURL: string, mimeType: string): BinaryFileData {
  return { id: id as FileId, dataURL: dataURL as DataURL, mimeType: mimeType as BinaryFileData["mimeType"], created: Date.now() };
}

export const dataUrlToBlob = async (dataURL: string): Promise<Blob> => (await fetch(dataURL)).blob();

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
