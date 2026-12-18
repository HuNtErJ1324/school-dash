import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useId, useMemo, useState, type ReactNode } from "react";

import { photoUrl, type Answers, type CardAnswer, type Message } from "../api";
import { AsTyped, type CardRef, cardLabel, Refusal, useCanvasLink, useCanvasLinkState } from "../canvas/link";
import { chatText } from "../canvas/reply";
import { CanvasIcon, CloseIcon, RouteIcon } from "../ui/icons";
import { clearDraft, readDraft, useDraft, writeDraft } from "./drafts";
import { conversationQuery, useAgent } from "./hooks";
import { Markdown } from "./Markdown";
import { MathPreview, MathText } from "./MathText";
import { tutorProblem } from "./Models";
import { DiagramAsk } from "./Viz";

/**
 * Question cards and roadmaps in the tutor's replies (the agent's AGENTS.md, "Question cards"), after Eero Alvar's
 * LearnHarness: every question comes with a box for your thinking and a slider for how sure you are, because the
 * reasoning behind an answer, more than the answer, is what shows the tutor where you are.
 *
 * A ```check block holds one card: `{"question", "choices"?, "label"?, "ideas"?, "placeholder"?, "again"?}`,
 * multiple choice with `choices`, an open question without; `again`: the same card asked again (askedAgain). A
 * ```roadmap block, `{"goal", "known"?, "steps", "at"?}`, is a plan to take or change, or with `at`, where the
 * teaching is. A reply's cards are answered together, in one message that carries them as `answers` (and as text,
 * for the tutor).
 */

export interface CheckCard {
  question: string;
  choices: string[]; // none: an open question
  label: string | null;
  ideas: string[]; // concept-map keys it tests
  placeholder: string | null; // what the thinking box asks for
  again: boolean; // the tutor asks the card before this again, so what you'd started on it goes on (askedAgain)
}

export interface Roadmap {
  goal: string;
  known: string[];
  steps: { title: string; detail: string | null }[];
  at: number | null; // the step being taught, from 1: shown as progress, not asked about
}

export type Part =
  | { kind: "md"; text: string }
  | { kind: "check"; card: CheckCard; index: number }
  | { kind: "roadmap"; roadmap: Roadmap };

export type CheckPart = Extract<Part, { kind: "check" }>;

/** A reply's cards, in order. */
export const checks = (parts: Part[]): CheckPart[] => parts.filter((p): p is CheckPart => p.kind === "check");

// A block ends at a fence on a line of its own, or right after its JSON: not at a code block in a card's question,
// whose fences are inside a JSON string, after "\n".
const BLOCK = /```(check|roadmap)[^\n]*\n([\s\S]*?)(?:\n[ \t]*|(?<=\}))```/g;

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
    again: o.again === true,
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

export interface Draft {
  choice: number | null;
  answer: string;
  thinking: string;
  confidence: number | null; // null: not set
  canvas: boolean; // worked on the session's canvas: it goes with a snapshot of it, nothing typed needed
}

export const EMPTY: Draft = { choice: null, answer: "", thinking: "", confidence: null, canvas: false };

/** Everything typed or picked in answer to one reply, kept until it's sent (drafts.ts). */
export interface ReplyDraft {
  cards: Record<number, Draft>;
  plan: { accepted: boolean | null; note: string };
  reading: string;
}

const NO_REPLY: ReplyDraft = { cards: {}, plan: { accepted: null, note: "" }, reading: "" };
const untouched = (d: ReplyDraft) =>
  !d.reading &&
  !d.plan.note &&
  d.plan.accepted === null &&
  Object.values(d.cards).every(
    (c) => c.choice === null && !c.answer && !c.thinking && c.confidence === null && !c.canvas,
  );
// A draft kept before cards could be worked on the canvas has no `canvas`; an answer sent without it, no `on_canvas`.
const onCanvas = (d: Partial<Draft & CardAnswer>) => Boolean(d.canvas || d.on_canvas);
export const answered = (d: Draft | CardAnswer | undefined) =>
  Boolean(d && (d.choice !== null || d.answer.trim() || d.thinking.trim() || onCanvas(d)));
const letter = (i: number) => String.fromCharCode(65 + i);

/** Where one card is: not started, answered here (in part, maybe), or worked on the canvas. */
export function cardState(d: Draft | undefined): "untouched" | "drafted" | "canvas" {
  return d?.canvas ? "canvas" : answered(d) || d?.confidence != null ? "drafted" : "untouched";
}

const replyKey = (messageId: number) => `reply:${messageId}`;

/**
 * The draft answering one reply: the same in every place its cards show (the chat, the chat beside the canvas,
 * the card pinned over the canvas), since drafts.ts keeps one copy per key and tells each of them when it changes.
 */
export function useReplyDraft(messageId: number) {
  const [stored, setDraft] = useDraft(replyKey(messageId), NO_REPLY, untouched);
  const draft: ReplyDraft = { ...NO_REPLY, ...stored };
  const setCard = (index: number, change: Partial<Draft>) =>
    setDraft((d) => ({ ...d, cards: { ...d.cards, [index]: { ...EMPTY, ...d.cards?.[index], ...change } } }));
  return { draft, setDraft, setCard };
}

/** A reply's draft as it is right now, outside React: the canvas may have just marked a card. */
export function replyDraft(messageId: number): ReplyDraft {
  return { ...NO_REPLY, ...(readDraft(replyKey(messageId)) as Partial<ReplyDraft> | undefined) };
}

/** Mark a card as worked on the canvas (or not) from outside its reply: the canvas, as you draw in its area. */
export function setOnCanvas(card: CardRef, canvas: boolean): void {
  const d = replyDraft(card.messageId);
  if (!!d.cards[card.index]?.canvas === canvas) return;
  const next = { ...d, cards: { ...d.cards, [card.index]: { ...EMPTY, ...d.cards[card.index], canvas } } };
  writeDraft(replyKey(card.messageId), untouched(next) ? undefined : next);
}

/**
 * The card of a reply that's shown over the canvas (CardPin), which work drawn there outside every card's area is
 * for: the one the canvas was opened on or last picked there (`pinned`), or else the first not started, or else the
 * first with no answer yet (only thinking typed for it, say, while the others were answered in the chat).
 */
export function shownCard(
  cards: CheckPart[],
  messageId: number,
  pinned: CardRef | null,
  draft: ReplyDraft,
): CheckPart | undefined {
  const unanswered = (d: Draft | undefined) => !d || (d.choice === null && !d.answer.trim() && !d.canvas);
  return (
    cards.find(({ index }) => pinned?.messageId === messageId && pinned.index === index) ??
    cards.find(({ index }) => cardState(draft.cards[index]) === "untouched") ??
    cards.find(({ index }) => unanswered(draft.cards[index])) ??
    cards[0]
  );
}

const plain = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

// What makes a question the one it is, so the same one asked again is known and a different one never is: its math,
// code, numbers, operators and words, in order, so "the second derivative" isn't "the derivative", `x < y` isn't
// `x > y` and 3 + 4 isn't 3 - 4, and where its sentences end. A short lead-in before a colon ("Try again:", "Round 2,
// Q1:") isn't part of it; nor are words that don't change what's asked, and "show" asks what "prove" does.
const TOKEN =
  /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$|\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\]|`([^`\n]+)`|(\d+(?:\.\d+)?)|(\p{L}+)|([<>=+\-/%&|≤≥≠])|([.?!:;\n])/gu;
const LEAD_IN = /^([^$:\n]{1,48}):\s+(?=\S)/;
// What a lead-in is made of, besides numbers and labels like "Q1" or "(b)": never words of the question itself, as
// in "Which is larger: ...".
const LEAD_WORDS = new Set(
  "round question q problem part step attempt exercise try again once more one time let s lets same ok okay so now"
    .split(" "),
);
const leadWords = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const leadIn = (words: string[]) => words.every((w) => LEAD_WORDS.has(w) || /^\p{L}?\p{N}+\p{L}?$|^\p{L}$/u.test(w));
// Which one it is, by a lead-in's numbers and letters ("Step 2", "Part (b)", "Q1"): not a count of tries ("Round 2").
const TRIES = new Set(["round", "attempt", "try"]);
const labelOf = (words: string[]) => words.filter((w, i) => !LEAD_WORDS.has(w) && !TRIES.has(words[i - 1])).join(" ");
const FILLER = new Set(["a", "an", "the", "is", "are", "be", "s", "that", "this", "it", "its", "of", "one", "please"]);
const SAME_WORD: Record<string, string> = {
  show: "prove", verify: "prove", demonstrate: "prove",
  calculate: "compute", evaluate: "compute", find: "compute", determine: "compute",
};
// What a re-ask may add after the question without a full stop: the way to do it ("by induction").
const METHOD = new Set(["by", "using", "via"]);
// What a re-ask may put before the question without a colon ("Now show that", "OK, try to show that", "Using that,
// show that"): a few of these, from where a sentence starts.
const LEAD_ON = new Set([...LEAD_WORDS, "then", "next", "using", "with", "to", "and", "but", "well", "right", "go"]);

interface Identity {
  label: string; // its lead-in's label, if it has one
  tokens: string[]; // math as "$" and its source, code as "`" and its source, numbers, operators and words
  stops: boolean[]; // stops[i]: a sentence ends just before tokens[i] (or the question starts or ends there)
}

function identity(question: string): Identity {
  let text = question.trim();
  let label = "";
  const lead = LEAD_IN.exec(text);
  const words = lead ? leadWords(lead[1]) : [];
  if (lead && leadIn(words)) {
    text = text.slice(lead[0].length);
    label = labelOf(words);
  }
  const tokens: string[] = [];
  const stops = [true];
  for (const m of text.matchAll(TOKEN)) {
    if (m[9] !== undefined) {
      stops[tokens.length] = true;
      continue;
    }
    const math = m[1] ?? m[2] ?? m[3] ?? m[4];
    const word = m[7]?.toLowerCase();
    if (word !== undefined && FILLER.has(word)) continue;
    if (math !== undefined) tokens.push(`$${math.replace(/\s+/g, "")}`);
    else if (m[5] !== undefined) tokens.push(`\`${m[5].replace(/\s+/g, "")}`);
    else tokens.push(m[6] ?? m[8] ?? SAME_WORD[word!] ?? word!);
    stops[tokens.length] = false;
  }
  stops[tokens.length] = true;
  return { label, tokens, stops };
}

/**
 * Whether two cards are the same question, the second maybe worded a little differently: the same choices, and
 * one's math, numbers and words, in order, all of the other's but for what a re-ask may add at either end: a
 * lead-in that ends in a colon or a full stop or is a few words like "Now", a hint after the question ends, or "by
 * induction". A word swapped
 * ("smaller" for "larger") or put in ("second derivative", "continuous and differentiable") makes another question,
 * and so does another label ("Step 2:" after "Step 1:").
 */
function sameQuestion(a: CheckCard, b: CheckCard): boolean {
  const choices = (c: CheckCard) => [...new Set(c.choices.map(plain))].sort().join("\n");
  if (choices(a) !== choices(b)) return false;
  const x = identity(a.question);
  const y = identity(b.question);
  if (x.label && y.label && x.label !== y.label) return false;
  const [short, long] = x.tokens.length <= y.tokens.length ? [x, y] : [y, x];
  const n = short.tokens.length;
  if (!n) return long.tokens.length === 0;
  const way = (j: number) => METHOD.has(long.tokens[j]) && long.tokens.slice(j).every((t) => /^\p{L}/u.test(t));
  const ledIn = (i: number) => {
    for (let j = i - 1; j >= 0 && i - j <= 4 && LEAD_ON.has(long.tokens[j]); j--) if (long.stops[j]) return true;
    return false;
  };
  for (let i = 0; i + n <= long.tokens.length; i++) {
    if (!(long.stops[i] || ledIn(i)) || !short.tokens.every((t, j) => long.tokens[i + j] === t)) continue;
    if (long.stops[i + n] || way(i + n)) return true;
  }
  return false;
}

// A message asking for another problem ("Harder one", "Another idea", "Let me try the next one"): the cards after it
// are new, however like the last ones they look, unless the tutor says it asks one again. A question that only
// mentions one ("Will the next problem use this?") is a side question.
const NEW_PROBLEM =
  /\b(?:next|another|new|different|harder|easier|simpler|tougher)\s+(?:one|problem|question|exercise|idea|topic)s?\b/i;
// A card all words ("Work it out and give your final answer.", "Is the statement above true?") reads the same for
// any problem: the problem is in the text around it, so only the tutor can say it's asked again.
const wordsOnly = (c: CheckCard) =>
  [c.question, ...c.choices].every((text) => identity(text).tokens.every((t) => /^\p{L}/u.test(t)));

/** A reply asked again: the earlier reply, and its cards each card here repeats (by index). */
export interface AskedAgain {
  from: number; // the earlier reply's id
  cards: Record<number, CheckPart>; // this reply's card index -> the card it repeats there
}

/**
 * The cards a reply asks again. Sending anything but a reply's answers (Help, a question in the chat) closes its
 * cards, and once the tutor has answered that, it ends with the same card again, marked `again` (AGENTS.md,
 * "Question cards"): what you'd done for a card, typed, picked or drawn, goes on with it. That's the reply with
 * cards before this one, when nothing answered it, and a card there that's the same question (sameQuestion: the
 * tutor may word it a little differently, but a different question never takes your work). Without the mark, a card
 * all words never is (wordsOnly), nor is any after you asked for another problem (NEW_PROBLEM, not as a question).
 */
export function askedAgain(messages: Message[], messageId: number): AskedAgain | null {
  const at = messages.findIndex((m) => m.id === messageId);
  const now = at < 0 ? [] : checks(replyParts(chatText(messages[at].text)) ?? []);
  if (!now.length) return null;
  const replied = new Set<number>(); // replies whose answers were sent
  let askedNew = false; // you asked for another problem since
  for (let i = at - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user") {
      if (m.answers) replied.add(m.answers.message_id);
      else if (NEW_PROBLEM.test(m.text) && !m.text.includes("?")) askedNew = true;
      continue;
    }
    if (m.status !== "ready") continue;
    const before = checks(replyParts(chatText(m.text)) ?? []);
    if (!before.length) continue;
    if (replied.has(m.id)) return null;
    const cards: Record<number, CheckPart> = {};
    const taken = new Set<number>();
    for (const card of now) {
      const { again } = card.card;
      if (!again && (askedNew || wordsOnly(card.card))) continue;
      const open = before.filter((old) => !taken.has(old.index));
      const same = open.filter((old) => sameQuestion(card.card, old.card));
      // Marked but reworded: the one card left, or the card in its place when the tutor asks them all again.
      const placed = open.find((old) => old.index === card.index && before.length === now.length);
      const reworded = again ? (open.length === 1 ? open[0] : placed) : undefined;
      const best = same.find((old) => old.index === card.index) ?? same[0] ?? reworded; // the same place breaks a tie
      if (best) {
        cards[card.index] = best;
        taken.add(best.index);
      }
    }
    return Object.keys(cards).length ? { from: m.id, cards } : null;
  }
  return null;
}

/**
 * A reply that asks cards again starts from what you'd done for them in the reply before (askedAgain): your pick
 * (the same choice, wherever it is now), what you typed, how sure you were, and whether it was on the canvas, whose
 * area for it goes on too (CanvasBoard). Moved, not copied: the earlier reply is closed, so what this one takes
 * goes from its draft, and this one never takes it twice, even once you clear it. What no card here asks again
 * stays there. Only when this reply has no draft of its own yet.
 */
export function carryDraft(messages: Message[], messageId: number): void {
  if (readDraft(replyKey(messageId)) !== undefined) return;
  const again = askedAgain(messages, messageId);
  const kept = again && (readDraft(replyKey(again.from)) as Partial<ReplyDraft> | undefined);
  if (!again || !kept) return;
  const old = { ...NO_REPLY, ...kept };
  const now = checks(replyParts(chatText(messages.find((m) => m.id === messageId)?.text ?? "")) ?? []);
  const cards: Record<number, Draft> = {};
  for (const { index, card: c } of now) {
    const from = again.cards[index];
    const d = from && old.cards[from.index];
    if (!from || !d) continue;
    const was = d.choice === null ? undefined : from.card.choices[d.choice];
    const picked = was === undefined ? -1 : c.choices.findIndex((x) => plain(x) === plain(was));
    cards[index] = { ...EMPTY, ...d, choice: picked < 0 ? null : picked };
  }
  const next: ReplyDraft = { ...NO_REPLY, cards, reading: old.reading };
  if (!untouched(next)) writeDraft(replyKey(messageId), next);
  const taken = new Set(Object.values(again.cards).map((c) => c.index));
  const rest: ReplyDraft = {
    ...NO_REPLY,
    cards: Object.fromEntries(Object.entries(old.cards).filter(([index]) => !taken.has(Number(index)))),
  };
  writeDraft(replyKey(again.from), untouched(rest) ? undefined : rest);
}

/**
 * A reply's draft with its note moved into a card's lower box (thinking or questions). Replies used to have a box
 * of their own for a question or reflection; a note left in one would otherwise have nowhere to show.
 */
export function foldReading(d: Partial<ReplyDraft>, index: number): ReplyDraft {
  const r: ReplyDraft = { ...NO_REPLY, ...d };
  const note = r.reading.trim();
  if (!note) return r;
  const c = { ...EMPTY, ...r.cards[index] };
  const thinking = (c.thinking.trim() ? `${c.thinking.trimEnd()}\n\n${note}` : note).slice(0, 8000);
  return { ...r, reading: "", cards: { ...r.cards, [index]: { ...c, thinking } } };
}

/**
 * A reply's answers as sent: every card's current draft (one left alone reads as skipped), and the plan, when
 * the reply proposes one and you've taken it or asked for a change. `canvas`: whether this send carries a snapshot
 * of the canvas; without one, an answer marked as on the canvas goes as whatever was typed with it.
 */
export function buildAnswers(
  messageId: number,
  parts: Part[],
  draft: ReplyDraft,
  { plan = draft.plan, canvas = true }: { plan?: ReplyDraft["plan"]; canvas?: boolean } = {},
): Answers {
  const proposal = parts.some((p) => p.kind === "roadmap" && p.roadmap.at === null);
  return {
    message_id: messageId,
    cards: checks(parts).map(({ card: c, index }) => {
      const d: Draft = { ...EMPTY, ...draft.cards[index], ...(!canvas && { canvas: false }) };
      const choice = d.choice !== null && d.choice < c.choices.length ? d.choice : null;
      return {
        index,
        question: c.question,
        choice,
        answer: choice !== null ? c.choices[choice] : d.answer.trim(),
        thinking: d.thinking.trim(),
        confidence: answered(d) ? d.confidence : null,
        ...(d.canvas && { on_canvas: true }),
      };
    }),
    roadmap: proposal && plan.accepted !== null ? { accepted: plan.accepted, note: plan.note.trim() } : null,
    reading: draft.reading.trim(),
  };
}

/** The cards waiting on you: the newest tutor reply with cards in it, unless you've said anything since. */
export function openCards(messages: Message[]): { message: Message; parts: Part[] } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user") return null;
    if (m.status !== "ready") continue;
    const parts = replyParts(chatText(m.text));
    if (parts?.some((p) => p.kind === "check")) return { message: m, parts };
  }
  return null;
}

/**
 * A tutor's reply with cards in it: the cards where the tutor put them, and below, what sends their answers.
 * `reply` is the student's next message, if there is one: answers to these cards show in them, and any reply
 * at all closes them.
 *
 * In a Tutor session (which has a canvas link) a card can also be worked on the canvas: "Work it on the canvas"
 * opens it there, and an answer that's on the canvas goes with a snapshot of it. So does any work on the canvas
 * not yet sent, unless you take the snapshot off.
 */
export function CardReply({ message, parts, reply }: { message: Message; parts: Part[]; reply: Message | undefined }) {
  const asker = useContext(DiagramAsk);
  const key = replyKey(message.id);
  const { draft, setDraft, setCard } = useReplyDraft(message.id);
  const { cards: drafts, plan, reading } = draft;
  const setPlan = (next: ReplyDraft["plan"]) => setDraft((d) => ({ ...d, plan: next }));
  const [sending, setSending] = useState(false);
  // `refused`: stopped before anything went up, for something to do here first (draw your work, say).
  const [problem, setProblem] = useState<{ text: string; refused: boolean } | null>(null);
  const sent = reply?.answers?.message_id === message.id ? reply.answers : null;
  const open = !reply && asker !== null; // the latest message, in a chat that can answer it
  // A send refused for something to do here is done with once the cards close: you sent something else instead.
  // One still going as they close, or one that went and failed (something else got there first), keeps its
  // problem, under them: it's these answers that didn't go.
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (!open && !sending && problem?.refused) setProblem(null);
  }
  const cards = checks(parts);
  const proposal = parts.some((p) => p.kind === "roadmap" && p.roadmap.at === null);

  // The session's canvas, for the cards still open: none on the board, nor with a model that can't see it.
  const linked = useCanvasLink();
  const link = open ? linked : null;
  const linkState = useCanvasLinkState(link);
  const agent = useAgent();
  const client = useQueryClient();
  // Only the session's model: the open card needn't render again for every poll of the session.
  const model = useQuery({ ...conversationQuery(link?.conversationId ?? null), select: (c) => c.model }).data;
  const canvas = link && !tutorProblem(agent.data, model, true) ? link : null;
  // Marked as on the canvas, with work in its area as far as the canvas knows: a mark left with nothing drawn for
  // it goes as typed, with no picture, so the chip doesn't promise one.
  const drawn = canvas
    ? cards.filter(({ index }) => drafts[index]?.canvas && canvas.hasWork({ messageId: message.id, index }))
    : [];
  // Beside the open canvas (its own chat), everything sent goes with the canvas already.
  const beside = linkState.visible;
  // Work on the canvas not sent yet goes along, unless you take it off; new work puts it back.
  const [dropped, setDropped] = useState(false);
  const [changed, setChanged] = useState(linkState.changed);
  if (changed !== linkState.changed) {
    setChanged(linkState.changed);
    setDropped(false);
  }
  const snapshot = canvas !== null && !beside && (drawn.length > 0 || (linkState.changed && !dropped));
  const busy = sending || (asker?.busy ?? true) || linkState.busy;

  const set = (index: number, change: Partial<Draft>) => setCard(index, change);

  // Once these answers are sent, the draft is done with. Anything else you send (Help, a question of your own)
  // closes the cards but keeps it: the tutor then asks the same card again, which takes it over (carryDraft). A
  // draft no card ever takes is let go of after a month (drafts.ts).
  useEffect(() => {
    if (sent) clearDraft(key);
  }, [sent, key]);

  // A card asked again after you'd sent something else starts from what you'd done for it.
  const session = linked?.conversationId ?? null;
  useEffect(() => {
    const c = open && session !== null ? client.getQueryData(conversationQuery(session).queryKey) : undefined;
    if (c) carryDraft(c.messages, message.id);
  }, [open, session, message.id, client]);

  // A note kept from when a reply had a box of its own for questions goes into its first card's box, where
  // questions go now, so it can still be seen and changed before it's sent.
  const first = cards[0]?.index;
  useEffect(() => {
    if (open && reading.trim() && first !== undefined) setDraft((d) => foldReading(d, first));
  }, [open, reading, first, setDraft]);

  const send = async (roadmapAnswer = plan) => {
    if (!asker || busy) return;
    // What you drew a moment ago counts: the canvas catches up first, marking the cards it's for.
    canvas?.workIn();
    const now = replyDraft(message.id);
    const answers = buildAnswers(message.id, parts, now, { plan: roadmapAnswer, canvas: canvas !== null });
    const onCanvas = canvas ? cards.filter(({ index }) => now.cards[index]?.canvas) : [];
    setSending(true);
    setProblem(null);
    if (canvas && (snapshot || onCanvas.length > 0)) {
      // Through the canvas, which takes the snapshot of all of it (mounting it out of sight first if it has to).
      const refs = onCanvas.map(({ index }) => ({ messageId: message.id, index }));
      // Should none of those turn out to have anything drawn for them, a picture of it all goes only if your new
      // work was to go along anyway.
      const whole = beside || (linkState.changed && !dropped);
      try {
        const where = beside ? "canvas" : "chat";
        const requireSnapshot = refs.length > 0;
        await canvas.send({ kind: "chat", text: "", answers, where, requireSnapshot, cards: refs, whole });
      } catch (e) {
        // Nothing drawn for them after all: they go as answered here.
        if (e instanceof AsTyped) await asker.ask("", e.answers);
        else setProblem({ text: `Couldn't send: ${(e as Error).message}`, refused: e instanceof Refusal });
      }
    } else await asker.ask("", answers);
    setSending(false);
  };

  // An answer marked as on the canvas counts only where it can go with the canvas.
  const count = cards.filter(({ index }) =>
    answered(canvas ? drafts[index] : { ...EMPTY, ...drafts[index], canvas: false }),
  ).length;
  const ready = count > 0 || (proposal && plan.accepted !== null && (plan.accepted || !!plan.note.trim()));
  const lone = cards.length === 1 && first !== undefined ? drafts[first] : undefined;
  // One card with only its lower box filled in: a question or an attempt, not yet an answer.
  const noteOnly = count === 1 && lone?.choice === null && !lone.answer.trim() && !lone.canvas;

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
            // A closed card shows what was sent, if anything: not a draft kept for it being asked again.
            draft={open ? { ...EMPTY, ...drafts[p.index] } : EMPTY}
            sent={sent ? (sent.cards.find((a) => a.index === p.index) ?? null) : null}
            state={sent ? "sent" : open ? "open" : "closed"}
            onChange={(change) => set(p.index, change)}
            onCanvas={canvas ? () => canvas.openCanvas({ messageId: message.id, index: p.index }) : undefined}
          />
        ) : (
          <RoadmapLine
            key={i}
            roadmap={p.roadmap}
            sent={sent?.roadmap ?? null}
            open={open}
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
          {snapshot && (
            <span
              className="card-chip card-shot"
              title={
                drawn.length
                  ? "Your answer is on the canvas, so a snapshot of it goes along"
                  : "Your new work on the canvas goes along"
              }
            >
              <CanvasIcon /> Canvas snapshot
              {!drawn.length && (
                <button
                  type="button"
                  className="card-chip-remove"
                  aria-label="Don't send the canvas"
                  onClick={() => setDropped(true)}
                >
                  <CloseIcon />
                </button>
              )}
            </span>
          )}
          <button type="button" className="pill-button" disabled={!ready || busy} onClick={() => void send()}>
            {sending
              ? "Sending…"
              : noteOnly
                ? "Send"
                : cards.length === 1
                  ? "Send answer"
                  : count < cards.length && count > 0
                    ? `Send ${count} of ${cards.length} answers`
                    : `Send ${cards.length} answers`}
          </button>
          {problem && (
            <p role="alert" className="problem card-send-problem">
              {problem.text}
            </p>
          )}
        </div>
      )}
      {/* A send that failed as the cards closed (something else got there first): what you'd done is kept. */}
      {!open && problem && (
        <p role="alert" className="problem card-send-problem">
          {problem.text} Your answers are kept for when the tutor asks again.
        </p>
      )}
    </div>
  );
}

/** What the box under a card's answer asks for, when the tutor didn't say: everything but the answer goes there. */
export const THINKING = "How you got there, or anything to ask.";

function Card({
  card: c,
  draft,
  sent,
  state,
  onChange,
  onCanvas: work,
}: {
  card: CheckCard;
  draft: Draft;
  sent: CardAnswer | null;
  state: "open" | "sent" | "closed";
  onChange: (change: Partial<Draft>) => void;
  onCanvas?: () => void; // open the canvas on this card: where there's a canvas to work it on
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
        {live && work && (
          <button
            type="button"
            className="text-button check-to-canvas"
            title="Work it by hand: the tutor sees your work"
            onClick={work}
          >
            <CanvasIcon /> Work it on the canvas
          </button>
        )}
      </header>
      <div id={`${id}-q`} className="check-question">
        <Markdown text={c.question} />
      </div>
      {c.choices.length > 0 ? (
        <Choices
          card={c}
          picked={shown.choice}
          live={live}
          labelledBy={`${id}-q`}
          onPick={(choice) => onChange({ choice })}
        />
      ) : live ? (
        <label className="check-field">
          <span className="field-label">{draft.canvas ? "Your answer (optional)" : "Your answer"}</span>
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
      {live && draft.canvas && work && (
        <p className="card-chip card-on-canvas">
          <CanvasIcon /> Answer: on the canvas
          <button
            type="button"
            className="card-chip-remove"
            aria-label="Not on the canvas"
            onClick={() => onChange({ canvas: false })}
          >
            <CloseIcon />
          </button>
        </p>
      )}
      {live ? (
        <>
          <label className="check-field">
            <span className="field-label">Your thinking or questions</span>
            <textarea
              rows={2}
              value={draft.thinking}
              maxLength={8000}
              placeholder={c.placeholder ?? THINKING}
              onChange={(e) => onChange({ thinking: e.target.value })}
            />
            <MathPreview text={draft.thinking} />
          </label>
          <Confidence value={draft.confidence} onChange={(confidence) => onChange({ confidence })} />
        </>
      ) : sent ? (
        <div className="check-said">
          {sent.on_canvas && <p className="check-on-canvas">On the canvas</p>}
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

/** A multiple-choice card's choices, lettered. */
export function Choices({ card: c, picked, live, labelledBy, onPick }: {
  card: CheckCard;
  picked: number | null;
  live: boolean;
  labelledBy: string;
  onPick: (choice: number) => void;
}) {
  return (
    <div className="check-choices" role="radiogroup" aria-labelledby={labelledBy}>
      {c.choices.map((choice, i) => (
        <button
          key={i}
          type="button"
          role="radio"
          aria-checked={picked === i}
          className="check-choice"
          disabled={!live}
          onClick={() => onPick(i)}
        >
          <span className="check-letter" aria-hidden="true">
            {letter(i)}
          </span>
          <Markdown text={choice} />
        </button>
      ))}
    </div>
  );
}

const SURE = ["a guess", "unsure", "a coin flip", "fairly sure", "sure", "certain"];
const sureWord = (v: number) => SURE[v <= 10 ? 0 : v < 45 ? 1 : v <= 55 ? 2 : v < 80 ? 3 : v < 100 ? 4 : 5];

/** How sure you are that your answer is right, as a chance. Unset until you touch it. */
export function Confidence({ value, onChange }: { value: number | null; onChange: (v: number) => void }) {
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

/**
 * Where a Tutor session shows its roadmap at full size: the side panel beside the chat (TutorPage), when it's on
 * screen. Without one (a phone, the canvas's chat, the board), a roadmap opens in place in the chat.
 */
export const RoadmapHost = createContext<{ show: () => void } | null>(null);

/** A roadmap's steps: done, now and later once teaching has started; each with its detail while it's a plan. */
function RoadmapSteps({ roadmap: r }: { roadmap: Roadmap }) {
  const progress = r.at !== null;
  return (
    <>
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
    </>
  );
}

/**
 * A proposed roadmap in the chat: one line, so it doesn't push the teaching down. It opens the side panel, or
 * with none, its steps in place. A plan waiting on you also has its buttons here, and with no side panel starts
 * open. (Progress through the plan isn't in the chat: useReplyParts leaves it to the panel.)
 */
function RoadmapLine({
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
  const host = useContext(RoadmapHost);
  const [expanded, setExpanded] = useState(open);
  // Taking a plan fits on its line; a change you asked for keeps a line of its own, with what you said.
  let verdict: ReactNode = null;
  if (sent && !sent.accepted) {
    verdict = sent.note ? (
      <>
        You asked for a change: “<MathText text={sent.note} />”
      </>
    ) : (
      "You asked for a change."
    );
  }
  return (
    <section className="roadmap roadmap-line" aria-label="Proposed plan">
      <button
        type="button"
        className="roadmap-summary"
        aria-expanded={host ? undefined : expanded}
        title={host ? "Show the roadmap beside the chat" : undefined}
        onClick={() => (host ? host.show() : setExpanded(!expanded))}
      >
        <span className="check-label">Roadmap</span>
        <span className="roadmap-summary-text">
          {r.steps.length} {r.steps.length === 1 ? "step" : "steps"}
          {r.goal && ` ${toGoal(r.goal)}`}
        </span>
        {sent?.accepted && <span className="roadmap-tag">Taken</span>}
        <span className="roadmap-view">{!host && expanded ? "Hide" : "View"}</span>
      </button>
      {!host && expanded && (
        <div className="roadmap-inline">
          <RoadmapSteps roadmap={r} />
        </div>
      )}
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

type RoadmapPart = Extract<Part, { kind: "roadmap" }>;

/** "to Build a notesheet" reads as "to build a notesheet"; "to CSE 410's labs" stays. */
const toGoal = (goal: string) => `to ${goal.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase())}`;
const goalLine = (goal: string) => `T${toGoal(goal).slice(1)}`; // on a line of its own

/** A conversation's latest roadmap, the message it's in, and the student's message after it, if any. */
export function latestRoadmap(messages: Message[]): { message: Message; roadmap: Roadmap; reply: Message | undefined } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant" || m.status !== "ready") continue;
    const part = splitReply(chatText(m.text)).findLast((p): p is RoadmapPart => p.kind === "roadmap");
    if (part) return { message: m, roadmap: part.roadmap, reply: messages[i + 1] };
  }
  return null;
}

/**
 * The session's latest roadmap beside the chat (the Tutor page's side panel), opened and closed like a
 * disclosure. A new plan waiting on you opens it, without changing whether it starts open next time.
 */
export function RoadmapPanel({
  messages,
  open,
  onOpen,
}: {
  messages: Message[];
  open: boolean;
  onOpen: (open: boolean, remember: boolean) => void;
}) {
  const latest = useMemo(() => latestRoadmap(messages), [messages]);
  const waiting = !!latest && latest.roadmap.at === null && !latest.reply;
  const id = latest?.message.id;
  useEffect(() => {
    if (waiting) onOpen(true, false);
  }, [waiting, id, onOpen]);
  if (!latest) return null;
  const { roadmap: r, reply, message } = latest;
  const taken = reply?.answers?.message_id === message.id ? reply.answers.roadmap : null;
  const state =
    r.at !== null ? `Step ${r.at} of ${r.steps.length}` : waiting ? "Proposed" : taken?.accepted ? "Taken" : taken ? "Changing" : "Proposed";
  return (
    <details
      className="roadmap-panel"
      open={open}
      // Fires for React's own changes too: only a click (the panel now differs from `open`) is remembered.
      onToggle={(e) => e.currentTarget.open !== open && onOpen(e.currentTarget.open, true)}
    >
      <summary className="map-link">
        <RouteIcon /> Roadmap <span className="roadmap-panel-state">{state}</span>
      </summary>
      <div className="roadmap-panel-body">
        {r.goal && <p className="roadmap-goal">{goalLine(r.goal)}</p>}
        <RoadmapSteps roadmap={r} />
        {waiting && <p className="roadmap-goal">Take it or change it in the chat.</p>}
      </div>
    </details>
  );
}

/**
 * Your message that answered a reply's cards: what you sent beyond the cards (which show your answers), and the
 * snapshot of the canvas that went with it, when one did.
 */
export function SentAnswers({ answers: a, photos = [] }: { answers: Answers; photos?: string[] }) {
  const given = a.cards.filter(answered).length;
  const skipped = a.cards.length - given;
  const drawn = a.cards.filter((c) => c.on_canvas);
  return (
    <div className="answers-sent">
      {photos.length > 0 && (
        <span className="msg-photos">
          {photos.map((id) => (
            <a key={id} href={photoUrl(id)} target="_blank" rel="noreferrer">
              <img src={photoUrl(id)} alt="Your work on the canvas, as sent" loading="lazy" />
            </a>
          ))}
        </span>
      )}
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
      {drawn.length > 0 && (
        <p>
          {a.cards.length === 1
            ? "On the canvas"
            : `On the canvas: ${drawn.map((c) => cardLabel({ messageId: a.message_id, index: c.index })).join(", ")}`}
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

/**
 * A reply cut into its parts when it has cards or a roadmap, which need CardReply rather than plain markdown.
 * Only a plan to take stays in the chat: where the teaching is (a roadmap with `at`) shows in RoadmapPanel.
 */
export function useReplyParts(text: string): Part[] | null {
  return useMemo(() => replyParts(text), [text]);
}

/** useReplyParts, outside React. */
export function replyParts(text: string): Part[] | null {
  const parts = splitReply(text);
  if (!parts.some((p) => p.kind !== "md")) return null;
  return parts.filter((p) => p.kind !== "roadmap" || p.roadmap.at === null);
}
