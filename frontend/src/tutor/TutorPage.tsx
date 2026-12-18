import { useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  memo,
  startTransition,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";

import type { Answers, Concept, Conversation, Course, Item, TutorMode } from "../api";
import { RoadmapHost, RoadmapPanel } from "../agent/Cards";
import { Composer, MessageList, sent } from "../agent/Chat";
import {
  conversationQuery,
  forgetConversation,
  useAgent,
  useAsk,
  useConcepts,
  useConversation,
  useConversationModel,
  useConversations,
  useDeleteConversation,
} from "../agent/hooks";
import { modelLabel, ModelSelect, tutorProblem } from "../agent/Models";
import { CanvasLink, CanvasLinkContext } from "../canvas/link";
import {
  canvasQuery,
  LoadedCanvas,
  loadCanvas,
  mayPrefetch,
  noteOpened,
  openedLately,
  roomy,
  savedChanged,
  whenIdle,
  whenQuiet,
} from "../canvas/load";
import { courseStyle } from "../courses";
import { hourFloor, useAllCourses, useCourses, useItems, useMediaQuery, useNow, useTimezone } from "../hooks";
import { Link, navigate } from "../router";
import { ago, DAY, shortDay } from "../time";
import { ArrowDownIcon, ArrowUpIcon, CanvasIcon, PlusIcon, SplitIcon, TrashIcon } from "../ui/icons";
import { DEADLINE_KINDS, isDone } from "../widgets/parts";
import { ConceptMap, STATUS, practiceText } from "./ConceptMap";
import { ReviewQueue, SessionRecap, useTodayKey } from "./Review";
import { scrollChat, scrollToMessage, TurnRail, useChatPosition, useStayAtEnd } from "./Turns";

// Which page an address is for is known before this page's code is in (App.tsx), so it's worked out there.
export { tutorRoute, type TutorRoute } from "../pages";

// The modes a new session offers. Explain and Practice follow Eero Alvar's LearnHarness: a quick probe, a roadmap
// you agree to, then one step at a time; and practice that widens the cues you can recall an idea from.
const MODES: { mode: TutorMode; label: string; blurb: string; placeholder: string }[] = [
  {
    mode: "ask",
    label: "Ask",
    blurb: "Get a direct answer with course references.",
    placeholder: "Where does OSPP explain page tables? What's the difference between a lock and a semaphore?",
  },
  {
    mode: "explain",
    label: "Explain",
    blurb: "Build from what you know, then try a new example.",
    placeholder: "Separation of variables for the heat equation.",
  },
  {
    mode: "practice",
    label: "Practice",
    blurb: "Solve mixed problems with hints on request.",
    placeholder: "Sequences and the ε–N definition of a limit.",
  },
  {
    mode: "quiz",
    label: "Quiz me",
    blurb: "Up to three questions from memory, one at a time.",
    placeholder: "Test me on page replacement policies from last week’s lecture.",
  },
  {
    mode: "review",
    label: "Exam review",
    blurb: "Find gaps and plan practice for the time left.",
    placeholder: "Midterm 1 on Monday. I'm shakiest on proofs with sup and inf.",
  },
];
const LABELS: Record<TutorMode, string> = { ask: "Ask", explain: "Explain", practice: "Practice", review: "Exam review", quiz: "Quiz me" };
const MODE = Object.fromEntries(MODES.map((m) => [m.mode, m])) as Record<TutorMode, (typeof MODES)[number]>;
const modeLabel = (mode: Conversation["mode"]) => LABELS[mode] ?? "Ask";

/**
 * One-tap ways to tell the tutor where you are, so it knows whether to support you or push you
 * (the scaffold/rigor dial in the agent's AGENTS.md). Practice gives hints only when asked, so it has a button.
 */
const example = { label: "Similar example", text: "Show a different worked example, then let me finish this one myself." };
const harder = { label: "Harder one", text: "That was easy. Make the next one harder." };
const wrapUp = { label: "Wrap up", text: "Stop here. Summarize what I did independently, what needed help and one thing to try later." };
const QUICK_REPLIES = [
  { label: "I'm stuck", text: "I'm stuck. Give me the smallest hint that gets me moving." },
  example,
  { label: "Let me try alone", text: "Let me try the next one on my own, then check my answer." },
  harder,
  { label: "Where's this covered?", text: "Where is this covered in the course materials?" },
  wrapUp,
];
const PRACTICE_REPLIES: { label: string; text: string }[] = [
  { label: "Hint", text: "Give me the smallest nudge that points the right way, not the answer." },
  example,
  harder,
  { label: "Another idea", text: "Give me a problem on a different idea." },
  wrapUp,
];
const QUIZ_REPLIES = [PRACTICE_REPLIES[0], example, wrapUp];
const NO_REPLIES: { label: string; text: string }[] = [];
// The same list each time, so a hidden canvas given it doesn't render again (SessionCanvas is memoised).
const quickReplies = (mode: TutorMode) =>
  mode === "ask" ? NO_REPLIES : mode === "quiz" ? QUIZ_REPLIES : mode === "practice" ? PRACTICE_REPLIES : QUICK_REPLIES;

/** The sessions kept mounted, most recent first: `id` comes to the front, and past `max` the oldest go. */
export function keepRecent(recent: number[], id: number | null, max: number): number[] {
  const next = (id === null ? recent : [id, ...recent.filter((x) => x !== id)]).slice(0, max);
  return next.length === recent.length && next.every((x, i) => x === recent[i]) ? recent : next;
}

/**
 * The sessions whose canvases stay mounted, hidden, as you go from `left.from` to `visible`: the one you just
 * left, and any left before that's still `sending`. The rest go at once.
 */
export function leavingAfter(
  left: { from: number | null; leaving: number[] },
  visible: number | null,
  sending: (id: number) => boolean,
): number[] {
  const before = left.leaving.filter((id) => id !== left.from && sending(id));
  return [left.from, ...before].filter((id): id is number => id !== null && id !== visible);
}

/**
 * How many sessions to keep mounted: fewer on a phone, or on a device that says it's short of memory. There each
 * one kept, hidden or not, makes the first visit to another slower (by tens of ms on a mid-range phone), so it's
 * the one you just left that's kept: going back to it is still only showing it.
 */
function useKeep(): number {
  const wide = useMediaQuery("(min-width: 761px)");
  return wide && roomy() ? 6 : 2;
}

/**
 * Tutoring with the agent: a session per topic, kept so you can come back to it. A session can open a canvas
 * (/tutor/<id>/canvas), full screen with its chat beside it, to work problems by hand.
 *
 * The last few sessions you opened stay mounted, each hidden in its own <Activity> but the one you're on, so going
 * back to one shows it as you left it, at once. `active` is false while the board is in front of this page.
 */
export const TutorPage = memo(
  function TutorPage({
    conversationId,
    canvas = false,
    map = null,
    active = true,
  }: {
    conversationId: number | null;
    canvas?: boolean;
    map?: { course: string | null } | null; // the concept map (/tutor/map/<course>)
    active?: boolean;
  }) {
    const onMap = map !== null;
    useEffect(() => {
      document.title = onMap ? "Concept map · School" : "Tutor · School";
      return () => {
        document.title = "School";
      };
    }, [onMap]);
    const page = map ? "map" : conversationId === null ? "new" : "session";
    const sidebar = useRef<HTMLElement>(null);
    const roadmap = useRoadmapPanel(sidebar);
    // The side panel is hidden on narrow screens (styles.css) and under the canvas: there roadmaps open in the chat.
    const wide = useMediaQuery("(min-width: 761px)");
    const host = useMemo(
      () => (wide && page === "session" && !canvas ? { show: roadmap.show } : null),
      [wide, page, canvas, roadmap.show],
    );

    const keep = useKeep();
    const [recent, setRecent] = useState<number[]>([]);
    // One more while you switch, so letting the oldest go (unmounting a whole chat) isn't part of showing the new
    // one: it goes once the page is idle.
    const kept = keepRecent(recent, conversationId, keep + 1);
    if (kept !== recent) setRecent(kept);
    useEffect(() => {
      if (recent.length > keep) return whenIdle(() => setRecent((r) => keepRecent(r, null, keep)));
    }, [recent, keep]);
    const forget = useCallback((id: number) => setRecent((r) => r.filter((x) => x !== id)), []);
    const visible = page === "session" ? conversationId : null;

    // Each kept session's link between its chat and its canvas (canvas/link.ts). Opening the canvas goes to its
    // address without scrolling, so closing it finds the chat where you left it.
    const links = useRef(new Map<number, CanvasLink>());
    const linkFor = (id: number) => {
      let link = links.current.get(id);
      if (!link) {
        link = new CanvasLink(id, () => navigate(`/tutor/${id}/canvas`, { scroll: false }));
        links.current.set(id, link);
      }
      return link;
    };
    useEffect(() => {
      for (const id of links.current.keys()) if (!recent.includes(id)) links.current.delete(id);
    }, [recent]);

    // The canvas of the session you just left goes once the page is idle, not as you switch: taking Excalidraw
    // down is a few tens of ms the switch would wait for. One that's sending (a card's answers with its snapshot)
    // goes once that's done, however many switches later, so the send goes with its picture. They stay hidden till
    // then, beside the sessions like the one on screen (never inside their Activities), and mount nothing new;
    // leaving the page takes them down at once.
    const sending = (id: number) => links.current.get(id)?.getState().busy === true;
    const [left, setLeft] = useState({ from: visible, leaving: [] as number[] });
    if (left.from !== visible) setLeft({ from: visible, leaving: leavingAfter(left, visible, sending) });
    useEffect(() => {
      if (!left.leaving.length) return;
      let cancel = () => {};
      const sweep = () => {
        cancel();
        cancel = whenIdle(() => setLeft((l) => {
          const still = l.leaving.filter(sending);
          return still.length === l.leaving.length ? l : { ...l, leaving: still };
        }));
      };
      // Only a send finishing matters here, not the rest of the link's state (it changes as you draw).
      const stops = left.leaving.map((id) => {
        const link = links.current.get(id);
        let was = link?.getState().busy;
        return link?.subscribe(() => {
          const busy = link.getState().busy;
          if (was && !busy) sweep();
          was = busy;
        });
      });
      sweep();
      return () => {
        cancel();
        for (const stop of stops) stop?.();
      };
    }, [left.leaving]);
    const canvases = [visible, ...left.leaving]
      .filter((id, i): id is number => id !== null && (i === 0 || (id !== visible && kept.includes(id))))
      .sort((a, b) => a - b);

    return (
      <RoadmapHost.Provider value={host}>
        <div className={page === "session" ? "tutor in-session" : page === "map" ? "tutor in-map" : "tutor"}>
          <Sessions sidebar={sidebar} current={conversationId} onMap={onMap} roadmap={roadmap} />
          <section
            className="tutor-main"
            aria-label={page === "map" ? "Concept map" : page === "new" ? "New session" : "Session"}
          >
            {map ? <ConceptMap course={map.course} /> : conversationId === null ? <NewSession /> : null}
            {/* In a steady order, so showing another doesn't move any of them in the page. */}
            {[...kept].sort((a, b) => a - b).map((id) => (
              <Activity key={id} mode={id === visible ? "visible" : "hidden"}>
                <Session
                  id={id}
                  link={linkFor(id)}
                  covered={canvas && id === visible}
                  roadmap={roadmap}
                  onGone={forget}
                />
              </Activity>
            ))}
            {active && canvases.map((id) => (
              <SessionCanvasHost
                key={id}
                id={id}
                link={linkFor(id)}
                shown={canvas && id === visible}
                leaving={id !== visible}
              />
            ))}
          </section>
        </div>
      </RoadmapHost.Provider>
    );
  },
  (a, b) =>
    a.conversationId === b.conversationId &&
    a.canvas === b.canvas &&
    a.active === b.active &&
    !a.map === !b.map &&
    a.map?.course === b.map?.course,
);

const ROADMAP_OPEN = "tutor-roadmap-open";

/**
 * Whether the side panel's roadmap is open. Opening or closing it yourself is remembered for next time (in this
 * browser); `show`, for a roadmap's View in the chat, opens it and brings it into view without being remembered.
 * `sidebar` is this page's own side panel: hidden sessions' roadmaps are in the page too.
 */
function useRoadmapPanel(sidebar: RefObject<HTMLElement | null>) {
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(ROADMAP_OPEN) === "1";
    } catch {
      return false;
    }
  });
  const change = useCallback((next: boolean, remember: boolean) => {
    setOpen(next);
    if (!remember) return;
    try {
      localStorage.setItem(ROADMAP_OPEN, next ? "1" : "0");
    } catch {
      // not remembered
    }
  }, []);
  const show = useCallback(() => {
    setOpen(true);
    requestAnimationFrame(() => {
      const panel = sidebar.current?.querySelector<HTMLElement>(".roadmap-panel");
      if (!panel) return;
      panel.scrollIntoView({ block: "nearest" });
      panel.classList.remove("roadmap-panel-flash");
      void panel.offsetWidth; // restart the flash
      panel.classList.add("roadmap-panel-flash");
    });
  }, [sidebar]);
  // The same object while nothing changes, so the kept sessions it's passed to don't render again for nothing.
  return useMemo(() => ({ open, change, show }), [open, change, show]);
}

type RoadmapPanelState = ReturnType<typeof useRoadmapPanel>;

/** The current session's roadmap, under the concept map link. */
function SessionRoadmap({ id, panel }: { id: number; panel: RoadmapPanelState }) {
  const conv = useConversation(id);
  if (!conv.data) return null;
  return <RoadmapPanel messages={conv.data.messages} open={panel.open} onOpen={panel.change} />;
}

function courseById(courses: Course[] | undefined, id: string | null): Course | null {
  return (id && courses?.find((c) => c.id === id)) || null;
}

const AHEAD = 6; // sessions fetched ahead of a visit, the latest first
const AHEAD_AT_ONCE = 3; // at a time: the server is one process, and a phone's connection is narrow

const Sessions = memo(function Sessions({ sidebar, current, onMap, roadmap }: {
  sidebar: RefObject<HTMLElement | null>;
  current: number | null;
  onMap: boolean;
  roadmap: RoadmapPanelState;
}) {
  const client = useQueryClient();
  const sessions = useConversations();
  const courses = useAllCourses();
  const inQuarter = useCourses();
  const now = useNow(60_000);
  const ids = new Set((inQuarter.data ?? []).map((c) => c.id));
  const list = (sessions.data ?? []).filter((c) => !c.course_id || ids.has(c.course_id) || c.id === current);

  // Once the page is idle and the session on screen is in, fetch the latest few others ahead, so opening one
  // shows it at once. Pointing at one (or tabbing to it, or pressing it) fetches it too. A session already here and
  // fresh isn't fetched again (agent/hooks.ts).
  const fetchAhead = (id: number) => void client.prefetchQuery(conversationQuery(id));
  const ahead = [...list]
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))
    .filter((c) => c.id !== current)
    .slice(0, AHEAD)
    .map((c) => c.id)
    .join(",");
  useEffect(() => {
    if (!ahead || !mayPrefetch()) return;
    const queue = ahead.split(",").map(Number);
    let stopped = false;
    let tries = 0;
    let cancel = () => {};
    const next = () => {
      cancel = whenIdle(() => {
        if (stopped) return;
        const state = current === null ? null : client.getQueryState(conversationQuery(current).queryKey);
        const shown = state?.status !== "pending";
        if (!shown && ++tries < 10) return next();
        const batch = queue.splice(0, AHEAD_AT_ONCE).map((id) => client.prefetchQuery(conversationQuery(id)));
        void Promise.all(batch).then(() => !stopped && queue.length && next());
      });
    };
    next();
    return () => {
      stopped = true;
      cancel();
    };
  }, [ahead, current, client]);

  return (
    <aside ref={sidebar} className="tutor-sessions" aria-label="Sessions">
      <Link
        to="/tutor"
        className={current === null && !onMap ? "pill-button new-session" : "outline-button new-session"}
      >
        <PlusIcon /> New session
      </Link>
      <Link to="/tutor/map" className="text-button map-link" aria-current={onMap ? "page" : undefined}>
        <SplitIcon /> Concept map
      </Link>
      {current !== null && <SessionRoadmap id={current} panel={roadmap} />}
      {list.length > 0 && (
        <ul className="session-list">
          {list.map((c) => {
            const course = courseById(courses.data, c.course_id);
            return (
              <li key={c.id} style={courseStyle(course)}>
                <Link
                  to={`/tutor/${c.id}`}
                  aria-current={c.id === current ? "page" : undefined}
                  onPointerEnter={() => fetchAhead(c.id)}
                  onPointerDown={() => fetchAhead(c.id)}
                  onFocus={() => fetchAhead(c.id)}
                >
                  <span className="session-title">{c.title}</span>
                  <span className="session-sub">
                    {course && <span className="course-code">{course.code}</span>}
                    <span>{modeLabel(c.mode)}</span>
                    {c.canvas_id !== null && <span>Canvas</span>}
                    <span>{ago(now - Date.parse(c.updated_at))}</span>
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      {sessions.isSuccess && list.length === 0 && <p className="quiet">Your sessions will be listed here.</p>}
    </aside>
  );
});

/** Upcoming work a session can be about: open assignments and exams in the next few weeks. */
function useUpcoming(courseId: string | null): Item[] {
  const hour = hourFloor(useNow());
  const query = useItems({ start: new Date(hour - DAY), end: new Date(hour + 28 * DAY), kinds: DEADLINE_KINDS });
  return useMemo(
    () =>
      (query.data ?? [])
        .filter((i) => !isDone(i) && (!courseId || i.course?.id === courseId))
        .sort((a, b) => Number(b.kind === "exam") - Number(a.kind === "exam") || Date.parse(a.at!) - Date.parse(b.at!))
        .slice(0, 6),
    [query.data, courseId],
  );
}

function NewSession() {
  const agent = useAgent();
  const courses = useCourses();
  const tz = useTimezone();
  const ask = useAsk();
  const [courseId, setCourseId] = useState<string | null>(null);
  const [mode, setMode] = useState<TutorMode>("explain");
  const [itemId, setItemId] = useState<number | null>(null);
  const [picked, setPicked] = useState<string | null>(null); // null: the Models menu's tutor pick
  const [ideaIds, setIdeaIds] = useState<number[]>([]); // Practice: ideas from the course's map
  const concepts = useConcepts();
  const upcoming = useUpcoming(courseId);
  const focus = upcoming.find((i) => i.id === itemId) ?? null;
  const model = picked ?? agent.data?.tutor_model ?? null;
  const problem = tutorProblem(agent.data, model);
  const imageProblem = tutorProblem(agent.data, model, true);
  const ideas = (concepts.data ?? []).filter((c) => courseId !== null && c.course_id === courseId);
  const chosen = mode === "practice" ? ideas.filter((c) => ideaIds.includes(c.id)) : [];

  const start = (text: string, photos: string[], done: () => void) =>
    ask.mutate(
      {
        id: null,
        text,
        photos,
        start: {
          courseId: courseId ?? focus?.course?.id ?? null,
          mode,
          itemId: focus?.id ?? null,
          model,
          conceptIds: chosen.map((c) => c.id),
        },
      },
      {
        onSuccess: (c) => {
          done();
          navigate(`/tutor/${c.id}`);
        },
      },
    );

  return (
    <div className="new-session-panel">
      <ReviewQueue course={courseId ?? undefined} model={model} />
      <h2 className="tutor-heading">What do you want to work on?</h2>
      <fieldset className="tutor-field">
        <legend className="field-label">Course</legend>
        <div className="chips">
          <label className="chip">
            <input
              type="radio"
              name="course"
              checked={courseId === null}
              onChange={() => {
                setCourseId(null);
                setItemId(null);
                setIdeaIds([]);
              }}
            />
            Any course
          </label>
          {(courses.data ?? []).map((c) => (
            <label key={c.id} className="chip" style={courseStyle(c)}>
              <input
                type="radio"
                name="course"
                checked={courseId === c.id}
                onChange={() => {
                  setCourseId(c.id);
                  setItemId(null);
                  setIdeaIds([]);
                }}
              />
              {c.code}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className="tutor-field">
        <legend className="field-label">How</legend>
        <div className="modes">
          {MODES.map((m) => (
            <label key={m.mode} className="mode-card">
              <input type="radio" name="mode" checked={mode === m.mode} onChange={() => setMode(m.mode)} />
              <span className="mode-label">{m.label}</span>
              <span className="mode-blurb">{m.blurb}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {mode === "practice" && (
        <IdeaPicker
          courseId={courseId}
          ideas={ideas}
          chosen={ideaIds}
          onChange={setIdeaIds}
          onStart={() => start(practiceText(chosen), [], () => {})}
          busy={ask.isPending || !agent.data || !!problem}
        />
      )}
      {upcoming.length > 0 && (
        <fieldset className="tutor-field">
          <legend className="field-label">About (optional)</legend>
          <div className="chips">
            {upcoming.map((i) => (
              <label key={i.id} className="chip" style={courseStyle(i.course)}>
                <input type="checkbox" checked={itemId === i.id} onChange={() => setItemId(itemId === i.id ? null : i.id)} />
                {!courseId && i.course && <span className="course-code">{i.course.code}</span>} {i.title}
                <span className="chip-when">{shortDay(new Date(i.at!), tz)}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
      {agent.data && model && agent.data.models.length > 1 && (
        <div className="tutor-field tutor-model">
          <span className="field-label">With</span>
          <ModelSelect label="Model for this session" value={model} models={agent.data.models} onChange={setPicked} />
          {agent.data.models.find((m) => m.id === model)?.text_only && (
            <span className="field-help">
              This tutor gets course notes and documents tied to your selection.
              {imageProblem ? " Set up a planner to use photos and the canvas." :
                ` Photos and canvas messages go to ${modelLabel(agent.data.agent_model, agent.data.models)}.`}
            </span>
          )}
        </div>
      )}
      {problem ? (
        <p className="quiet">{problem}</p>
      ) : (
        <Composer
          draftKey="new-session"
          rows={3}
          label="What to work on"
          placeholder={chosen.length ? "Anything to focus on? Or start above." : MODE[mode].placeholder}
          busy={ask.isPending}
          onSend={start}
          photos={!imageProblem}
        />
      )}
      {ask.isError && <p className="problem">{ask.error.message}</p>}
      <p className="field-help tutor-note">
        Share what you&apos;ve tried, even if you&apos;re unsure. Your <Link to="/tutor/map">concept map</Link> shows
        what you did on your own and when to review it.
      </p>
    </div>
  );
}

/** Practice: which ideas from the course's map to work on. Shaky and taught-but-not-shown ones come first. */
function IdeaPicker({
  courseId,
  ideas,
  chosen,
  onChange,
  onStart,
  busy,
}: {
  courseId: string | null;
  ideas: Concept[];
  chosen: number[];
  onChange: (ids: number[]) => void;
  onStart: () => void;
  busy: boolean;
}) {
  const today = useTodayKey();
  if (courseId === null) {
    return <p className="field-help tutor-field">Pick a course to practice ideas from its concept map.</p>;
  }
  if (!ideas.length) {
    return (
      <p className="field-help tutor-field">
        This course&apos;s map is empty so far: say what to practice below, and the ideas it tests go on the map.
      </p>
    );
  }
  const order: Record<string, number> = { shaky: 0, taught: 1, shown: 2 };
  const sorted = [...ideas].sort((a, b) => Number(b.review.due_on <= today) - Number(a.review.due_on <= today) ||
    order[a.status] - order[b.status] || a.id - b.id);
  const weak = sorted.filter((c) => c.status !== "shown").map((c) => c.id);
  const toggle = (id: number) => onChange(chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id]);
  return (
    <fieldset className="tutor-field">
      <legend className="field-label">Ideas from your map</legend>
      <div className="chips idea-chips">
        {sorted.map((c) => (
          <label key={c.id} className={`chip idea-chip idea-${c.status}`} title={STATUS[c.status].help}>
            <input type="checkbox" checked={chosen.includes(c.id)} disabled={chosen.length >= 20 && !chosen.includes(c.id)} onChange={() => toggle(c.id)} />
            <span className="idea-mark" aria-label={STATUS[c.status].label}>
              {STATUS[c.status].mark}
            </span>
            {c.title}
            {c.review.due_on <= today && <span className="map-tag">due</span>}
          </label>
        ))}
      </div>
      <div className="idea-actions">
        {chosen.length >= 20 && <span className="quiet">Up to 20 ideas per practice set.</span>}
        {weak.length > 0 && (
          <button type="button" className="text-button" onClick={() => onChange(weak.slice(0, 8))}>
            Choose the shaky and new ones
          </button>
        )}
        {chosen.length > 0 && (
          <button type="button" className="pill-button" disabled={busy} onClick={onStart}>
            Practice {chosen.length === 1 ? "this idea" : `these ${chosen.length} ideas`}
          </button>
        )}
      </div>
    </fieldset>
  );
}

/**
 * A session: its chat, under its canvas when that's open (`covered`). It stays mounted while you're elsewhere
 * (TutorPage), so it's memoised: a hidden session doesn't render again for what happens on the one you're on.
 */
const Session = memo(function Session({ id, link, covered, roadmap, onGone }: {
  id: number;
  link: CanvasLink;
  covered: boolean;
  roadmap: RoadmapPanelState;
  onGone: (id: number) => void;
}) {
  const client = useQueryClient();
  const conv = useConversation(id, { recheck: true });
  const courses = useAllCourses();
  const remove = useDeleteConversation();

  if (conv.isPending) return <p className="quiet">Loading…</p>;
  if (conv.isError) {
    return (
      <p className="problem">
        This session couldn't be loaded. <Link to="/tutor">Start a new one</Link>.
      </p>
    );
  }
  const c: Conversation = conv.data;
  const course = courseById(courses.data, c.course_id);
  const spent = c.messages.reduce((sum, m) => sum + (m.cost ?? 0), 0);

  const head = (
    <header className="session-head">
      <Link to="/tutor" className="text-button session-back">
        All sessions
      </Link>
      <h2 className="tutor-heading">{c.title}</h2>
      <p className="session-meta">
        {course && <span className="course-code">{course.code}</span>}
        <span>{modeLabel(c.mode)}</span>
        {spent > 0 && <span>${spent.toFixed(2)} so far</span>}
        <button
          type="button"
          className="icon-button"
          aria-label="Delete this session"
          onClick={() => {
            const what = c.canvas_id === null ? "this session" : "this session and its canvas";
            if (!confirm(`Delete ${what}?`)) return;
            remove.mutate(id, {
              onSuccess: () => {
                navigate("/tutor", { replace: true });
                onGone(id);
                forgetConversation(client, id); // the board's Ask may show it too
              },
            });
          }}
        >
          <TrashIcon />
        </button>
      </p>
      <SessionRecap conversation={c} />
      {/* On a phone the sidebar is hidden in a session (styles.css), so its roadmap shows here instead. */}
      <div className="session-roadmap">
        <RoadmapPanel messages={c.messages} open={roadmap.open} onOpen={roadmap.change} />
      </div>
    </header>
  );

  return (
    <CanvasLinkContext.Provider value={link}>
      <article className="session" style={courseStyle(course)}>
        <SessionChat conversation={c} head={head} link={link} covered={covered} loading={conv.isPlaceholderData} />
      </article>
    </CanvasLinkContext.Provider>
  );
});

/**
 * The canvas of the session on screen. It's beside the kept sessions, not inside one, because those are hidden in
 * an <Activity> while you're elsewhere, and Excalidraw must never be hidden that way: it would mount again from the
 * drawing it first loaded, and its autosave would write that over what you drew since. So it mounts only for the
 * session on screen: once you open it (then stays, hidden, while you're back in the chat, so it opens again at
 * once), once the chat needs it live (a send from the chat with a snapshot: link.requestLive), or ahead of time,
 * hidden, when you opened it lately (usePremount). Going to another session unmounts it for real once the page is
 * idle, or once a send from it is done (`leaving` meanwhile: it mounts nothing new), and going to another page at
 * once; that saves the drawing.
 */
function SessionCanvasHost({ id, link, shown, leaving }: {
  id: number;
  link: CanvasLink;
  shown: boolean;
  leaving: boolean;
}) {
  const conv = useConversation(id);
  const courses = useAllCourses();
  const wantMount = () => link.getState().wantMount;
  const wanted = useSyncExternalStore(link.subscribe, wantMount, wantMount);
  const [mounted, setMounted] = useState(false);
  const ahead = usePremount(conv.data, conv.isPlaceholderData || mounted || leaving);
  if ((shown || wanted || ahead) && !mounted && !leaving) setMounted(true);
  const [tries, retry] = useReducer((n: number) => n + 1, 0);
  const Canvas = useCanvasCode(mounted, link, `${shown}:${wanted}:${tries}`);
  const onClose = useCallback(() => navigate(`/tutor/${id}`, { scroll: false }), [id]);
  useEffect(() => {
    if (shown) noteOpened(id);
  }, [shown, id]);

  const dialog = (message: ReactNode) => (
    <div className="session-canvas" role="dialog" aria-modal="true" aria-label="Canvas">
      {message}
    </div>
  );
  const opening = shown ? dialog(<p className="quiet canvas-message">Opening the canvas…</p>) : null;
  const c = conv.data;
  if (Canvas instanceof Error) {
    return shown ? dialog(
      <p className="problem canvas-message">
        {Canvas.message}{" "}
        <button type="button" className="text-button" onClick={retry}>
          Try again
        </button>{" "}
        <button type="button" className="text-button" onClick={onClose}>
          Back to the chat
        </button>
      </p>,
    ) : null;
  }
  if (!Canvas || !c) return opening;
  return (
    <CanvasLinkContext.Provider value={link}>
      <div style={{ display: "contents", ...courseStyle(courseById(courses.data, c.course_id)) }}>
        {/* Nothing in it waits, but if something ever did, it's the canvas that waits, not the whole page. */}
        <Suspense fallback={opening}>
          <Canvas
            conversationId={id}
            hidden={!shown}
            title={c.title}
            quickReplies={quickReplies(c.mode)}
            placeholder={placeholder(c.mode)}
            onClose={onClose}
          />
        </Suspense>
      </div>
    </CanvasLinkContext.Provider>
  );
}

const CANT_LOAD = "The canvas couldn't load. Check your connection, then try again.";

/**
 * The canvas's code, once `wanted`: the component when it's in, null while it comes, or why it couldn't come (the
 * link hears it too, so a send waiting for the canvas does). It's waited for here rather than in a <Suspense>:
 * React holds back what a fallback gives way to until 300 ms after the fallback showed, so a canvas whose code
 * came a moment after you opened it would wait for nothing. A new `attempt` (opening it, a send that needs it,
 * Try again) tries again after a failure.
 */
function useCanvasCode(wanted: boolean, link: CanvasLink, attempt: string) {
  const [, arrived] = useReducer((n: number) => n + 1, 0);
  const [problem, setProblem] = useState<Error | null>(null);
  useEffect(() => {
    if (!wanted || LoadedCanvas) return;
    let live = true;
    setProblem(null);
    loadCanvas().then(
      () => live && arrived(),
      () => {
        if (!live) return;
        const why = new Error(CANT_LOAD);
        setProblem(why);
        link.fail(why);
      },
    );
    return () => {
      live = false;
    };
  }, [wanted, link, attempt]);
  return wanted ? (LoadedCanvas ?? problem) : null;
}

/**
 * Whether to mount the session's canvas ahead of time, hidden, so opening it is only showing it: when it was opened
 * in this browser lately, on a wide screen and a device with memory to spare, unless the connection asks to save
 * data. Not while `waiting` (the chat isn't up yet, or the canvas is mounted already). It waits for the canvas's
 * code and drawing (useWarmCanvas fetches them too) and for a pause in your typing and scrolling, and it mounts in
 * a transition, so whatever you do meanwhile goes first.
 */
function usePremount(c: Conversation | undefined, waiting: boolean): boolean {
  const client = useQueryClient();
  const wide = useMediaQuery("(min-width: 761px)");
  const [ahead, setAhead] = useState(false);
  const id = c?.id;
  const may = wide && !waiting && !ahead && !!c && c.canvas_id !== null;
  useEffect(() => {
    if (!may || id === undefined || !roomy() || !mayPrefetch() || !openedLately(id)) return;
    let live = true;
    const query = canvasQuery(id);
    let cancel = whenIdle(() => {
      void Promise.all([loadCanvas(), client.prefetchQuery(query)]).then(() => {
        if (!live || !client.getQueryData(query.queryKey)) return;
        cancel = whenQuiet(() => startTransition(() => setAhead(true)));
      }, () => undefined); // opening it tries again
    });
    return () => {
      live = false;
      cancel();
    };
  }, [may, id, client]);
  return ahead;
}

/**
 * Gets a session's canvas ready before it's opened: its code, and its drawing when it has one (a session without
 * one would make it, so that waits for the open). Then whether the saved drawing holds work not yet sent to the
 * tutor, for the chat's cards (link.changed).
 */
function useWarmCanvas(c: Conversation, link: CanvasLink): () => void {
  const client = useQueryClient();
  const { id, canvas_id: made } = c;
  return useCallback(() => {
    loadCanvas().catch(() => undefined); // opening it tries again
    if (made === null) return;
    const query = canvasQuery(id);
    void client.prefetchQuery(query).then(() => {
      const saved = client.getQueryData(query.queryKey);
      if (saved && !link.getState().live) link.setChanged(savedChanged(saved));
    });
  }, [client, id, made, link]);
}

const placeholder = (mode: TutorMode) =>
  mode === "quiz" ? "Your answer…" : mode === "practice" ? "Reply, or ask for a hint…" : "Reply or ask a follow-up…";

/** Which model the session talks to. Switching hands the new one the conversation so far. */
function SessionModel({ conversation: c, loading }: { conversation: Conversation; loading: boolean }) {
  const agent = useAgent();
  const switchTo = useConversationModel(c.id);
  const models = agent.data?.models ?? [];
  const current = c.model ?? agent.data?.tutor_model;
  if (!current || models.length < 2) return current ? <span>{modelLabel(current, models)}</span> : null;
  const textOnly = models.find((m) => m.id === current)?.text_only;
  return (
    <span
      className="session-model"
      title={
        textOnly
          ? `Text only: photos and the canvas go to ${modelLabel(agent.data?.agent_model, models)}`
          : "The model this session talks to. Switching tells it what was said so far."
      }
    >
      <ModelSelect
        className="session-model-select"
        label="Model for this session"
        value={current}
        models={models}
        disabled={loading || switchTo.isPending || c.messages.at(-1)?.status === "running"}
        onChange={(model) => switchTo.mutate(model)}
      />
      {switchTo.isError && <span className="problem">{switchTo.error.message}</span>}
    </span>
  );
}

const JUMP_WAIT_MS = 2_000; // for a turn to show up in the chat,
const JUMP_MAX_MS = 15_000; // or this long while the chat is still filling in its earlier messages

/**
 * A session's chat: the session's `head` and its messages, which scroll (in a box of their own on a wide screen,
 * so the page's tabs stay put), with the rail of your turns beside them; and under them the reply box, with a row
 * for the session's model, the quick replies and, on a phone, a way back to the top.
 *
 * Under the open canvas it's `covered`: kept as it is, but not laid out, and nothing in it follows the messages
 * until it shows again. `loading`: only the session's entry in the list is here so far, not its messages.
 */
export function SessionChat({ conversation: c, head, link, covered, loading }: {
  conversation: Conversation;
  head: ReactNode;
  link: CanvasLink;
  covered: boolean;
  loading: boolean;
}) {
  const agent = useAgent();
  const ask = useAsk();
  const id = c.id;
  const answering = c.messages.at(-1)?.status === "running";
  const problem = tutorProblem(agent.data, c.model);
  const imageProblem = tutorProblem(agent.data, c.model, true);
  const scroller = useRef<HTMLDivElement>(null);
  const count = c.messages.length;
  const seen = useRef(0);
  const following = !covered && !loading;
  const [leaveEnd, atEnd, land] = useStayAtEnd(scroller, following, answering);

  // Open at the latest message, then follow new ones as they arrive: to the end, or to the start of a reply too
  // long to show whole from there (one sent from the canvas, say). Under the canvas, or hidden while you're
  // elsewhere, it waits; as it shows again, before that's painted, it goes to any that came in meanwhile, or back
  // to the end if you were there; otherwise the chat is where you left it. A page opened on the canvas counts what
  // it found as seen, so a reply that comes in before the chat first shows is new to it too.
  useLayoutEffect(() => {
    if (covered) {
      if (!seen.current) seen.current = count;
      return;
    }
    if (count > seen.current && seen.current > 0) land(true);
    else if (count > seen.current || atEnd.current) scrollChat(scroller.current, "bottom");
    seen.current = count;
  }, [count, covered, atEnd, land]);

  const turns = useMemo(() => c.messages.filter((m) => m.role === "user"), [c.messages]);
  const where = useChatPosition(scroller, turns.map((m) => m.id), `${count}:${c.messages.at(-1)?.status}`, following);
  // A long chat fills in its earlier messages just after it opens (Chat.tsx): a turn not there yet is waited for,
  // however long that takes on a slow phone. A later pick takes over.
  const jumps = useRef(0);
  const jump = useCallback((turn: number) => {
    const asked = performance.now();
    const mine = ++jumps.current;
    const go = () => {
      if (jumps.current !== mine) return;
      const box = scroller.current;
      const message = box?.querySelector(`[data-message="${turn}"]`);
      const waited = performance.now() - asked;
      if (message) {
        leaveEnd();
        scrollToMessage(box, message);
      } else if (waited < JUMP_WAIT_MS || (waited < JUMP_MAX_MS && box?.querySelector("ol[data-filling]"))) {
        requestAnimationFrame(go);
      }
    };
    go();
  }, [leaveEnd]);

  // While the canvas sends (a card's answers going up with its snapshot), nothing else goes: a message sent then
  // would get the tutor going first, and the card's answers would be refused. Only `busy`, so your drawing doesn't
  // render the covered chat again.
  const linkBusy = useSyncExternalStore(link.subscribe, () => link.getState().busy, () => link.getState().busy);
  // The placeholder can't tell whether an answer is running, so nothing is sent until the messages are in.
  const busy = loading || answering || ask.isPending || linkBusy;
  // The same asker from render to render, so the messages don't render again for nothing.
  const { mutateAsync } = ask;
  const asking = busy || !!problem;
  const asker = useMemo(() => {
    const again = (text: string, answers?: Answers) => sent(mutateAsync({ id, text, answers }));
    return { ask: again, busy: asking };
  }, [mutateAsync, id, asking]);

  // The canvas's code and drawing, fetched once the chat has shown and the page is idle, and again as you reach
  // for its button; so opening it is only showing it.
  const warm = useWarmCanvas(c, link);
  useEffect(() => {
    if (loading || !mayPrefetch()) return;
    return whenIdle(warm);
  }, [loading, warm]);

  return (
    <>
      <div className="session-body" data-covered={covered || undefined}>
        <div className="session-scroll" ref={scroller}>
          {head}
          {loading ? (
            <p className="quiet">Loading the messages…</p>
          ) : (
            <MessageList messages={c.messages} model={c.model} ask={asker} />
          )}
        </div>
        {where.long && <TurnRail turns={turns} active={where.active} onJump={jump} />}
      </div>
      <div className="session-composer" data-covered={covered || undefined}>
        {where.away && (
          <button
            type="button"
            className="jump-latest"
            aria-label="Jump to the latest message"
            title="Jump to the latest message"
            onClick={() => scrollChat(scroller.current, "bottom", true)}
          >
            <ArrowDownIcon />
          </button>
        )}
        {problem ? (
          <p className="quiet">{problem}</p>
        ) : (
          <Composer
            draftKey={`conversation:${id}`}
            placeholder={placeholder(c.mode)}
            label={c.mode === "quiz" ? "Your answer" : "Your reply"}
            busy={busy}
            onSend={(text, photos, done) => ask.mutate({ id, text, photos }, { onSuccess: done })}
            photos={!imageProblem}
            tools={
              <button
                type="button"
                className="icon-button composer-photo"
                aria-label="Open the canvas"
                title="Work it by hand on a canvas: the tutor sees your work and writes notes on it"
                onPointerEnter={warm}
                onPointerDown={warm}
                onFocus={warm}
                onClick={() => link.openCanvas()}
              >
                <CanvasIcon />
              </button>
            }
          />
        )}
        {ask.isError && <p className="problem">{ask.error.message}</p>}
        <div className="session-foot">
          <SessionModel conversation={c} loading={loading} />
          <button
            type="button"
            className="text-button to-top"
            title="Back to the top of the page"
            onClick={() => {
              leaveEnd();
              scrollChat(scroller.current, "top", true);
            }}
          >
            <ArrowUpIcon /> Top
          </button>
          {!problem && c.mode !== "ask" && !answering && !loading && (
            <div className="quick-replies" role="group" aria-label="Quick replies">
              {quickReplies(c.mode).map((q) => (
                <button
                  key={q.label}
                  type="button"
                  className="chip"
                  disabled={busy}
                  onClick={() => ask.mutate({ id, text: q.text })}
                >
                  {q.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
