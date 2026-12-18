import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { forgetConversation, useConversations, useDeleteConversation } from "../agent/hooks";
import { Chat } from "../pages";
import { Retry, WhenLoaded } from "../preloadable";
import { TrashIcon } from "../ui/icons";

export type AskOptions = Record<string, never>;

export const askDefaults: AskOptions = {};

/** Questions for the agent, answered from your course materials, with past conversations kept. */
export function Ask(_props: { options: AskOptions }) {
  const client = useQueryClient();
  const conversations = useConversations();
  const remove = useDeleteConversation();
  const [current, setCurrent] = useState<number | null>(null);
  const list = conversations.data ?? [];
  // The board stays mounted while you're on the Tutor page, where the conversation picked here can be deleted: once
  // the list has settled without it, it's gone here too. (One just started here is in the list before it's picked.)
  const settled = conversations.isSuccess && !conversations.isFetching;
  if (current !== null && settled && !list.some((c) => c.id === current)) setCurrent(null);

  return (
    <div className="ask">
      {list.length > 0 && (
        <div className="ask-bar">
          <select
            value={current ?? ""}
            onChange={(e) => setCurrent(e.target.value ? Number(e.target.value) : null)}
            aria-label="Conversation"
          >
            <option value="">New question</option>
            {list.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>
          {current !== null && (
            <button
              type="button"
              className="icon-button"
              aria-label="Delete this conversation"
              onClick={() =>
                remove.mutate(current, {
                  onSuccess: () => {
                    setCurrent(null);
                    forgetConversation(client, current); // the Tutor page may keep it too
                  },
                })
              }
            >
              <TrashIcon />
            </button>
          )}
        </div>
      )}
      <Retry retry={Chat.preload} what="chat">
        <WhenLoaded code={Chat} fallback={<NoChatYet placeholder={PLACEHOLDER} />}>
          <Chat key={current ?? "new"} conversationId={current} onStarted={setCurrent} placeholder={PLACEHOLDER} />
        </WhenLoaded>
      </Retry>
    </div>
  );
}

const PLACEHOLDER = "When should I start studying for the MATH 300 midterm? Where does OSPP explain page tables?";

/**
 * The chat's empty box, as it looks before its code is in. That comes after the board's (with the tutor's
 * markdown and math), so the box is there from the start, only not usable yet, instead of popping in.
 */
function NoChatYet({ placeholder }: { placeholder: string }) {
  return (
    <div className="chat" aria-busy="true">
      <form className="composer">
        <textarea rows={2} placeholder={placeholder} aria-label="Your question" disabled />
        <button type="submit" className="pill-button" disabled>
          Send
        </button>
      </form>
    </div>
  );
}
