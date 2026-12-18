import type { Concept, Conversation, ConversationStart } from "../api";
import { useAgent, useAsk, useConcepts } from "../agent/hooks";
import { tutorProblem } from "../agent/Models";
import { courseStyle } from "../courses";
import { useCourses, useNow, useTimezone } from "../hooks";
import { Link, navigate } from "../router";
import { dayKey, keyParts } from "../time";

const reasons = {
  confident_miss: "Recheck a confident miss",
  retry: "Try a fresh problem",
  assisted: "Try without a hint",
  first_check: "First independent check",
  recall: "Recall after a break",
};

export function useTodayKey() {
  return dayKey(new Date(useNow(60_000)), useTimezone());
}

export function ReviewDate({ idea }: { idea: Concept }) {
  const today = useTodayKey();
  const { due_on, reason } = idea.review;
  return (
    <p className="review-date">
      <time dateTime={due_on}>{due_on <= today ? "Due for review" : `Review ${keyParts(due_on).long}`}</time>
      {" · "}{reasons[reason]}
    </p>
  );
}

/** Count each idea once, by its latest judged attempt in this session. */
export function SessionRecap({ conversation }: { conversation: Conversation }) {
  const concepts = useConcepts();
  const start = Date.parse(conversation.created_at);
  let alone = 0, helped = 0, missed = 0;
  for (const idea of concepts.data ?? []) {
    if (idea.course_id !== conversation.course_id) continue;
    const last = idea.evidence.findLast((e) =>
      e.session === conversation.id && e.correct !== null && e.at && Date.parse(e.at) >= start);
    if (!last) continue;
    if (!last.correct) missed++;
    else if (last.independent === true) alone++;
    else if (last.independent === false) helped++;
  }
  if (!alone && !helped && !missed) return null;
  const recap = [
    alone && `${alone} right on your own`,
    helped && `${helped} right with help`,
    missed && `${missed} to revisit`,
  ].filter(Boolean).join(" · ");
  return (
    <p className="session-meta" aria-live="polite">
      <Link to={`/tutor/map/${conversation.course_id ?? "general"}`}>Concept map</Link>
      <span>Ideas this session · {recap}</span>
    </p>
  );
}

/** Keep target claims out of the visible chat until the student has tried. */
export function QuickCheck({ start, text, label = "Quiz me", className = "text-button" }: {
  start: ConversationStart;
  text: string;
  label?: string;
  className?: string;
}) {
  const agent = useAgent();
  const ask = useAsk();
  const problem = tutorProblem(agent.data, start.model);
  if (!agent.data?.enabled) return null;
  return (
    <span className="quick-check">
      <button
        type="button"
        className={className}
        disabled={ask.isPending || !!problem}
        title={problem ?? text}
        onClick={() => ask.mutate(
          { id: null, text, start: { ...start, mode: "quiz" } },
          { onSuccess: (c) => navigate(`/tutor/${c.id}`) },
        )}
      >
        {ask.isPending ? "Starting…" : label}
      </button>
      {ask.isError && <span className="problem" role="alert">{ask.error.message}</span>}
    </span>
  );
}

/** A short set from one course. The default view includes this quarter and the general map. */
export function ReviewQueue({ course, model, compact = false }: {
  course?: string | null;
  model?: string | null;
  compact?: boolean;
}) {
  const concepts = useConcepts();
  const courses = useCourses();
  const agent = useAgent();
  const today = useTodayKey();
  const byId = new Map(courses.data?.map((c) => [c.id, c]));
  const due = (concepts.data ?? []).filter((c) => c.review.due_on <= today &&
    (course === undefined ? !c.course_id || byId.has(c.course_id) : c.course_id === course));
  const priority = Object.keys(reasons);
  due.sort((a, b) => priority.indexOf(a.review.reason) - priority.indexOf(b.review.reason) ||
    a.review.due_on.localeCompare(b.review.due_on) || a.id - b.id);
  if (!due.length) return null;
  const groups = new Map<string | null, Concept[]>();
  for (const c of due) {
    if (!groups.has(c.course_id)) groups.set(c.course_id, []);
    groups.get(c.course_id)!.push(c);
  }
  const problem = tutorProblem(agent.data, model);
  return (
    <section className={compact ? "review-queue compact" : "review-queue"} aria-label="Due for review">
      <header>
        <h3>Due for review</h3>
        {!compact && <span>Try from memory first. Get feedback after each answer.</span>}
      </header>
      {[...groups].map(([id, ideas]) => {
        const c = id ? byId.get(id) : null;
        const set = ideas.slice(0, 3);
        return (
          <div key={id ?? "general"} className="review-row" style={courseStyle(c ?? null)}>
            {course === undefined && (
              <Link className="course-code" to={`/tutor/map/${id ?? "general"}`}>{c?.code ?? "General"}</Link>
            )}
            <span>{ideas.length} {ideas.length === 1 ? "idea" : "ideas"}</span>
            {!compact && <span className="review-reason">{reasons[ideas[0].review.reason]}</span>}
            <QuickCheck
              start={{ courseId: id, conceptIds: set.map((i) => i.id), model }}
              label={`Review ${set.length}`}
              className={compact ? "text-button" : "outline-button"}
              text={`Recall check · ${c?.code ?? "My map"} · Test me once on each of the ${set.length} selected ${set.length === 1 ? "idea" : "ideas"}.`}
            />
          </div>
        );
      })}
      {problem && <p className="quiet">{problem}</p>}
    </section>
  );
}
