import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Activity, useEffect, useLayoutEffect, useState, type ReactNode } from "react";

import { api } from "./api";
import { mayPrefetch, whenIdle } from "./canvas/load";
import { Header, type Page } from "./Header";
import { boardQuery, coursesQuery, gradesQuery } from "./hooks";
import { LoginNotice } from "./Logins";
import { Board, TutorPage, tutorRoute } from "./pages";
import { Retry, WhenLoaded } from "./preloadable";
import { QuarterProvider, useQuarter } from "./quarter";
import { takePendingScroll, usePath } from "./router";
import { DemoNotice } from "./Setup";

// The page you opened: its code starts coming now, alongside the first render, not once that's done.
if (typeof window !== "undefined") void (tutorRoute(window.location.pathname) ? TutorPage : Board).preload();

// Data stays good for half a minute (a page or session you go back to shows without asking again) and is kept for
// half an hour after nothing shows it. Queries that change faster say so themselves (a running answer polls).
// main.tsx fills it from the last visit's before the first render (persist.ts).
export const client = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true, staleTime: 30_000, gcTime: 30 * 60_000 } },
});

let painted = () => {};
/** Once the first page has painted: what can wait for it does (a restored session's messages, persist.ts). */
export const pageShown = new Promise<void>((resolve) => (painted = resolve));

/**
 * Both pages stay mounted once you've been to them, the one you're not on hidden (React's <Activity>: its effects
 * and polling stop, its place and state stay), so going back to one is only showing it again. The Tutor page
 * keeps showing where you were on it, and its tab goes back there.
 */
export function App() {
  const [editing, setEditing] = useState(false);
  const path = usePath();
  const route = tutorRoute(path);
  const page: Page = route ? "tutor" : "board";
  const [tutorPath, setTutorPath] = useState(route ? path : "/tutor");
  if (route && tutorPath !== path) setTutorPath(path);
  const [seen, setSeen] = useState(() => ({ board: page === "board", tutor: page === "tutor" }));
  if (!seen[page]) setSeen({ ...seen, [page]: true });
  // Leaving the Tutor page takes one more commit, before the paint: first the page lets go of a session's canvas
  // (`active`), then it's hidden. Excalidraw must never be hidden inside an <Activity>, which would run its unmount
  // and later remount it from the drawing it first loaded, losing what you drew since.
  const [front, setFront] = useState(page);
  const shown: Page = page === "board" && front === "tutor" ? "tutor" : page;
  useLayoutEffect(() => {
    if (front !== page) setFront(page);
  }, [front, page]);
  const last = tutorRoute(tutorPath)!;

  return (
    <QueryClientProvider client={client}>
      <QuarterProvider>
        <Header page={page} tutorPath={tutorPath} editing={editing} onToggleEditing={() => setEditing(!editing)} />
        <DemoNotice />
        <QuarterNotice />
        <LoginNotice />
        <ScrollPlace path={path} shown={shown} ready={shown === page} />
        {seen.tutor && (
          <Activity mode={shown === "tutor" ? "visible" : "hidden"}>
            <PageCode code={TutorPage} other={Board} data={seen.board ? undefined : warmBoard}>
              <TutorPage
                conversationId={last.conversationId}
                canvas={last.canvas}
                map={last.map}
                active={page === "tutor"}
              />
            </PageCode>
          </Activity>
        )}
        {seen.board && (
          <Activity mode={shown === "board" ? "visible" : "hidden"}>
            <PageCode code={Board} other={TutorPage}>
              <Board editing={editing} />
            </PageCode>
          </Activity>
        )}
      </QuarterProvider>
    </QueryClientProvider>
  );
}

interface Code {
  preload(): Promise<unknown>;
  settled(): boolean;
}

type Fetch = (selected: string | null, isCurrent: boolean) => void;

/**
 * A page whose code may still be coming (pages.ts): nothing in its place until it has (the header is there
 * already), and a way to try again if it can't come. Once the page is up and its data is in (nothing being
 * fetched), and the browser is idle, the `other` page's code comes too, and what `data` fetches for it, so going
 * there the first time doesn't wait for them; not on a connection that asks to save data, where the tabs fetch the
 * code when you point at them.
 */
function PageCode({ code, other, data, children }: { code: Code; other: Code; data?: Fetch; children: ReactNode }) {
  return (
    <Retry retry={code.preload}>
      <WhenLoaded code={code}>
        {children}
        <FirstPaint />
        <Warm code={other} data={data} />
      </WhenLoaded>
    </Retry>
  );
}

// Settles pageShown: an effect runs once the page is in the document.
function FirstPaint() {
  useEffect(() => {
    requestAnimationFrame(() => setTimeout(painted)); // after the frame that shows it
  }, []);
  return null;
}

// Rendered after the page, so its effect runs after the page's own, which start the page's fetches. Picking
// another quarter fetches the other page's data for that one.
function Warm({ code, data }: { code: Code; data?: Fetch }) {
  const { selected, isCurrent } = useQuarter();
  useEffect(() => {
    if (!mayPrefetch()) return;
    const queries = client.getQueryCache();
    let cancel: (() => void) | null = null;
    const settled = () => {
      if (cancel || client.isFetching()) return;
      stop();
      cancel = whenIdle(() => {
        void code.preload();
        data?.(selected, isCurrent);
      });
    };
    const stop = queries.subscribe(settled);
    settled();
    return () => {
      stop();
      cancel?.();
    };
  }, [code, data, selected, isCurrent]);
  return null;
}

/**
 * The Board's data that doesn't hang on its widgets' settings, for its first showing: its layout, so the widgets
 * start fetching (items) the moment it shows, and the widgets' other lists, which show at once. Data the Tutor page
 * has fresh isn't asked again. Keys as the Board's own hooks (hooks.ts; agent/hooks.ts: useTodayPlan, useLibrary).
 */
const warmBoard: Fetch = (selected, isCurrent) => {
  void client.prefetchQuery(boardQuery());
  void client.prefetchQuery({ queryKey: ["plan", "today"], queryFn: api.todayPlan });
  void client.prefetchQuery({ queryKey: ["library"], queryFn: api.library });
  if (selected === null) return; // no quarter list: the Board waits for it too
  void client.prefetchQuery(gradesQuery(selected));
  void client.prefetchQuery(coursesQuery(isCurrent, selected));
};

/**
 * Lays out the page in front, and puts its scroll where navigate() asked once the new page is in front. Rendered
 * before the pages, so its layout effects run before theirs: a chat that opens at its end scrolls there after this,
 * and in the box styles.css gives it by data-page, not before.
 */
function ScrollPlace({ path, shown, ready }: { path: string; shown: Page; ready: boolean }) {
  useLayoutEffect(() => {
    document.documentElement.dataset.page = shown;
    closeUnseen();
  }, [shown]);
  useLayoutEffect(() => {
    if (!ready) return;
    const y = takePendingScroll();
    if (y !== null) window.scrollTo(0, y);
  }, [path, ready]);
  return null;
}

const POPOVERS = typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype;

/**
 * Closes the dialogs and popovers left open on the page just hidden. They'd stay in the top layer, unseen under its
 * display: none (Activity has hidden it by now): a modal dialog makes the whole app inert, and a full-screen
 * diagram keeps the page from scrolling. Each one's close event lets its page take it down as usual.
 */
function closeUnseen() {
  for (const el of document.querySelectorAll<HTMLElement>(POPOVERS ? "dialog[open], :popover-open" : "dialog[open]")) {
    if (el.getClientRects().length) continue; // on the page in front
    if (el instanceof HTMLDialogElement) el.close();
    else el.hidePopover();
  }
}

/** Says so when you're looking at a quarter other than the current one, with a way back. */
function QuarterNotice() {
  const { selected, current, quarters, isCurrent, select } = useQuarter();
  if (isCurrent || !selected || !current) return null;
  const index = (code: string) => quarters.findIndex((q) => q.code === code); // newest first
  const name = (code: string) => quarters[index(code)]?.name ?? code;
  return (
    <p className="quarter-notice" role="status">
      <span>
        You're looking at <b>{name(selected)}</b>.{" "}
        {index(selected) > index(current)
          ? "Its deadlines are over, so the schedule widgets and today's plan are about now. Grades, courses and the library show how it went."
          : "It hasn't started yet; its courses and deadlines appear as Canvas and Gradescope publish them."}
      </span>
      <button type="button" className="text-button" onClick={() => select(current)}>
        Back to {name(current)}
      </button>
    </p>
  );
}
