import assert from "node:assert/strict";
import test from "node:test";
import { runnerImport } from "vite";

// A question card's own area of the canvas (src/canvas/annotate.ts): what it shows, which goes in the snapshot of
// that card's work and decides which card new work is for. Excalidraw doesn't load in Node: a stand-in measures
// an element by its box.
const EXCALIDRAW = `
export const FONT_FAMILY = { Excalifont: 5, Nunito: 6 };
export const getCommonBounds = (elements) => [
  Math.min(...elements.map((e) => e.x)),
  Math.min(...elements.map((e) => e.y)),
  Math.max(...elements.map((e) => e.x + e.width)),
  Math.max(...elements.map((e) => e.y + e.height)),
];
let made = 0;
export const convertToExcalidrawElements = (skeletons) =>
  skeletons.map((s) => ({ id: "m" + ++made, version: 1, versionNonce: 1, isDeleted: false, updated: 1, ...s }));
export const exportToBlob = async () => new Blob();
`;
const { module: annotate } = await runnerImport("./src/canvas/annotate.ts", {
  configFile: false,
  resolve: { alias: [{ find: /^@excalidraw\/excalidraw$/, replacement: "/excalidraw-stand-in" }] },
  plugins: [{
    name: "stand-ins",
    enforce: "pre",
    resolveId(id) { if (id === "/excalidraw-stand-in") return "\0excalidraw"; },
    load(id) { if (id === "\0excalidraw") return EXCALIDRAW; },
  }],
});
const { areaAround, areaMarkers, inArea, inAreaOf, trivial, withoutMarks } = annotate;

let n = 0;
const stroke = (x, y, width = 80, height = 30, more = {}) => ({
  id: `s${++n}`,
  type: "freedraw",
  x,
  y,
  width,
  height,
  points: [[0, 0], [width / 2, height / 2], [width, height]],
  version: 2,
  isDeleted: false,
  updated: 2000,
  ...more,
});
const ids = (elements) => elements.filter((e) => e.customData?.area === undefined).map((e) => e.id).sort();
const page = (x, made) => ({ x, y: 100, width: 560, height: 720, made });

test("a card's area shows its work, and a line of it that runs on past the sides; not what's far off", () => {
  const area = page(0, 1000);
  const inside = stroke(100, 200);
  const spill = stroke(600, 300); // starts 40 past the right side
  const next = stroke(720, 300); // past SIDE, but close after the last stroke of its line
  const far = stroke(1000, 300); // 200 on from that: another thing
  const below = stroke(100, 1200); // well past where writing runs on
  const above = stroke(700, 160, 80, 30); // past the side, and not on a line of the area's work
  const marks = areaMarkers("2:1", area);
  const elements = [...marks, inside, spill, next, far, below, above];
  assert.deepEqual(ids(inAreaOf(elements, "2:1", area)), [inside, spill, next].map((e) => e.id).sort());
  assert.equal(inAreaOf(elements, "2:1", area).filter((e) => e.customData?.area === "2:1").length, 1, "its mark");
});

test("what's in the area beside it is that one's, even close by; and only its own marks", () => {
  const a = page(0, 1000);
  const b = page(680, 1000);
  const mine = stroke(400, 300);
  const theirs = stroke(650, 300); // reaches within SIDE of a, its middle in b
  const elements = [...areaMarkers("2:0", a), ...areaMarkers("2:1", b), mine, theirs];
  const areas = { "2:0": a, "2:1": b };
  assert.deepEqual(ids(inAreaOf(elements, "2:0", a, areas)), [mine.id]);
  assert.deepEqual(ids(inAreaOf(elements, "2:1", b, areas)), [theirs.id]);
  assert.ok(inAreaOf(elements, "2:0", a, areas).every((e) => e.customData?.area !== "2:1"));
});

test("where two areas overlap, what's drawn in both is the one's that was there as it was drawn", () => {
  const old = page(0, 1000); // an earlier question's
  const late = { x: 300, y: 300, width: 560, height: 720, made: 5000 }; // made around work begun at 5000
  const before = stroke(400, 400, 80, 30, { updated: 2000 });
  const note = { ...stroke(420, 500, 260, 90, { updated: 2500 }), customData: { tutor: 3 } };
  const after = stroke(400, 600, 80, 30, { updated: 6000 });
  const elements = [before, note, after];
  const areas = { "2:1": old, "4:0": late };
  assert.deepEqual(ids(inAreaOf(elements, "2:1", old, areas)), [before.id, note.id].sort());
  assert.deepEqual(ids(inAreaOf(elements, "4:0", late, areas)), [after.id]);
});

test("taking an area's marks off deletes only those, a version up; the drawing is kept, with no key or a key", () => {
  const work = stroke(100, 200);
  const two = areaMarkers("2:1", page(0, 1000));
  const four = areaMarkers("4:1", page(700, 1000));
  const elements = [work, ...two, ...four];
  const none = withoutMarks(elements, [undefined]);
  assert.ok(none.every((e, i) => e === elements[i]), "no key: nothing changes (strokes have no area tag)");
  const out = withoutMarks(elements, ["2:1", undefined]);
  assert.equal(out[0], work);
  assert.ok(out[1].isDeleted && out[1].version === 2);
  assert.ok(out.slice(2).every((e, i) => e === four[i]));
  assert.deepEqual(withoutMarks(out, ["2:1"]), out, "already gone: left as they are");
});

test("an area's one mark is a frame that draws nothing; old dashed frames go unseen and old labels go", () => {
  const marks = areaMarkers("2:1", page(0, 1000));
  assert.equal(marks.length, 1, "no label");
  const [frame] = marks;
  assert.equal(frame.type, "rectangle");
  assert.equal(frame.strokeColor, "transparent", "no box drawn");
  assert.equal(frame.backgroundColor, "transparent");
  assert.ok(frame.locked, "can't be moved or caught by drawing");
  const old = { ...frame, id: "old", strokeColor: "#817c98", strokeStyle: "dashed" };
  const label = { ...frame, id: "label", type: "text", text: "Q2 · 2:05 PM", strokeColor: "#817c98" };
  const gone = { ...old, id: "gone", isDeleted: true };
  const box = { ...stroke(0, 0), type: "rectangle", strokeColor: "#0f0d26" }; // one you drew
  const words = { ...stroke(0, 0), type: "text", text: "x = 2" }; // and some writing of yours
  const elements = [stroke(100, 200), frame, old, label, gone, box, words];
  const out = annotate.withoutOldMarks(elements);
  assert.equal(out[2].strokeColor, "transparent");
  assert.equal(out[2].isDeleted, false);
  assert.equal(out[2].version, old.version + 1);
  assert.equal(out[3].isDeleted, true);
  assert.equal(out[3].version, label.version + 1);
  assert.ok([0, 1, 4, 5, 6].every((i) => out[i] === elements[i]));
  assert.ok(annotate.withoutOldMarks(out).every((e, i) => e === out[i]), "already done: left as they are");
});

test("a picture of the canvas fits what's drawn: an area's unseen frame adds no room to it", async () => {
  const marks = areaMarkers("2:1", page(0, 1000)); // 0..560 by 100..820
  const work = stroke(100, 200); // 100..180 by 200..230
  const api = (elements) => ({ getSceneElements: () => elements, getFiles: () => ({}) });
  const shot = await annotate.snapshot(api([...marks, work]));
  assert.deepEqual(shot.frame, { x: 100 - 24, y: 200 - 24, scale: 2 }, "the stroke and its padding, enlarged to read");
  assert.deepEqual([shot.width, shot.height], [(80 + 48) * 2, (30 + 48) * 2]);
  assert.equal(await annotate.snapshot(api(marks)), null, "only frames: nothing to show");
});

test("an area made around work begun before it had one starts just above and left of it, a page or more", () => {
  const work = [stroke(100, 200, 50, 30, { updated: 3000 }), stroke(300, 250, 900, 40, { updated: 2000 })];
  assert.deepEqual(areaAround(work), { x: 60, y: 160, width: 1180, height: 720, made: 2000 });
  const tall = areaAround([stroke(0, 0, 10, 900, { updated: 7 })]);
  assert.deepEqual(tall, { x: -40, y: -40, width: 560, height: 980, made: 7 });
});

test("a stroke between two areas is the nearer one's, never both's; a run-on line stops where one is nearer", () => {
  const a = page(0, 1000); // 0 to 560
  const b = page(680, 1000); // 680 to 1240: as far apart as areas are put
  const areas = { "2:1": a, "2:2": b };
  const forB = stroke(610, 300, 60, 30); // its middle 80 past a, 40 short of b: within SIDE of both
  const forA = stroke(570, 400, 40, 30); // its middle 30 past a
  const elements = [forB, forA];
  assert.deepEqual(ids(inAreaOf(elements, "2:1", a, areas)), [forA.id]);
  assert.deepEqual(ids(inAreaOf(elements, "2:2", b, areas)), [forB.id]);
  assert.deepEqual(ids(inAreaOf(elements, "2:1", a, { "2:1": a })), [forA.id, forB.id].sort(), "no area beside it");
  // A line of writing out of a, stroke by stroke towards c, is a's until it's nearer c.
  const c = page(1600, 1000);
  const line = [600, 720, 840, 960, 1080].map((x) => stroke(x, 300));
  const shown = ids(inAreaOf(line, "2:1", a, { "2:1": a, "2:3": c }));
  assert.deepEqual(shown, line.slice(0, 4).map((e) => e.id).sort());
});

test("a stroke in another card's margin, nearer it, is that card's though another was shown, unless it runs on", () => {
  const a = page(0, 1000); // Q2, worked on
  const b = page(680, 1000); // Q3's, put beside it, with the pin on Q3
  const areas = { "2:1": a, "2:2": b };
  const work = stroke(100, 300); // in a
  const margin = stroke(560, 400, 40, 30); // 0 to 40 past a, 80 short of b: drawn with Q3 shown
  const forB = new Map([[margin.id, "2:2"]]);
  assert.deepEqual(ids(inAreaOf([work, margin], "2:1", a, areas, forB)), [margin.id, work.id].sort());
  assert.deepEqual(ids(inAreaOf([work, margin], "2:2", b, areas, forB)), [], "Q3 has nothing of it");
  // A line of a's working run on past the middle of the gap stays a's, though b has work of its own.
  const own = stroke(900, 600); // in b
  const line = [500, 580, 640].map((x) => stroke(x, 300, 50, 20)); // the last nearer b
  const forA = new Map(line.map((e) => [e.id, "2:1"]));
  const all = [work, own, ...line];
  assert.deepEqual(ids(inAreaOf(all, "2:1", a, areas, forA)), [work.id, ...line.map((e) => e.id)].sort());
  assert.deepEqual(ids(inAreaOf(all, "2:2", b, areas, forA)), [own.id]);
});

test("a stroke between two areas is the one's whose card was shown as it was drawn, when it's as near", () => {
  const a = page(0, 1000);
  const b = page(680, 1000);
  const areas = { "2:1": a, "2:2": b };
  const work = stroke(100, 300); // a's, in it
  const spill = stroke(600, 300, 60, 30); // its middle 70 past a, 50 short of b
  const elements = [work, spill];
  const drawnFor = new Map([[spill.id, "2:1"]]);
  assert.deepEqual(ids(inAreaOf(elements, "2:1", a, areas, drawnFor)), [spill.id, work.id].sort());
  assert.deepEqual(ids(inAreaOf(elements, "2:2", b, areas, drawnFor)), []);
  // For b, it's b's, even nearer a; an area that's gone since doesn't count.
  const forB = new Map([[spill.id, "2:2"]]);
  assert.deepEqual(ids(inAreaOf([spill], "2:1", a, areas, forB)), []);
  assert.deepEqual(ids(inAreaOf([spill], "2:2", b, areas, forB)), [spill.id]);
  const gone = new Map([[spill.id, "9:0"]]);
  assert.deepEqual(ids(inAreaOf([spill], "2:2", b, areas, gone)), [spill.id], "the nearer, as without");
});

test("with no record of what it was drawn for, a stroke near two areas is the nearest one's with work in it", () => {
  const a = page(0, 1000); // 0 to 560
  const b = page(680, 1000); // 680 to 1240, nothing in it
  const areas = { "2:1": a, "2:2": b };
  const work = stroke(100, 300);
  const line = [520, 575, 600].map((x) => stroke(x, 300, 60, 30)); // middles 550 (in a), 605 and 630
  assert.deepEqual(ids(inAreaOf([work, ...line], "2:1", a, areas)), [work, ...line].map((e) => e.id).sort());
  assert.deepEqual(ids(inAreaOf([work, ...line], "2:2", b, areas)), []);
  // Work in b, and none in a: what's between them is b's, nearer a or not.
  const inB = stroke(800, 300);
  const near = stroke(570, 400, 40, 30); // its middle 30 past a
  assert.deepEqual(ids(inAreaOf([inB, near], "2:1", a, areas)), []);
  assert.deepEqual(ids(inAreaOf([inB, near], "2:2", b, areas)), [inB.id, near.id].sort());
  // Near no area, a line run on past an empty one stays its own, whatever has work far off.
  const far = page(3000, 1000);
  const run = [600, 720].map((x) => stroke(x, 300)); // the second is past SIDE: it runs on from the first
  const all = { ...areas, "1:0": far };
  const worked = stroke(3100, 300);
  assert.deepEqual(ids(inAreaOf([worked, ...run], "2:1", a, { "2:1": a, "1:0": far })), run.map((e) => e.id).sort());
  assert.deepEqual(ids(inAreaOf([worked, ...run], "1:0", far, all)), [worked.id]);
  // A tap in an area isn't work there; nor is the tutor's note.
  const tap = stroke(800, 300, 2, 2, { points: [[0, 0], [2, 2]] });
  const note = { ...stroke(800, 500), customData: { tutor: 4 } };
  assert.deepEqual(ids(inAreaOf([tap, note, near], "2:1", a, areas)), [near.id]);
});

test("what's deleted is in no area; in an area is its middle in it, not only close", () => {
  const area = page(0, 1000);
  const gone = stroke(100, 200, 80, 30, { isDeleted: true });
  assert.deepEqual(inAreaOf([gone], "2:1", area), []);
  assert.equal(inArea(stroke(100, 200), area), true);
  assert.equal(inArea(stroke(570, 300), area), false, "beside it: its middle is past the side");
});

test("a tap or a slip of the pen isn't work; a short dash, a digit or a picture is", () => {
  const line = (points) => {
    const [xs, ys] = [points.map((p) => p[0]), points.map((p) => p[1])];
    return stroke(100, 200, Math.max(...xs), Math.max(...ys), { points });
  };
  assert.equal(trivial(line([[0, 0], [0, 0]])), true, "a tap: a dot of two points");
  assert.equal(trivial(line([[0, 0], [3, 2], [5, 4]])), true, "a speck");
  assert.equal(trivial(line([[0, 0], [10, 1], [20, 1]])), false, "a minus sign");
  const text = (t, w, h) => ({ ...stroke(0, 0, w, h), type: "text", text: t });
  assert.equal(trivial(text(" ", 4, 25)), true);
  assert.equal(trivial(text("7", 12, 25)), false);
  assert.equal(trivial({ ...stroke(0, 0, 4, 4), type: "image" }), false);
});
