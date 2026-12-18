import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type { Message } from "../api";
import {
  answered,
  askedAgain,
  buildAnswers,
  cardState,
  carryDraft,
  checks,
  Choices,
  Confidence,
  EMPTY,
  type Part,
  replyDraft,
  replyParts,
  shownCard,
  THINKING,
  useReplyDraft,
} from "../agent/Cards";
import { Markdown } from "../agent/Markdown";
import { MathPreview } from "../agent/MathText";
import { type CanvasLink, cardLabel, type CardRef } from "./link";
import { parseReply } from "./reply";

/** What's pinned over the canvas: the questions waiting on you, or else the problem the tutor put there. */
export type Pinned = { kind: "cards"; message: Message; parts: Part[] } | { kind: "problem"; markdown: string } | null;

/**
 * What to pin, from the session as it is now (never from what the canvas saved, which can be behind the chat):
 * the newest tutor reply with question cards, while you haven't replied to it; otherwise the newest problem the
 * tutor pinned with a canvas `problem`, unless cards came after it; otherwise nothing.
 */
export function whatToPin(messages: Message[]): Pinned {
  let problem: string | null = null;
  let replied = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user") {
      replied = true;
      continue;
    }
    if (m.status !== "ready") continue;
    const { chat, actions } = parseReply(m.text);
    problem ??= actions.findLast((a) => "problem" in a)?.problem ?? null;
    const parts = replyParts(chat);
    if (parts?.some((p) => p.kind === "check")) {
      if (!replied) return { kind: "cards", message: m, parts };
      break;
    }
  }
  return problem === null ? null : { kind: "problem", markdown: problem };
}

/**
 * The question you're working, pinned over the canvas so it stays in view; it collapses out of the way. It follows
 * the chat: a newer reply with cards takes its place, here or hidden. A reply with several cards has a tab for each,
 * and picking one brings its own area of the canvas into view. What you draw while a card shows here is that card's
 * work (CanvasBoard), and what you pick or type here is the same draft as the card in the chat. "Send my work"
 * sends the drawing as the answer to each card it's for, with anything picked or typed: nothing typed needed.
 */
export function CardPin({ messages, link, busy, problem, onClose }: {
  messages: Message[];
  link: CanvasLink;
  busy: boolean; // something is being sent, or the tutor is answering
  problem: string | null; // why the canvas can't ask the tutor
  onClose: () => void;
}) {
  const what = useMemo(() => whatToPin(messages), [messages]);
  // Cards asked again (after Help, say) start from what you'd done for them, here as in the chat, and the one you
  // were on stays the one shown.
  const asked = what?.kind === "cards" ? what.message.id : null;
  useEffect(() => {
    if (asked === null) return;
    carryDraft(messages, asked);
    const was = link.getState().pinned;
    if (!was || was.messageId === asked) return;
    const again = askedAgain(messages, asked);
    if (!again || again.from !== was.messageId) return;
    const index = Object.entries(again.cards).find(([, c]) => c.index === was.index)?.[0];
    if (index !== undefined) link.pin({ messageId: asked, index: Number(index) });
  }, [messages, asked, link]);
  if (!what) return null;
  if (what.kind === "problem") return <ProblemPin markdown={what.markdown} />;
  return (
    <CardsPin
      key={what.message.id}
      message={what.message}
      parts={what.parts}
      link={link}
      busy={busy}
      problem={problem}
      onClose={onClose}
    />
  );
}

const STATE_WORDS = { untouched: "not started", drafted: "answered here", canvas: "on the canvas" } as const;

function CardsPin({ message, parts, link, busy, problem, onClose }: {
  message: Message;
  parts: Part[];
  link: CanvasLink;
  busy: boolean;
  problem: string | null;
  onClose: () => void;
}) {
  const id = useId();
  const pinnedNow = () => link.getState().pinned;
  const pinned = useSyncExternalStore(link.subscribe, pinnedNow, pinnedNow);
  const visibleNow = () => link.getState().visible;
  const visible = useSyncExternalStore(link.subscribe, visibleNow, visibleNow);
  const { draft, setCard } = useReplyDraft(message.id);
  const cards = checks(parts);
  const [open, setOpen] = useState(true);
  const [noting, setNoting] = useState<number | null>(null); // the card whose note boxes are open
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Opening the canvas again opens the card too: it's the question you're coming back to.
  const [shownBefore, setShownBefore] = useState(visible);
  if (shownBefore !== visible) {
    setShownBefore(visible);
    if (visible) setOpen(true);
  }
  // The card the canvas was opened on (or last picked here), or else the first you haven't started.
  const shown = shownCard(cards, message.id, pinned, draft) ?? cards[0];
  const ref = (index: number): CardRef => ({ messageId: message.id, index });
  const d = { ...EMPTY, ...draft.cards[shown.index] };
  const c = shown.card;
  // Changing a card here keeps it the one shown, even once it no longer is the first not started.
  const change = (next: Partial<typeof d>) => {
    link.pin(ref(shown.index));
    setCard(shown.index, next);
  };

  // On a phone the open card covers much of the canvas: it folds away as you start on the drawing, and opens again
  // from its tabs (or its toggle).
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    const pin = section.current;
    const stage = pin?.parentElement;
    if (!open || !pin || !stage) return;
    const away = (e: PointerEvent) => {
      if (!pin.contains(e.target as Node) && stage.querySelector(".excalidraw--mobile")) setOpen(false);
    };
    stage.addEventListener("pointerdown", away, true);
    return () => stage.removeEventListener("pointerdown", away, true);
  }, [open]);

  const send = async () => {
    if (busy || sending) return;
    const card = ref(shown.index);
    // What you drew a moment ago counts: the canvas catches up first, marking each card it's for. This card
    // goes as on the canvas only with work in its area; a pick or an answer typed here, with nothing drawn for
    // it, goes as it is.
    const work = link.workIn(card);
    let now = replyDraft(message.id);
    if (work === "drawn" && !now.cards[shown.index]?.canvas) {
      now = { ...now, cards: { ...now.cards, [shown.index]: { ...EMPTY, ...now.cards[shown.index], canvas: true } } };
      setCard(shown.index, { canvas: true });
    }
    if (!cards.some(({ index }) => answered(now.cards[index]))) {
      setError(work === "empty" ? `Nothing drawn for ${cardLabel(card)} yet.` : "Draw your work first.");
      setOpen(true); // where it says so
      return;
    }
    const drawn = cards.filter(({ index }) => now.cards[index]?.canvas).map(({ index }) => ref(index));
    link.pin(card);
    setSending(true);
    setError(null);
    try {
      const answers = buildAnswers(message.id, parts, now);
      await link.send({
        kind: "chat",
        text: "",
        answers,
        where: "canvas",
        requireSnapshot: !!drawn.length,
        cards: drawn,
      });
      link.pin(null);
    } catch (e) {
      setError((e as Error).message);
      setOpen(true);
    } finally {
      setSending(false);
    }
  };
  const sendButton = (className: string, label: string) => (
    <button
      type="button"
      className={className}
      disabled={busy || sending || !!problem}
      title={problem ?? "Sends what you drew for these questions, with anything picked or typed"}
      onClick={() => void send()}
    >
      {sending ? "Sending…" : label}
    </button>
  );

  // The reply's cards go together: say which would go unanswered, once one of them is answered.
  const skips = cards.filter(({ index }) => !answered(draft.cards[index]));
  return (
    <section
      ref={section}
      className={open ? "card-pin" : "card-pin collapsed"}
      aria-label="The question you're working"
    >
      <div className="card-pin-head">
        <button type="button" className="card-pin-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          {c.label ?? (c.choices.length ? "Question" : "Your turn")}
        </button>
        <div className="card-pin-tabs" role="tablist" aria-label="Questions in this reply">
          {cards.map(({ index }) => {
            const state = cardState(draft.cards[index]);
            const label = cardLabel(ref(index));
            return (
              <button
                key={index}
                type="button"
                role="tab"
                aria-selected={index === shown.index}
                aria-label={`${label}, ${STATE_WORDS[state]}`}
                title={`${label}: ${STATE_WORDS[state]}. Shows its own space on the canvas.`}
                className={`card-pin-tab card-pin-${state}`}
                onClick={() => {
                  link.pin(ref(index));
                  link.focusCard(ref(index));
                  setOpen(true);
                  setError(null);
                }}
              >
                {label}
              </button>
            );
          })}
        </div>
        {/* Folded away while you draw: sending your work is still a tap. */}
        {!open && sendButton("pill-button card-pin-send", "Send")}
      </div>
      {open && (
        <div className="card-pin-body" role="tabpanel" aria-labelledby={`${id}-q`}>
          <div id={`${id}-q`} className="check-question">
            <Markdown text={c.question} />
          </div>
          {c.choices.length > 0 && (
            <Choices card={c} picked={d.choice} live labelledBy={`${id}-q`} onPick={(choice) => change({ choice })} />
          )}
          {noting === shown.index || d.answer || d.thinking ? (
            <>
              {!c.choices.length && (
                <label className="check-field">
                  <span className="field-label">Your answer (optional)</span>
                  <textarea
                    rows={1}
                    value={d.answer}
                    maxLength={8000}
                    onChange={(e) => change({ answer: e.target.value })}
                  />
                  <MathPreview text={d.answer} />
                </label>
              )}
              <label className="check-field">
                <span className="field-label">Your thinking or questions (optional)</span>
                <textarea
                  rows={2}
                  value={d.thinking}
                  maxLength={8000}
                  placeholder={c.placeholder ?? THINKING}
                  onChange={(e) => change({ thinking: e.target.value })}
                />
                <MathPreview text={d.thinking} />
              </label>
            </>
          ) : (
            <button type="button" className="text-button card-pin-note" onClick={() => setNoting(shown.index)}>
              Add a note
            </button>
          )}
          <Confidence value={d.confidence} onChange={(confidence) => change({ confidence })} />
          {error && (
            <p role="alert" className="problem">
              {error}
            </p>
          )}
          <div className="card-pin-actions">
            {sendButton("pill-button", "Send my work")}
            {skips.length > 0 && skips.length < cards.length && (
              <span className="card-pin-count">Skips {skips.map(({ index }) => cardLabel(ref(index))).join(", ")}</span>
            )}
            <button
              type="button"
              className="text-button"
              onClick={() => {
                // Not on the canvas any more, so the chat's card doesn't send it as such: what you drew still
                // goes along with your answers, unless you take it off there. What was drawn a moment ago is
                // looked at first, so it doesn't mark the card again once you're gone.
                link.workIn();
                setCard(shown.index, { canvas: false });
                link.pin(null);
                onClose();
              }}
            >
              Answer in the chat instead
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

/** The problem the tutor pinned over the canvas, when no question is waiting on you. */
function ProblemPin({ markdown }: { markdown: string }) {
  const [open, setOpen] = useState(true);
  return (
    <section className={open ? "card-pin" : "card-pin collapsed"} aria-label="The problem">
      <div className="card-pin-head">
        <button type="button" className="card-pin-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          Problem
        </button>
      </div>
      {open && (
        <div className="card-pin-body">
          <Markdown text={markdown} />
        </div>
      )}
    </section>
  );
}
