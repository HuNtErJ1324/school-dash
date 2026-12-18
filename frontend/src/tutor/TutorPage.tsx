import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";

import type { Concept, Conversation, Course, Item, TutorMode } from "../api";
import { Composer, MessageList, sent } from "../agent/Chat";
import {
  useAgent,
  useAsk,
  useConcepts,
  useConversation,
  useConversationModel,
  useConversations,
  useDeleteConversation,
} from "../agent/hooks";
import { modelLabel, ModelSelect, tutorProblem } from "../agent/Models";
import { courseStyle } from "../courses";
import { hourFloor, useAllCourses, useCourses, useItems, useNow, useTimezone } from "../hooks";
import { Link, navigate } from "../router";
import { ago, DAY, shortDay } from "../time";
import { CanvasIcon, PlusIcon, SplitIcon, TrashIcon } from "../ui/icons";
import { DEADLINE_KINDS, isDone } from "../widgets/parts";
import { ConceptMap, STATUS, practiceText } from "./ConceptMap";
import { ReviewQueue, SessionRecap, useTodayKey } from "./Review";

// A session's canvas brings Excalidraw (a few MB), so it loads only when you open one.
const SessionCanvas = lazy(() => import("../canvas/SessionCanvas"));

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
const quickReplies = (mode: TutorMode) =>
  mode === "ask" ? [] : mode === "quiz" ? [PRACTICE_REPLIES[0], example, wrapUp] :
    mode === "practice" ? PRACTICE_REPLIES : QUICK_REPLIES;

/**
 * Tutoring with the agent: a session per topic, kept so you can come back to it. A session can open a canvas
 * (/tutor/<id>/canvas), full screen with its chat beside it, to work problems by hand.
 */
export function TutorPage({
  conversationId,
  canvas = false,
  map = null,
}: {
  conversationId: number | null;
  canvas?: boolean;
  map?: { course: string | null } | null; // the concept map (/tutor/map/<course>)
}) {
  useEffect(() => {
    document.title = map ? "Concept map · School" : "Tutor · School";
    return () => {
      document.title = "School";
    };
  }, [map]);
  const page = map ? "map" : conversationId === null ? "new" : "session";
  return (
    <div className={page === "session" ? "tutor in-session" : page === "map" ? "tutor in-map" : "tutor"}>
      <Sessions current={conversationId} onMap={page === "map"} />
      <section
        className="tutor-main"
        aria-label={page === "map" ? "Concept map" : page === "new" ? "New session" : "Session"}
      >
        {map ? (
          <ConceptMap course={map.course} />
        ) : conversationId === null ? (
          <NewSession />
        ) : (
          <Session key={conversationId} id={conversationId} canvas={canvas} />
        )}
      </section>
    </div>
  );
}

function courseById(courses: Course[] | undefined, id: string | null): Course | null {
  return (id && courses?.find((c) => c.id === id)) || null;
}

function Sessions({ current, onMap }: { current: number | null; onMap: boolean }) {
  const sessions = useConversations();
  const courses = useAllCourses();
  const inQuarter = useCourses();
  const now = useNow(60_000);
  const ids = new Set((inQuarter.data ?? []).map((c) => c.id));
  const list = (sessions.data ?? []).filter((c) => !c.course_id || ids.has(c.course_id) || c.id === current);
  return (
    <aside className="tutor-sessions" aria-label="Sessions">
      <Link
        to="/tutor"
        className={current === null && !onMap ? "pill-button new-session" : "outline-button new-session"}
      >
        <PlusIcon /> New session
      </Link>
      <Link to="/tutor/map" className="text-button map-link" aria-current={onMap ? "page" : undefined}>
        <SplitIcon /> Concept map
      </Link>
      {list.length > 0 && (
        <ul className="session-list">
          {list.map((c) => {
            const course = courseById(courses.data, c.course_id);
            return (
              <li key={c.id} style={courseStyle(course)}>
                <Link to={`/tutor/${c.id}`} aria-current={c.id === current ? "page" : undefined}>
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
}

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

function Session({ id, canvas }: { id: number; canvas: boolean }) {
  const conv = useConversation(id);
  const courses = useAllCourses();
  const remove = useDeleteConversation();
  const end = useRef<HTMLDivElement>(null);
  const count = conv.data?.messages.length ?? 0;
  const seen = useRef(0);

  // Open at the latest message, then follow new ones as they arrive (and come back to it from the canvas).
  useEffect(() => {
    if (!canvas && count > seen.current) end.current?.scrollIntoView({ block: seen.current === 0 ? "end" : "nearest" });
    seen.current = canvas ? 0 : count;
  }, [count, canvas]);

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

  return (
    <article className="session" style={courseStyle(course)}>
      <header className="session-head">
        <Link to="/tutor" className="text-button session-back">
          All sessions
        </Link>
        <h2 className="tutor-heading">{c.title}</h2>
        <p className="session-meta">
          {course && <span className="course-code">{course.code}</span>}
          <span>{modeLabel(c.mode)}</span>
          <SessionModel conversation={c} />
          {spent > 0 && <span>${spent.toFixed(2)} so far</span>}
          <button
            type="button"
            className="icon-button"
            aria-label="Delete this session"
            onClick={() => {
              const what = c.canvas_id === null ? "this session" : "this session and its canvas";
              if (confirm(`Delete ${what}?`)) remove.mutate(id, { onSuccess: () => navigate("/tutor", { replace: true }) });
            }}
          >
            <TrashIcon />
          </button>
        </p>
        <SessionRecap conversation={c} />
      </header>
      {canvas ? (
        <Suspense fallback={<p className="quiet">Opening the canvas…</p>}>
          <SessionCanvas
            conversationId={id}
            title={c.title}
            quickReplies={quickReplies(c.mode)}
            placeholder={placeholder(c.mode)}
            onClose={() => navigate(`/tutor/${id}`)}
          />
        </Suspense>
      ) : (
        <SessionChat conversation={c} />
      )}
      {/* Below the reply box, so scrolling to it shows the whole last message above the pinned box. */}
      <div ref={end} />
    </article>
  );
}

const placeholder = (mode: TutorMode) =>
  mode === "quiz" ? "Your answer…" : mode === "practice" ? "Reply, or ask for a hint…" : "Reply or ask a follow-up…";

/** Which model the session talks to. Switching hands the new one the conversation so far. */
function SessionModel({ conversation: c }: { conversation: Conversation }) {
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
        disabled={switchTo.isPending || c.messages.at(-1)?.status === "running"}
        onChange={(model) => switchTo.mutate(model)}
      />
      {switchTo.isError && <span className="problem">{switchTo.error.message}</span>}
    </span>
  );
}

/** A session's chat, when its canvas isn't open. */
function SessionChat({ conversation: c }: { conversation: Conversation }) {
  const agent = useAgent();
  const ask = useAsk();
  const id = c.id;
  const answering = c.messages.at(-1)?.status === "running";
  const problem = tutorProblem(agent.data, c.model);
  const imageProblem = tutorProblem(agent.data, c.model, true);
  return (
    <>
      <MessageList
        messages={c.messages}
        model={c.model}
        ask={{ ask: (text, answers) => sent(ask.mutateAsync({ id, text, answers })), busy: answering || ask.isPending || !!problem }}
      />
      <div className="session-composer">
        {problem ? (
          <p className="quiet">{problem}</p>
        ) : (
          <>
            {c.mode !== "ask" && !answering && (
              <div className="quick-replies" aria-label="Quick replies">
                {quickReplies(c.mode).map((q) => (
                  <button
                    key={q.label}
                    type="button"
                    className="chip"
                    disabled={ask.isPending}
                    onClick={() => ask.mutate({ id, text: q.text })}
                  >
                    {q.label}
                  </button>
                ))}
              </div>
            )}
            <Composer
              draftKey={`conversation:${id}`}
              placeholder={placeholder(c.mode)}
              label={c.mode === "quiz" ? "Your answer" : "Your reply"}
              busy={answering || ask.isPending}
              onSend={(text, photos, done) => ask.mutate({ id, text, photos }, { onSuccess: done })}
              photos={!imageProblem}
              tools={
                <button
                  type="button"
                  className="icon-button composer-photo"
                  aria-label="Open the canvas"
                  title="Work it by hand on a canvas: the tutor sees your work and writes notes on it"
                  onClick={() => navigate(`/tutor/${id}/canvas`)}
                >
                  <CanvasIcon />
                </button>
              }
            />
          </>
        )}
        {ask.isError && <p className="problem">{ask.error.message}</p>}
      </div>
    </>
  );
}
