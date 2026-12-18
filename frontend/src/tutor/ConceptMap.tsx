import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { Concept, ConceptStatus, Course, Evidence, TutorMode } from "../api";
import { useAgent, useAsk, useConceptChange, useConcepts } from "../agent/hooks";
import { tutorProblem } from "../agent/Models";
import { Markdown } from "../agent/Markdown";
import { courseStyle } from "../courses";
import { useAllCourses, useCourses, useNow } from "../hooks";
import { Link, navigate } from "../router";
import { ago } from "../time";
import { CloseIcon } from "../ui/icons";
import { ReviewDate, ReviewQueue } from "./Review";

/**
 * The concept map: every idea the tutor has worked on with you in a course, as short claims, with arrows from
 * the ideas each builds on, and what you've shown about each. Like LearnHarness's graph, it grows after each
 * session; unlike it, the status is about what you did on your own (the tutor sets it from your answers, your
 * reasoning and how sure you were), so it's also where Practice starts.
 */

export const STATUS: Record<ConceptStatus, { label: string; mark: string; help: string }> = {
  shown: { label: "Shown", mark: "✓", help: "You've used it on your own" },
  taught: { label: "Taught", mark: "○", help: "Explained to you, but not yet used on your own" },
  shaky: { label: "Shaky", mark: "!", help: "Missed, or right for reasons that don't hold up" },
};
const STATUSES: ConceptStatus[] = ["shaky", "taught", "shown"];

/** The first message of a Practice session started on these ideas. */
export const practiceText = (ideas: Concept[]) =>
  `Practice the ${ideas.length === 1 ? "idea" : `${ideas.length} ideas`} I chose. Let me identify the method myself.`;

/** A wrong answer given at 70% or more: the misconceptions worth digging into. */
const confidentMiss = (e: Evidence) => e.correct === false && (e.confidence ?? 0) >= 70;

const GENERAL = "general"; // ideas outside any course

export function ConceptMap({ course }: { course: string | null }) {
  const concepts = useConcepts();
  const all = useAllCourses();
  const current = useCourses();
  const [view, setView] = useState<"map" | "list">(() => (window.matchMedia("(max-width: 760px)").matches ? "list" : "map"));
  const [flip, setFlip] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);
  const [practice, setPractice] = useState<number[]>([]);

  // The courses to show: those with ideas, then this quarter's.
  const ideas = concepts.data ?? [];
  const withIdeas = new Set(ideas.map((c) => c.course_id ?? GENERAL));
  const tabs: { id: string; label: string; course: Course | null }[] = [];
  for (const c of [...(all.data ?? []).filter((c) => withIdeas.has(c.id)), ...(current.data ?? [])]) {
    if (!tabs.some((t) => t.id === c.id)) tabs.push({ id: c.id, label: c.code, course: c });
  }
  if (withIdeas.has(GENERAL)) tabs.push({ id: GENERAL, label: "General", course: null });
  const selected = course ?? tabs[0]?.id ?? null;
  const tab = tabs.find((t) => t.id === selected) ?? null;
  const shown = ideas.filter((c) => (c.course_id ?? GENERAL) === selected);
  const open = shown.find((c) => c.id === openId) ?? null;

  useEffect(() => {
    setOpenId(null);
    setPractice([]);
  }, [selected]);

  if (concepts.isPending) return <p className="quiet">Loading…</p>;
  if (concepts.isError) return <p className="problem">The map couldn&apos;t be loaded: {concepts.error.message}</p>;

  const counts = Object.fromEntries(STATUSES.map((s) => [s, shown.filter((c) => c.status === s).length]));
  const misses = shown.filter((c) => c.review.reason === "confident_miss").length;
  const weak = shown.filter((c) => c.status !== "shown").map((c) => c.id);
  const togglePractice = (id: number) =>
    setPractice((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));
  // Below the graph, or in the list under the idea's row.
  const detail = open && (
    <IdeaDetail
      key={open.id}
      idea={open}
      ideas={shown}
      courseId={open.course_id}
      inPractice={practice.includes(open.id)}
      onTogglePractice={() => togglePractice(open.id)}
      onOpen={setOpenId}
      onClose={() => setOpenId(null)}
    />
  );

  return (
    <div className="concept-map" style={courseStyle(tab?.course ?? null)}>
      <header className="map-head">
        <h2 className="tutor-heading">Concept map</h2>
        <p className="field-help">
          Open an idea to see its prerequisites, past attempts and next review. Independent answers on
          different days move the next check farther out.
        </p>
      </header>
      {tabs.length > 0 && (
        <nav className="chips map-courses" aria-label="Course">
          {tabs.map((t) => (
            <Link
              key={t.id}
              to={`/tutor/map/${t.id}`}
              className="chip"
              style={courseStyle(t.course)}
              aria-current={t.id === selected ? "page" : undefined}
            >
              {t.label}
            </Link>
          ))}
        </nav>
      )}
      {shown.length === 0 ? (
        <p className="quiet map-empty">
          No ideas on {tab?.label ?? "the"} map yet. <Link to="/tutor">Start an Explain or Practice session</Link>: the
          tutor adds what you work on, with what you showed.
        </p>
      ) : (
        <>
          <ReviewQueue course={shown[0].course_id} />
          <div className="map-bar">
            <p className="map-stats">
              {STATUSES.map((s) => (
                <span key={s} className={`map-stat idea-${s}`} title={STATUS[s].help}>
                  <span className="idea-mark" aria-hidden="true">
                    {STATUS[s].mark}
                  </span>
                  {counts[s]} {STATUS[s].label.toLowerCase()}
                </span>
              ))}
              {misses > 0 && (
                <span className="map-stat idea-miss" title="Ideas with a wrong answer you were 70% or more sure of">
                  {misses} confident {misses === 1 ? "miss" : "misses"}
                </span>
              )}
            </p>
            <div className="map-controls">
              <div className="segmented" role="group" aria-label="View">
                <button type="button" aria-pressed={view === "map"} onClick={() => setView("map")}>
                  Map
                </button>
                <button type="button" aria-pressed={view === "list"} onClick={() => setView("list")}>
                  List
                </button>
              </div>
              {view === "map" && (
                <button type="button" className="text-button" onClick={() => setFlip(!flip)}>
                  {flip ? "Foundations on top" : "Goals on top"}
                </button>
              )}
            </div>
          </div>
          {view === "map" ? (
            <>
              <Graph ideas={shown} flip={flip} open={open} practice={practice} onOpen={setOpenId} />
              {detail}
            </>
          ) : (
            <IdeaList
              ideas={shown}
              open={open}
              detail={detail}
              practice={practice}
              onOpen={(id) => setOpenId(id === openId ? null : id)}
              onToggle={togglePractice}
            />
          )}
          <PracticeBar
            ideas={shown.filter((c) => practice.includes(c.id))}
            courseId={tab?.course?.id ?? null}
            weak={weak}
            onChoose={setPractice}
          />
        </>
      )}
    </div>
  );
}

// -- the graph --------------------------------------------------------------------------------------------------

const NODE_W = 228;
const NODE_H = 96;
const GAP_X = 18;
const GAP_Y = 46;
const PAD = 12;

interface Placed {
  idea: Concept;
  x: number; // the node's left edge
  y: number; // its top
}

/**
 * Layers by depth: an idea sits one row past the deepest idea it builds on, so arrows all run one way. Within a
 * row, ideas sit near the ideas they build on (the average place of those), which keeps most arrows short.
 */
function layout(ideas: Concept[], flip: boolean): { nodes: Placed[]; width: number; height: number } {
  const byKey = new Map(ideas.map((c) => [c.key, c]));
  const depth = new Map<string, number>();
  const visit = (c: Concept, path: Set<string>): number => {
    const known = depth.get(c.key);
    if (known !== undefined) return known;
    if (path.has(c.key)) return 0; // a cycle: the tutor shouldn't save one, but don't loop on it
    path.add(c.key);
    const below = c.requires.flatMap((k) => (byKey.has(k) ? [visit(byKey.get(k)!, path)] : []));
    path.delete(c.key);
    const d = below.length ? 1 + Math.max(...below) : 0;
    depth.set(c.key, d);
    return d;
  };
  ideas.forEach((c) => visit(c, new Set()));
  const rows: Concept[][] = [];
  for (const c of ideas) (rows[depth.get(c.key)!] ??= []).push(c);
  const layers = rows.filter(Boolean);

  const place = new Map<string, number>(); // position within its row, centered on 0
  for (const row of layers) {
    const at = (c: Concept) => {
      const known = c.requires.flatMap((k) => (place.has(k) ? [place.get(k)!] : []));
      return known.length ? known.reduce((a, b) => a + b, 0) / known.length : 0;
    };
    row.sort((a, b) => at(a) - at(b));
    row.forEach((c, i) => place.set(c.key, i - (row.length - 1) / 2));
  }
  const widest = Math.max(...layers.map((r) => r.length));
  const width = PAD * 2 + widest * NODE_W + (widest - 1) * GAP_X;
  const height = PAD * 2 + layers.length * NODE_H + (layers.length - 1) * GAP_Y;
  const nodes = layers.flatMap((row, d) =>
    row.map((idea) => ({
      idea,
      x: width / 2 + place.get(idea.key)! * (NODE_W + GAP_X) - NODE_W / 2,
      y: PAD + (flip ? layers.length - 1 - d : d) * (NODE_H + GAP_Y),
    })),
  );
  return { nodes, width, height };
}

function Graph({
  ideas,
  flip,
  open,
  practice,
  onOpen,
}: {
  ideas: Concept[];
  flip: boolean;
  open: Concept | null;
  practice: number[];
  onOpen: (id: number) => void;
}) {
  const { nodes, width, height } = useMemo(() => layout(ideas, flip), [ideas, flip]);
  const at = new Map(nodes.map((n) => [n.idea.key, n]));
  const edges = nodes.flatMap((n) =>
    n.idea.requires.flatMap((k) => {
      const from = at.get(k);
      return from ? [{ from, to: n }] : [];
    }),
  );
  const near = (n: Placed) => n.idea.id === open?.id;
  return (
    <div className="map-scroll">
      <div className="map-canvas" style={{ width, height }}>
        <svg width={width} height={height} aria-hidden="true">
          <defs>
            <marker id="map-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
              <path d="M0 1L9 5L0 9z" fill="var(--border-bright)" />
            </marker>
            <marker id="map-arrow-on" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
              <path d="M0 1L9 5L0 9z" fill="var(--rose)" />
            </marker>
          </defs>
          {edges.map(({ from, to }) => {
            const down = from.y < to.y;
            const x1 = from.x + NODE_W / 2;
            const y1 = down ? from.y + NODE_H : from.y;
            const x2 = to.x + NODE_W / 2;
            const y2 = down ? to.y - 2 : to.y + NODE_H + 2;
            const bend = (y2 - y1) / 2;
            const lit = near(from) || near(to);
            return (
              <path
                key={`${from.idea.id}-${to.idea.id}`}
                className={lit ? "map-edge lit" : "map-edge"}
                d={`M${x1},${y1} C${x1},${y1 + bend} ${x2},${y2 - bend} ${x2},${y2}`}
                markerEnd={`url(#${lit ? "map-arrow-on" : "map-arrow"})`}
              />
            );
          })}
        </svg>
        {nodes.map(({ idea, x, y }) => (
          <button
            key={idea.id}
            type="button"
            className={`map-node idea-${idea.status}`}
            style={{ left: x, top: y, width: NODE_W, height: NODE_H }}
            aria-pressed={open?.id === idea.id}
            aria-label={`${idea.title}. ${STATUS[idea.status].label}.`}
            title={idea.title}
            onClick={() => onOpen(idea.id)}
          >
            <span className="idea-mark" aria-hidden="true">
              {STATUS[idea.status].mark}
            </span>
            <span className="map-node-title">{idea.title}</span>
            {(practice.includes(idea.id) || idea.review.reason === "confident_miss") && (
              <span className="map-node-tags" aria-hidden="true">
                {practice.includes(idea.id) && <span className="map-tag">practice</span>}
                {idea.review.reason === "confident_miss" && <span className="map-tag miss">sure, but missed</span>}
              </span>
            )}
          </button>
        ))}
      </div>
    </div>
  );
}

function IdeaList({
  ideas,
  open,
  detail,
  practice,
  onOpen,
  onToggle,
}: {
  ideas: Concept[];
  open: Concept | null;
  detail: ReactNode;
  practice: number[];
  onOpen: (id: number) => void;
  onToggle: (id: number) => void;
}) {
  return (
    <div className="idea-list">
      {STATUSES.map((s) => {
        const group = ideas.filter((c) => c.status === s);
        if (!group.length) return null;
        return (
          <section key={s} aria-label={STATUS[s].label}>
            <h3 className={`field-label idea-${s}`}>
              <span className="idea-mark" aria-hidden="true">
                {STATUS[s].mark}
              </span>{" "}
              {STATUS[s].label} <span className="quiet">· {STATUS[s].help}</span>
            </h3>
            <ul>
              {group.map((c) => (
                <li key={c.id} className={`idea-${c.status}${open?.id === c.id ? " open" : ""}`}>
                  <div className="idea-line">
                    <input
                      type="checkbox"
                      aria-label={`Practice: ${c.title}`}
                      checked={practice.includes(c.id)}
                      onChange={() => onToggle(c.id)}
                    />
                    <button type="button" className="idea-row" aria-expanded={open?.id === c.id} onClick={() => onOpen(c.id)}>
                      <span>{c.title}</span>
                      {c.review.reason === "confident_miss" && <span className="map-tag miss">sure, but missed</span>}
                    </button>
                  </div>
                  {open?.id === c.id && detail}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

// -- one idea ---------------------------------------------------------------------------------------------------

function IdeaDetail({
  idea: c,
  ideas,
  courseId,
  inPractice,
  onTogglePractice,
  onOpen,
  onClose,
}: {
  idea: Concept;
  ideas: Concept[];
  courseId: string | null;
  inPractice: boolean;
  onTogglePractice: () => void;
  onOpen: (id: number) => void;
  onClose: () => void;
}) {
  const now = useNow(60_000);
  const change = useConceptChange();
  const start = useStart();
  const box = useRef<HTMLElement>(null);
  useEffect(() => box.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }), []);
  const byKey = new Map(ideas.map((i) => [i.key, i]));
  const builds = c.requires.flatMap((k) => (byKey.has(k) ? [byKey.get(k)!] : []));
  const leads = ideas.filter((i) => i.requires.includes(c.key));
  const tests = [...c.evidence].reverse();
  return (
    <section ref={box} className={`idea-detail idea-${c.status}`} aria-label={c.title}>
      <header className="idea-detail-head">
        <span className="idea-badge" title={STATUS[c.status].help}>
          <span className="idea-mark" aria-hidden="true">
            {STATUS[c.status].mark}
          </span>
          {STATUS[c.status].label}
        </span>
        <h3>{c.title}</h3>
        <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
          <CloseIcon />
        </button>
      </header>
      <ReviewDate idea={c} />
      {c.detail && <Markdown text={c.detail} />}
      {c.covered && (
        <div className="idea-covered">
          <span className="field-label">In the course</span> <Markdown text={c.covered} />
        </div>
      )}
      {(builds.length > 0 || leads.length > 0) && (
        <div className="idea-links">
          {builds.length > 0 && <Related label="Builds on" ideas={builds} onOpen={onOpen} />}
          {leads.length > 0 && <Related label="Leads to" ideas={leads} onOpen={onOpen} />}
        </div>
      )}
      {tests.length > 0 && (
        <div className="idea-tests">
          <span className="field-label">How it&apos;s gone</span>
          <ol>
            {tests.map((e, i) => (
              <li key={i} className={confidentMiss(e) ? "miss" : undefined}>
                <span className={`test-result ${e.correct === true ? "right" : e.correct === false ? "wrong" : ""}`}>
                  {e.correct === true ? "✓ right" : e.correct === false ? "✗ wrong" : "–"}
                </span>
                <span className="test-kind">{e.kind}</span>
                {e.independent !== null && <span>{e.independent ? "on your own" : "with help"}</span>}
                {e.confidence !== null && <span className="test-sure">{e.confidence}% sure</span>}
                {e.at && <span className="quiet">{ago(now - Date.parse(e.at))}</span>}
                {e.session !== null && (
                  <Link to={`/tutor/${e.session}`} className="text-button">
                    session
                  </Link>
                )}
                {e.note && <span className="test-note">{e.note}</span>}
              </li>
            ))}
          </ol>
        </div>
      )}
      <div className="idea-actions">
        <button
          type="button"
          className="pill-button"
          disabled={start.isPending}
          onClick={() => start.go("practice", practiceText([c]), courseId, [c.id])}
        >
          Practice this
        </button>
        <button
          type="button"
          className="outline-button"
          disabled={start.isPending}
          onClick={() => start.go("explain", `Teach me: ${c.title}`, courseId, [c.id])}
        >
          Teach me this
        </button>
        <button type="button" className="outline-button" aria-pressed={inPractice} onClick={onTogglePractice}>
          {inPractice ? "In the practice set" : "Add to practice set"}
        </button>
        <label className="idea-status">
          <span className="field-label">Mark as</span>
          <select
            value={c.status}
            disabled={change.status.isPending}
            onChange={(e) => change.status.mutate({ id: c.id, status: e.target.value as ConceptStatus })}
          >
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {STATUS[s].label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="text-button idea-remove"
          disabled={change.remove.isPending}
          onClick={() => {
            if (confirm(`Take “${c.title}” off the map?`)) change.remove.mutate(c.id, { onSuccess: onClose });
          }}
        >
          Remove
        </button>
      </div>
      {start.error && <p className="problem">{start.error}</p>}
    </section>
  );
}

function Related({ label, ideas, onOpen }: { label: string; ideas: Concept[]; onOpen: (id: number) => void }) {
  return (
    <p>
      <span className="field-label">{label}</span>{" "}
      {ideas.map((i) => (
        <button key={i.id} type="button" className={`chip idea-chip idea-${i.status}`} onClick={() => onOpen(i.id)}>
          <span className="idea-mark" aria-hidden="true">
            {STATUS[i.status].mark}
          </span>
          {i.title}
        </button>
      ))}
    </p>
  );
}

/** The ideas chosen for practice, and starting on them. */
function PracticeBar({
  ideas,
  courseId,
  weak,
  onChoose,
}: {
  ideas: Concept[];
  courseId: string | null;
  weak: number[];
  onChoose: (ids: number[]) => void;
}) {
  const start = useStart();
  return (
    <div className="practice-bar" role="region" aria-label="Practice">
      {ideas.length ? (
        <>
          <span>
            {ideas.length} {ideas.length === 1 ? "idea" : "ideas"} to practice
          </span>
          <button type="button" className="text-button" onClick={() => onChoose([])}>
            Clear
          </button>
          <button
            type="button"
            className="pill-button"
            disabled={start.isPending || ideas.length > 20}
            onClick={() => start.go("practice", practiceText(ideas), courseId, ideas.map((c) => c.id))}
          >
            {ideas.length > 20 ? "Choose up to 20" : "Start practice"}
          </button>
        </>
      ) : weak.length ? (
        <>
          <span className="quiet">Choose ideas to practice, or</span>
          <button type="button" className="outline-button" onClick={() => onChoose(weak.slice(0, 8))}>
            Practice the shaky and new ones
          </button>
        </>
      ) : (
        <span className="quiet">Everything here is shown. Pick ideas to keep them fresh.</span>
      )}
      {start.error && <p className="problem">{start.error}</p>}
    </div>
  );
}

/** Start a session on ideas from the map, and go to it. */
function useStart() {
  const ask = useAsk();
  const agent = useAgent();
  const problem = tutorProblem(agent.data);
  return {
    isPending: ask.isPending || !agent.data || !!problem,
    error: ask.isError ? ask.error.message : problem,
    go: (mode: TutorMode, text: string, courseId: string | null, conceptIds: number[]) =>
      ask.mutate(
        { id: null, text, start: { mode, courseId, conceptIds } },
        { onSuccess: (c) => navigate(`/tutor/${c.id}`) },
      ),
  };
}
