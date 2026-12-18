import { preloadable } from "./preloadable";

// Each page's code is a chunk of its own, so the board doesn't wait for the tutor's markdown and math (most of the
// app's code), nor a chat for the board's grid. So is what the board opens from the tutor's side: its chat widget
// and an item's brief. App.tsx fetches the page you open at once and the other one when the browser is idle; the
// tabs fetch theirs when you point at them.
export const Board = preloadable(() => import("./board/Board").then((m) => m.Board));
export const TutorPage = preloadable(() => import("./tutor/TutorPage").then((m) => m.TutorPage));
export const Chat = preloadable(() => import("./agent/Chat").then((m) => m.Chat));
export const BriefDialog = preloadable(() => import("./agent/BriefDialog").then((m) => m.BriefDialog));

/** Where you are on the Tutor page, from its address; null when the address isn't the Tutor page's. */
export interface TutorRoute {
  conversationId: number | null; // a session (/tutor/<id>), or null: a new one (/tutor) or the concept map
  canvas: boolean; // the session's canvas (/tutor/<id>/canvas)
  map: { course: string | null } | null; // the concept map (/tutor/map/<course>)
}

// Here rather than with the Tutor page, whose code comes later: which page to show is known before it has.
export function tutorRoute(path: string): TutorRoute | null {
  const match = /^\/tutor(?:\/(\d+)(\/canvas)?|\/map(?:\/([\w-]+))?)?\/?$/.exec(path);
  if (!match) return null;
  return {
    conversationId: match[1] ? Number(match[1]) : null,
    canvas: Boolean(match[1] && match[2]),
    map: /^\/tutor\/map/.test(path) ? { course: match[3] ?? null } : null,
  };
}
