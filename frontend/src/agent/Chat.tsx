import { useEffect, useRef, useState, type ReactNode } from "react";

import { api, photoUrl, type Answers, type Message } from "../api";
import { chatText } from "../canvas/reply";
import { Link } from "../router";
import { CameraIcon, CloseIcon } from "../ui/icons";
import { CardReply, SentAnswers, useReplyParts } from "./Cards";
import { useDraft } from "./drafts";
import { useAgent, useAsk, useConversation } from "./hooks";
import { Markdown } from "./Markdown";
import { MathPreview, MathText } from "./MathText";
import { modelLabel, tutorProblem } from "./Models";
import { DiagramAsk, type DiagramAsker } from "./Viz";

/**
 * A conversation with the agent: its messages, and a box to ask the next question. With no
 * conversation yet, the first question starts one (about `itemId`, if given). The Tutor page
 * shows the same conversations full size.
 */
export function Chat({ conversationId, onStarted, itemId, placeholder }: {
  conversationId: number | null;
  onStarted: (id: number) => void;
  itemId?: number;
  placeholder: string;
}) {
  const agent = useAgent();
  const conv = useConversation(conversationId);
  const ask = useAsk();
  const end = useRef<HTMLDivElement>(null);
  const count = conv.data?.messages.length ?? 0;
  const seen = useRef(count);

  // Follow new messages as they arrive, but don't jump the page when a conversation first loads.
  useEffect(() => {
    if (count > seen.current) end.current?.scrollIntoView({ block: "nearest" });
    seen.current = count;
  }, [count]);

  const messages = conversationId === null ? [] : (conv.data?.messages ?? []);
  const answering = messages.at(-1)?.status === "running";
  const problem = tutorProblem(agent.data, conv.data?.model);
  const busy = answering || ask.isPending || !!problem;
  const askAgain = (text: string, answers?: Answers) => sent(ask.mutateAsync({ id: conversationId, text, answers }));

  return (
    <div className="chat">
      {messages.length > 0 && (
        <MessageList messages={messages} model={conv.data?.model} ask={{ ask: askAgain, busy }} />
      )}
      <div ref={end} />
      {problem ? (
        <p className="quiet">{problem} {agent.data?.enabled && (conversationId === null
          ? "Choose another model in the header." : "Switch models on the Tutor page.")}</p>
      ) : (
        <Composer
          draftKey={conversationId === null ? `new-chat:${itemId ?? "any"}` : `conversation:${conversationId}`}
          placeholder={placeholder}
          busy={busy}
          onSend={(text, _photos, done) =>
            ask.mutate(
              { id: conversationId, text, start: { itemId } },
              {
                onSuccess: (c) => {
                  done();
                  if (conversationId === null) onStarted(c.id);
                },
              },
            )
          }
        />
      )}
      {ask.isError && <p className="problem">{ask.error.message}</p>}
      {conversationId !== null && (
        <Link to={`/tutor/${conversationId}`} className="text-button chat-open">
          Continue on the Tutor page
        </Link>
      )}
    </div>
  );
}

/**
 * A conversation's messages. `ask` sends it another: a broken diagram's "Ask the tutor to fix it", and the
 * answers to a reply's question cards.
 */
export function MessageList({ messages, model, ask }: { messages: Message[]; model?: string | null; ask?: DiagramAsker }) {
  const agent = useAgent();
  // Show handoffs even when the very first message used another model for a photo or a canvas.
  const selected = model ?? agent.data?.tutor_model;
  const authors = new Set(messages.flatMap((m) => (m.role === "assistant" && m.model ? [m.model] : [])));
  if (selected) authors.add(selected);
  return (
    <DiagramAsk.Provider value={ask ?? null}>
      <ol className="chat-messages">
        {messages.map((m, i) => (
          <li key={m.id} className={`msg msg-${m.role}${m.answers ? " msg-answers" : ""}`}>
            {m.role === "user" ? (
              <Mine message={m} />
            ) : m.status === "running" ? (
              <p className="working">Thinking. When it reads course documents this can take a minute or two</p>
            ) : m.status === "error" ? (
              <p className="problem">{m.error}</p>
            ) : (
              <>
                <Reply message={m} reply={messages[i + 1]} />
                {authors.size > 1 && m.model && <p className="msg-model">{modelLabel(m.model, agent.data?.models)}</p>}
              </>
            )}
          </li>
        ))}
      </ol>
    </DiagramAsk.Provider>
  );
}

/** The student's message: its photos and words, or, for answers to question cards, what was sent beyond them. */
function Mine({ message: m }: { message: Message }) {
  if (m.answers) return <SentAnswers answers={m.answers} />;
  return (
    <>
      {m.photos.length > 0 && (
        <span className="msg-photos">
          {m.photos.map((id) => (
            <a key={id} href={photoUrl(id)} target="_blank" rel="noreferrer">
              <img src={photoUrl(id)} alt="Attached photo" loading="lazy" />
            </a>
          ))}
        </span>
      )}
      <p>
        <MathText text={m.text} />
      </p>
    </>
  );
}

/** A tutor's reply: markdown, with its question cards and roadmap when it has them (Cards.tsx). */
function Reply({ message, reply }: { message: Message; reply: Message | undefined }) {
  const text = chatText(message.text);
  const parts = useReplyParts(text);
  return parts ? <CardReply message={message} parts={parts} reply={reply} /> : <Markdown text={text} />;
}

/** Whether a message went: its error shows where the chat shows the mutation's. */
export const sent = (sending: Promise<unknown>): Promise<boolean> => sending.then(() => true, () => false);

const MAX_PHOTOS = 4;

interface Attaching {
  key: string;
  preview: string; // object URL of the picked file, or once sent to the server, its address there
  id?: string; // once uploaded
  error?: string;
}

/** What's in a reply box before it's sent: kept under its `draftKey` (drafts.ts). Photos once uploaded. */
interface ComposerDraft {
  text: string;
  photos: string[];
}

const NO_DRAFT: ComposerDraft = { text: "", photos: [] };
const unwritten = (d: ComposerDraft) => !d.text && !d.photos.length;

/**
 * The question box. Enter sends, Shift+Enter starts a new line. `done` clears it once sent.
 * With `photos`, a camera button attaches up to four photos (on a phone it offers the camera);
 * each uploads as soon as it's picked, and a message can be just photos (sent as `photoOnlyText`).
 * `tools` are more buttons, stacked above it. What you type, and the photos once uploaded, are a draft kept
 * under `draftKey` until sent, so leaving the page doesn't lose them; math in it shows drawn above the box.
 */
export function Composer({
  draftKey,
  onSend,
  busy,
  placeholder,
  rows = 2,
  label = "Your question",
  autoFocus = false,
  photos = false,
  photoOnlyText = "Here's my work.",
  submitLabel = "Send",
  tools,
}: {
  draftKey: string;
  onSend: (text: string, photos: string[], done: () => void) => void;
  busy: boolean;
  placeholder: string;
  rows?: number;
  label?: string;
  autoFocus?: boolean;
  photos?: boolean;
  photoOnlyText?: string;
  submitLabel?: string;
  tools?: ReactNode;
}) {
  const [draft, setDraft] = useDraft(draftKey, NO_DRAFT, unwritten);
  const { text, photos: ready } = { ...NO_DRAFT, ...draft };
  const setText = (next: string) => setDraft((d) => ({ ...d, text: next }));
  const [pending, setPending] = useState<Attaching[]>([]); // still uploading, or failed
  const picker = useRef<HTMLInputElement>(null);
  const previews = useRef(new Map<string, string>()); // photo id → object URL, for photos picked here
  useEffect(() => {
    const urls = previews.current;
    return () => urls.forEach((url) => URL.revokeObjectURL(url));
  }, []);

  const attached: Attaching[] = [
    ...ready.map((id) => ({ key: id, id, preview: previews.current.get(id) ?? photoUrl(id) })),
    ...pending,
  ];
  const uploading = pending.some((a) => !a.error);
  const blocked = !photos && attached.length > 0;

  const pick = (files: FileList | null) => {
    for (const file of [...(files ?? [])].slice(0, MAX_PHOTOS - attached.length)) {
      const key = `${file.name}-${file.size}-${Math.random()}`;
      const preview = URL.createObjectURL(file);
      setPending((list) => [...list, { key, preview }]);
      api.uploadPhoto(file).then(
        (photo) => {
          previews.current.set(photo.id, preview);
          setPending((list) => list.filter((a) => a.key !== key));
          setDraft((d) => ({ ...d, photos: [...d.photos, photo.id] })); // into the draft, even if you've left
        },
        (e: Error) => {
          URL.revokeObjectURL(preview);
          setPending((list) => list.map((a) => (a.key === key ? { ...a, error: e.message } : a)));
        },
      );
    }
    if (picker.current) picker.current.value = "";
  };
  const unattach = (a: Attaching) =>
    a.id
      ? setDraft((d) => ({ ...d, photos: d.photos.filter((id) => id !== a.id) }))
      : setPending((list) => list.filter((p) => p.key !== a.key));

  const send = () => {
    const question = text.trim() || (ready.length ? photoOnlyText : "");
    if ((!question && !ready.length) || busy || uploading || blocked) return;
    onSend(question, ready, () => {
      setDraft(NO_DRAFT);
      setPending([]);
    });
  };
  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      {attached.length > 0 && (
        <ul className="attaching" aria-label="Photos to send">
          {attached.map((a) => (
            <li key={a.key} className={a.error ? "attaching-failed" : a.id ? undefined : "attaching-busy"} title={a.error}>
              <img src={a.preview} alt="" />
              {!a.id && <span className="attaching-state">{a.error ? "Failed" : "Uploading"}</span>}
              <button type="button" className="attaching-remove" aria-label="Remove this photo" onClick={() => unattach(a)}>
                <CloseIcon />
              </button>
            </li>
          ))}
        </ul>
      )}
      {blocked && <p role="alert" className="problem">Remove the photos or switch to a model that can see them.</p>}
      <MathPreview text={text} />
      {(photos || tools) && (
        <div className={tools ? "composer-tools stacked" : "composer-tools"}>
          {tools}
          {photos && (
            <>
              <input ref={picker} type="file" accept="image/*" multiple hidden onChange={(e) => pick(e.target.files)} />
              <button
                type="button"
                className="icon-button composer-photo"
                aria-label="Attach a photo of your work"
                title="Attach a photo of your work"
                disabled={attached.length >= MAX_PHOTOS}
                onClick={() => picker.current?.click()}
              >
                <CameraIcon />
              </button>
            </>
          )}
        </div>
      )}
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
        rows={rows}
        maxLength={8000}
        placeholder={placeholder}
        aria-label={label}
        autoFocus={autoFocus}
      />
      <button type="submit" className="pill-button" disabled={(!text.trim() && !ready.length) || busy || uploading || blocked}>
        {submitLabel}
      </button>
    </form>
  );
}
