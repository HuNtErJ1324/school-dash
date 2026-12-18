// Import the canvas's pieces in one Vite module graph, so they share React contexts and module state.
export { CanvasLink, CanvasLinkContext, NOTHING_SENT, studentHash } from "../src/canvas/link";
export {
  addFlush, canvasQuery, lastSent, noteOpened, openedLately, roomy, saveAll, saved, savedChanged, savesOf, trackSave,
  whenQuiet,
} from "../src/canvas/load";
export { idbJournal, mergeElements, mergePage, Saver } from "../src/canvas/save";
export { default as SessionCanvas } from "../src/canvas/SessionCanvas";
export { api, SaveConflict } from "../src/api";
export { QuarterProvider } from "../src/quarter";
