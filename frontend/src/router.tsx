import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from "react";

// Two pages (the board at /, tutoring at /tutor) don't need a router library: the path is the state.
// The server answers page addresses with index.html (backend/app/main.py: WebApp).

const CHANGE = "pathchange";

function subscribe(onChange: () => void): () => void {
  window.addEventListener("popstate", onChange);
  window.addEventListener(CHANGE, onChange);
  return () => {
    window.removeEventListener("popstate", onChange);
    window.removeEventListener(CHANGE, onChange);
  };
}

export function usePath(): string {
  return useSyncExternalStore(subscribe, () => window.location.pathname);
}

// Both pages stay mounted (App.tsx), so going back to one can put the page's scroll back where you left it: the
// board's place, or on a phone, where you were in a chat. The scroll is set once the new page has rendered
// (App's layout effect, through takePendingScroll), not here, since before that the page isn't there to scroll.
const scrolls = new Map<string, number>(); // the page's scroll by path, when you last left it
let pending: number | null = null;
let at = "/"; // the path of the page on screen: when popstate leaves it, the address is already the next page's

if (typeof window !== "undefined") {
  at = window.location?.pathname ?? at;
  window.addEventListener("popstate", () => {
    // Back or Forward leaves a page too. The browser puts back the next page's scroll only after this, so scrollY
    // is still the place on the page you left.
    scrolls.set(at, window.scrollY);
    at = window.location.pathname;
    pending = scrolls.get(at) ?? null; // null: the browser's own restoring stands
  });
}

/**
 * Go to `to` within the app. The page scrolls to where you left it last time, or to the top the first time;
 * `scroll: false` leaves it where it is (opening and closing a session's canvas, which covers the page).
 */
export function navigate(to: string, { replace = false, scroll = true } = {}): void {
  if (to === window.location.pathname) return;
  scrolls.set(window.location.pathname, window.scrollY);
  at = to;
  pending = scroll ? (scrolls.get(to) ?? 0) : null;
  if (replace) window.history.replaceState(null, "", to);
  else window.history.pushState(null, "", to);
  window.dispatchEvent(new Event(CHANGE));
}

/** Where the page should scroll to now that the new path has rendered, once; null to leave it. */
export function takePendingScroll(): number | null {
  const y = pending;
  pending = null;
  return y;
}

/** A link within the app: changes the page without reloading. New-tab clicks work as usual. */
export function Link({ to, onClick, ...props }: { to: string } & AnchorHTMLAttributes<HTMLAnchorElement>) {
  const go = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
  return <a href={to} onClick={go} {...props} />;
}
