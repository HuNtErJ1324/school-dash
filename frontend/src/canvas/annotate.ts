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

/** A picture of everything on the canvas, on white, and where it sits. Null when the canvas is empty. */
export async function snapshot(api: ExcalidrawImperativeAPI): Promise<{ blob: Blob; frame: Frame; width: number; height: number } | null> {
  const elements = api.getSceneElements();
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
