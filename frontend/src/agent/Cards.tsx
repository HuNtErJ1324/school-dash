import { useContext, useEffect, useId, useMemo, useState, type ReactNode } from "react";

import type { Answers, CardAnswer, Message } from "../api";
import { clearDraft, useDraft } from "./drafts";
import { Markdown } from "./Markdown";
import { MathPreview, MathText } from "./MathText";
import { DiagramAsk } from "./Viz";

/**
 * Question cards and roadmaps in the tutor's replies (the agent's AGENTS.md, "Question cards"), after Eero Alvar's
 * LearnHarness: every question comes with a box for your thinking and a slider for how sure you are, because the
 * reasoning behind an answer, more than the answer, is what shows the tutor where you are.
 *
 * A ```check block holds one card: `{"question", "choices"?, "label"?, "ideas"?, "placeholder"?}`, multiple
 * choice with `choices`, an open question without. A ```roadmap block, `{"goal", "known"?, "steps", "at"?}`, is a
 * plan to take or change, or with `at`, where the teaching is. A reply's cards are answered together, in one
 * message that carries them as `answers` (and as text, for the tutor).
 */

export interface CheckCard {
  question: string;
  choices: string[]; // none: an open question
  label: string | null;
  ideas: string[]; // concept-map keys it tests
  placeholder: string | null; // what the thinking box asks for
}

export interface Roadmap {
  goal: string;
  known: string[];
  steps: { title: string; detail: string | null }[];
  at: number | null; // the step being taught, from 1: shown as progress, not asked about
}

type Part =
  | { kind: "md"; text: string }
  | { kind: "check"; card: CheckCard; index: number }
  | { kind: "roadmap"; roadmap: Roadmap };

const BLOCK = /```(check|roadmap)[^\n]*\n([\s\S]*?)```/g;

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
const strings = (v: unknown, max: number, count: number): string[] =>
  Array.isArray(v) ? v.map((x) => str(typeof x === "number" ? String(x) : x, max)).filter(Boolean).slice(0, count) : [];

function card(o: Record<string, unknown>): CheckCard | null {
  const question = str(o.question, 4000);
  if (!question) return null;
  const choices = strings(o.choices, 1000, 8);
  return {
    question,
    choices: choices.length >= 2 ? choices : [],
    label: str(o.label, 40) || null,
    ideas: strings(o.ideas, 80, 6),
    placeholder: str(o.placeholder, 200) || null,
  };
}

function roadmap(o: Record<string, unknown>): Roadmap | null {
  const steps = (Array.isArray(o.steps) ? o.steps : [])
    .map((s: unknown) => {
      if (typeof s === "string") return { title: s.trim().slice(0, 120), detail: null };
      const step = (s ?? {}) as Record<string, unknown>;
      return { title: str(step.title, 120), detail: str(step.detail, 600) || null };
    })
    .filter((s) => s.title)
    .slice(0, 12);
  if (!steps.length) return null;
  const at = typeof o.at === "number" && Number.isInteger(o.at) ? Math.min(Math.max(o.at, 1), steps.length) : null;
  return { goal: str(o.goal, 300), known: strings(o.known, 200, 8), steps, at };
}

/** A reply cut into its markdown and its cards. A block that isn't valid JSON stays in the text, as code. */
export function splitReply(text: string): Part[] {
  const parts: Part[] = [];
  let last = 0;
  let index = 0;
  for (const m of text.matchAll(BLOCK)) {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(m[2]);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const o = parsed as Record<string, unknown>;
    const part: Part | null =
      m[1] === "check"
        ? ((c) => (c ? { kind: "check", card: c, index: index++ } : null))(card(o))
        : ((r) => (r ? { kind: "roadmap", roadmap: r } : null))(roadmap(o));
    if (!part) continue;
    const before = text.slice(last, m.index).trim();
    if (before) parts.push({ kind: "md", text: before });
    parts.push(part);
    last = m.index + m[0].length;
  }
  const rest = text.slice(last).trim();
  if (rest) parts.push({ kind: "md", text: rest });
  return parts;
}

interface Draft {
  choice: number | null;
  answer: string;
  thinking: string;
  confidence: number | null; // null: not set
}

const EMPTY: Draft = { choice: null, answer: "", thinking: "", confidence: null };

/** Everything typed or picked in answer to one reply, kept until it's sent (drafts.ts). */
interface ReplyDraft {
  cards: Record<number, Draft>;
  plan: { accepted: boolean | null; note: string };
  reading: string;
}

const NO_REPLY: ReplyDraft = { cards: {}, plan: { accepted: null, note: "" }, reading: "" };
const untouched = (d: ReplyDraft) =>
  !d.reading &&
  !d.plan.note &&
  d.plan.accepted === null &&
  Object.values(d.cards).every((c) => c.choice === null && !c.answer && !c.thinking && c.confidence === null);
const answered = (d: Draft | CardAnswer | undefined) =>
  Boolean(d && (d.choice !== null || d.answer.trim() || d.thinking.trim()));
const letter = (i: number) => String.fromCharCode(65 + i);

/**
 * A tutor's reply with cards in it: the cards where the tutor put them, and below, what sends their answers.
 * `reply` is the student's next message, if there is one: answers to these cards show in them, and any reply
 * at all closes them.
 */
export function CardReply({ message, parts, reply }: { message: Message; parts: Part[]; reply: Message | undefined }) {
  const asker = useContext(DiagramAsk);
  const key = `reply:${message.id}`;
  const [draft, setDraft] = useDraft(key, NO_REPLY, untouched);
  const { cards: drafts, plan, reading } = { ...NO_REPLY, ...draft };
  const setPlan = (next: ReplyDraft["plan"]) => setDraft((d) => ({ ...d, plan: next }));
  const setReading = (next: string) => setDraft((d) => ({ ...d, reading: next }));
  const [sending, setSending] = useState(false);
  const sent = reply?.answers?.message_id === message.id ? reply.answers : null;
  const open = !reply && asker !== null; // the latest message, in a chat that can answer it
  const cards = parts.flatMap((p) => (p.kind === "check" ? [p] : []));
  const proposal = parts.some((p) => p.kind === "roadmap" && p.roadmap.at === null);
  const busy = sending || (asker?.busy ?? true);

  const set = (index: number, change: Partial<Draft>) =>
    setDraft((d) => ({ ...d, cards: { ...d.cards, [index]: { ...EMPTY, ...d.cards[index], ...change } } }));

  // Once anything answers this reply (these answers, or a message from the box below), the draft is done with.
  useEffect(() => {
    if (reply) clearDraft(key);
  }, [reply, key]);

  const send = async (roadmapAnswer = plan) => {
    if (!asker || busy) return;
    const answers: Answers = {
      message_id: message.id,
      cards: cards.map(({ card: c, index }) => {
        const d = drafts[index] ?? EMPTY;
        const choice = d.choice !== null && d.choice < c.choices.length ? d.choice : null;
        return {
          index,
          question: c.question,
          choice,
          answer: choice !== null ? c.choices[choice] : d.answer.trim(),
          thinking: d.thinking.trim(),
          confidence: answered(d) ? d.confidence : null,
        };
      }),
      roadmap: proposal && roadmapAnswer.accepted !== null ? { accepted: roadmapAnswer.accepted, note: roadmapAnswer.note.trim() } : null,
      reading: reading.trim(),
    };
    setSending(true);
    await asker.ask("", answers);
    setSending(false);
  };

  const count = cards.filter(({ index }) => answered(drafts[index])).length;
  const ready = count > 0 || (proposal && plan.accepted !== null && (plan.accepted || !!plan.note.trim()));
  const thinkingOnly = cards.length === 1 && count === 1 && drafts[0]?.choice === null && !drafts[0].answer.trim();

  return (
    <div
      className="card-reply"
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && open && ready) {
          e.preventDefault();
          void send();
        }
      }}
    >
      {parts.map((p, i) =>
        p.kind === "md" ? (
          <Markdown key={i} text={p.text} />
        ) : p.kind === "check" ? (
          <Card
            key={i}
            card={p.card}
            draft={drafts[p.index] ?? EMPTY}
            sent={sent ? (sent.cards.find((a) => a.index === p.index) ?? null) : null}
            state={sent ? "sent" : open ? "open" : "closed"}
            onChange={(change) => set(p.index, change)}
          />
        ) : (
          <RoadmapCard
            key={i}
            roadmap={p.roadmap}
            sent={sent?.roadmap ?? null}
            open={open && p.roadmap.at === null}
            choice={plan}
            busy={busy}
            onChoose={(accepted) => {
              const next = { ...plan, accepted };
              setPlan(next);
              if (accepted && !cards.length) void send(next); // nothing else to answer: go
            }}
            onNote={(note) => setPlan({ ...plan, note })}
            onSendChange={() => void send()}
            alone={!cards.length}
          />
        ),
      )}
      {open && cards.length > 0 && (
        <div className="card-send">
          <details className="card-reading">
            <summary>{reading.trim() ? "Edit your note" : "Add a question or reflection"}</summary>
            <textarea
              rows={2}
              value={reading}
              aria-label="Question or reflection"
              maxLength={4000}
              placeholder="What puzzled you or changed your mind?"
              onChange={(e) => setReading(e.target.value)}
            />
            <MathPreview text={reading} />
          </details>
          <button type="button" className="pill-button" disabled={!ready || busy} onClick={() => void send()}>
            {sending
              ? "Sending…"
              : thinkingOnly
                ? "Send my thinking"
                : cards.length === 1
                  ? "Send answer"
                  : count < cards.length && count > 0
                    ? `Send ${count} of ${cards.length} answers`
                    : `Send ${cards.length} answers`}
          </button>
        </div>
      )}
    </div>
  );
}

function Card({
  card: c,
  draft,
  sent,
  state,
  onChange,
}: {
  card: CheckCard;
  draft: Draft;
  sent: CardAnswer | null;
  state: "open" | "sent" | "closed";
  onChange: (change: Partial<Draft>) => void;
}) {
  const id = useId();
  const shown: Draft | CardAnswer = sent ?? draft;
  const live = state === "open";
  return (
    <section className={`check-card check-${state}`} aria-labelledby={`${id}-q`}>
      <header className="check-head">
        <span className="check-label">{c.label ?? (c.choices.length ? "Question" : "Your turn")}</span>
        {sent && answered(sent) && c.ideas.length > 0 && (
          <span className="check-ideas">{c.ideas.map((k) => k.replace(/-/g, " ")).join(" · ")}</span>
        )}
      </header>
      <div id={`${id}-q`} className="check-question">
        <Markdown text={c.question} />
      </div>
      {c.choices.length > 0 ? (
        <div className="check-choices" role="radiogroup" aria-labelledby={`${id}-q`}>
          {c.choices.map((choice, i) => (
            <button
              key={i}
              type="button"
              role="radio"
              aria-checked={shown.choice === i}
              className="check-choice"
              disabled={!live}
              onClick={() => onChange({ choice: i })}
            >
              <span className="check-letter" aria-hidden="true">
                {letter(i)}
              </span>
              <Markdown text={choice} />
            </button>
          ))}
        </div>
      ) : live ? (
        <label className="check-field">
          <span className="field-label">Your answer</span>
          <textarea rows={2} value={draft.answer} maxLength={8000} onChange={(e) => onChange({ answer: e.target.value })} />
          <MathPreview text={draft.answer} />
        </label>
      ) : (
        shown.answer.trim() && (
          <div className="check-said">
            <span className="field-label">Your answer</span>
            <p>
              <MathText text={shown.answer} />
            </p>
          </div>
        )
      )}
      {live ? (
        <>
          <label className="check-field">
            <span className="field-label">Your thinking</span>
            <textarea
              rows={2}
              value={draft.thinking}
              maxLength={8000}
              placeholder={c.placeholder ?? "What led you here? You can send a partial attempt."}
              onChange={(e) => onChange({ thinking: e.target.value })}
            />
            <MathPreview text={draft.thinking} />
          </label>
          <Confidence value={draft.confidence} onChange={(confidence) => onChange({ confidence })} />
        </>
      ) : sent ? (
        <div className="check-said">
          {sent.thinking && (
            <>
              <span className="field-label">Your thinking</span>
              <p>
                <MathText text={sent.thinking} />
              </p>
            </>
          )}
          <p className="check-sure">
            {!answered(sent) ? "Skipped" : sent.confidence === null ? "Confidence not given" : `${sent.confidence}% sure`}
          </p>
        </div>
      ) : (
        state === "closed" && <p className="check-sure">Not answered</p>
      )}
    </section>
  );
}

const SURE = ["a guess", "unsure", "a coin flip", "fairly sure", "sure", "certain"];
const sureWord = (v: number) => SURE[v <= 10 ? 0 : v < 45 ? 1 : v <= 55 ? 2 : v < 80 ? 3 : v < 100 ? 4 : 5];

/** How sure you are that your answer is right, as a chance. Unset until you touch it. */
function Confidence({ value, onChange }: { value: number | null; onChange: (v: number) => void }) {
  const id = useId();
  return (
    <div className={value === null ? "check-confidence unset" : "check-confidence"}>
      <label htmlFor={id} className="field-label">
        How sure are you?
      </label>
      <input
        id={id}
        type="range"
        min={0}
        max={100}
        step={5}
        value={value ?? 50}
        aria-valuetext={value === null ? "not set" : `${value}%, ${sureWord(value)}`}
        onChange={(e) => onChange(Number(e.target.value))}
        onPointerDown={() => value === null && onChange(50)}
      />
      <output htmlFor={id}>{value === null ? "slide to set" : `${value}% · ${sureWord(value)}`}</output>
    </div>
  );
}

function RoadmapCard({
  roadmap: r,
  sent,
  open,
  choice,
  busy,
  alone,
  onChoose,
  onNote,
  onSendChange,
}: {
  roadmap: Roadmap;
  sent: Answers["roadmap"];
  open: boolean;
  choice: { accepted: boolean | null; note: string };
  busy: boolean;
  alone: boolean; // the only thing to answer in the reply: taking it sends at once
  onChoose: (accepted: boolean) => void;
  onNote: (note: string) => void;
  onSendChange: () => void;
}) {
  const progress = r.at !== null;
  let verdict: ReactNode = null;
  if (sent) {
    verdict = sent.accepted ? (
      "You took this plan."
    ) : sent.note ? (
      <>
        You asked for a change: “<MathText text={sent.note} />”
      </>
    ) : (
      "You asked for a change."
    );
  }
  return (
    <section className={progress ? "roadmap roadmap-progress" : "roadmap"} aria-label={progress ? "Where we are" : "Proposed plan"}>
      <header className="check-head">
        <span className="check-label">{progress ? `Step ${r.at} of ${r.steps.length}` : "Roadmap"}</span>
        {r.goal && <span className="roadmap-goal">to {r.goal}</span>}
      </header>
      {!progress && r.known.length > 0 && (
        <p className="roadmap-known">
          <span className="field-label">From what you have</span> {r.known.join(" · ")}
        </p>
      )}
      <ol className="roadmap-steps">
        {r.steps.map((s, i) => {
          const n = i + 1;
          const where = r.at === null ? "" : n < r.at ? "done" : n === r.at ? "now" : "later";
          return (
            <li key={i} className={where && `roadmap-${where}`} aria-current={where === "now" ? "step" : undefined}>
              <span className="roadmap-title">{s.title}</span>
              {s.detail && (!progress || where === "now") && <span className="roadmap-detail">{s.detail}</span>}
            </li>
          );
        })}
      </ol>
      {verdict && <p className="check-sure">{verdict}</p>}
      {open && (
        <div className="roadmap-actions">
          <button
            type="button"
            className={choice.accepted === true ? "pill-button" : "outline-button"}
            aria-pressed={alone ? undefined : choice.accepted === true}
            disabled={busy}
            onClick={() => onChoose(true)}
          >
            Let&apos;s go with it
          </button>
          <button
            type="button"
            className="outline-button"
            aria-pressed={choice.accepted === false}
            disabled={busy}
            onClick={() => onChoose(false)}
          >
            Change it
          </button>
          {choice.accepted === false && (
            <div className="roadmap-change">
              <textarea
                rows={2}
                value={choice.note}
                maxLength={4000}
                aria-label="What to change"
                placeholder="What to change: a step you already know, one to add, a different order"
                autoFocus
                onChange={(e) => onNote(e.target.value)}
              />
              {alone && (
                <button type="button" className="pill-button" disabled={busy || !choice.note.trim()} onClick={onSendChange}>
                  Send
                </button>
              )}
              <MathPreview text={choice.note} />
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** Your message that answered a reply's cards: what you sent beyond the cards (which show your answers). */
export function SentAnswers({ answers: a }: { answers: Answers }) {
  const given = a.cards.filter(answered).length;
  const skipped = a.cards.length - given;
  return (
    <div className="answers-sent">
      {a.cards.length > 0 && given === 0 && <p>Skipped the {a.cards.length === 1 ? "question" : "questions"}</p>}
      {given > 0 && (
        <p>
          {given === 1 && a.cards.length === 1 ? "Answered" : `Answered ${given}`}
          {skipped > 0 && `, skipped ${skipped}`}
          {(() => {
            const sure = a.cards.filter((c) => answered(c) && c.confidence !== null);
            return sure.length > 1 ? ` · ${Math.round(sure.reduce((t, c) => t + c.confidence!, 0) / sure.length)}% sure on average` : "";
          })()}
        </p>
      )}
      {a.roadmap && <p>{a.roadmap.accepted ? "Took the roadmap" : "Asked to change the roadmap"}</p>}
      {a.roadmap?.note && (
        <p className="answers-note">
          <MathText text={a.roadmap.note} />
        </p>
      )}
      {a.reading && (
        <p className="answers-note">
          <span className="field-label">While reading</span> <MathText text={a.reading} />
        </p>
      )}
    </div>
  );
}

/** Whether a reply has cards or a roadmap, which need CardReply rather than plain markdown. */
export function useReplyParts(text: string): Part[] | null {
  return useMemo(() => {
    const parts = splitReply(text);
    return parts.some((p) => p.kind !== "md") ? parts : null;
  }, [text]);
}
