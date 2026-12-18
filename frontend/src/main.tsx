import "./styles.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App, client, pageShown } from "./App";
import { saveAll } from "./canvas/load";
import { idbStore, persister } from "./persist";

// A tab left open across a deploy still runs the old build, and the new one no longer has its lazy chunks (the
// canvas, say), so Vite reports the failed import here. A reload gets the new page (main.py has it asked for every
// time) and the chunks that go with it, but only when a new build is really being served: a chunk also fails while
// the server restarts or the connection drops, and a reload then lands on the browser's error page and takes the
// canvas's unsaved strokes with it. So the import fails as it is (whatever imported it offers to try again), and the
// page asks for itself: it reloads, once per build, only when that answer no longer loads this build's entry, and
// after the canvas has saved what it hasn't.
const BUILD = import.meta.url; // the entry's hashed address: a new build, a new address
let checking = false;
window.addEventListener("vite:preloadError", () => {
  if (checking || !navigator.onLine) return;
  checking = true;
  void newBuildServed()
    .then(async (fresh) => {
      if (!fresh || !firstReloadFor(BUILD)) return;
      await saveAll();
      location.reload();
    })
    .finally(() => (checking = false));
});

/** Whether the server now serves a page that loads another build than this one. */
async function newBuildServed(): Promise<boolean> {
  try {
    const res = await fetch("/", { cache: "no-store" });
    return res.ok && !(await res.text()).includes(new URL(BUILD).pathname);
  } catch {
    return false; // unreachable: it's this build that's coming back, if anything
  }
}

function firstReloadFor(build: string): boolean {
  try {
    if (sessionStorage.getItem("reloaded-for") === build) return false;
    sessionStorage.setItem("reloaded-for", build);
    return true;
  } catch {
    return false; // with no storage there's no telling a second try from the first
  }
}

// What the last visit saw comes back before the first render, so the page shows with it at once (persist.ts), then
// refreshes; a session's messages once the page around them has painted. Not for long: storage that's slow to answer
// (or a Safari whose IndexedDB hangs) would only hold up a page the network can fill as soon. What comes later still
// fills in what hasn't arrived. Not in development, where the code changes under a cache saved by the last version.
const WAIT_MS = 150;
let restored: Promise<unknown> = Promise.resolve();
if (!import.meta.env.DEV) {
  const cache = persister(client, idbStore(), BUILD);
  restored = cache.restore(pageShown).then(cache.keep, () => undefined); // no storage (a private window): no saving
}
void Promise.race([restored, new Promise((wait) => setTimeout(wait, WAIT_MS))]).then(() =>
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  ),
);
