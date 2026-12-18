import {
  queryOptions,
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";

import {
  api,
  type Answers,
  type ConceptStatus,
  type Conversation,
  type ConversationStart,
  type Plan,
  type TodayPlan,
  type UploadKind,
} from "../api";
import { whenIdle } from "../canvas/load";

const POLL_MS = 2_500; // while the agent is working on something you're looking at
const REFRESH_MS = 60_000;
// A session changes when you send to it or its answer lands, and both update the cache here, so a copy stays good
// for a while, and fetching ahead doesn't ask again. Another device's sends show up through the sessions list
// (conversationsQuery), and as a session is shown (useConversation's `recheck`).
const SESSION_FRESH_MS = 5 * REFRESH_MS;

/** The always-mounted header refreshes status for all consumers, including every library row. */
export function useAgent({ poll = false } = {}) {
  return useQuery({
    queryKey: ["agent"], queryFn: api.agent, staleTime: REFRESH_MS, refetchInterval: poll ? REFRESH_MS : false,
  });
}

/** Switch a conversation to another model from its next message on. */
export function useConversationModel(id: number) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (model: string) => api.setConversationModel(id, model),
    onSuccess: (conv) => {
      client.setQueryData(["conversation", conv.id], conv);
      return client.invalidateQueries({ queryKey: ["conversations"] });
    },
  });
}

export function useTodayPlan() {
  return useQuery({
    queryKey: ["plan", "today"],
    queryFn: api.todayPlan,
    refetchInterval: (q) => (q.state.data?.pending?.status === "running" ? POLL_MS : REFRESH_MS),
  });
}

export function useMakePlan() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (note: string) => api.makePlan(note),
    onSuccess: (plan) => {
      client.setQueryData<TodayPlan>(["plan", "today"], (old) => ({ plan: old?.plan ?? null, pending: plan }));
      return client.invalidateQueries({ queryKey: ["agent"] });
    },
  });
}

/** Tick a plan task. Shows at once; rolls back if the server refuses. */
export function useTaskDone() {
  const client = useQueryClient();
  const key = ["plan", "today"];
  return useMutation({
    mutationFn: ({ plan, index, done }: { plan: Plan; index: number; done: boolean }) => api.setTaskDone(plan.id, index, done),
    onMutate: async ({ plan, index, done }) => {
      await client.cancelQueries({ queryKey: key });
      const previous = client.getQueryData<TodayPlan>(key);
      client.setQueryData<TodayPlan>(key, (old) =>
        old?.plan?.id === plan.id
          ? { ...old, plan: { ...old.plan, tasks: old.plan.tasks.map((t, i) => (i === index ? { ...t, done } : t)) } }
          : old,
      );
      return { previous };
    },
    onError: (_e, _v, context) => client.setQueryData(key, context?.previous),
    onSettled: () => client.invalidateQueries({ queryKey: key }),
  });
}

/** Ids of the items that have a brief. */
export function useBriefIds() {
  return useQuery({
    queryKey: ["briefs"],
    queryFn: api.briefs,
    refetchInterval: 5 * REFRESH_MS,
    select: (briefs) => new Set(briefs.map((b) => b.item_id)),
  });
}

export function useItemBrief(itemId: number) {
  return useQuery({
    queryKey: ["brief", itemId],
    queryFn: () => api.itemBrief(itemId),
    refetchInterval: (q) => (q.state.data?.pending?.status === "running" ? POLL_MS : false),
  });
}

export function useWriteBrief(itemId: number) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api.writeBrief(itemId),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["briefs"] });
      return client.invalidateQueries({ queryKey: ["brief", itemId] });
    },
  });
}

/** The sessions, newest first and without their messages: the sidebar's list, and each session's first look. */
export const conversationsQuery = queryOptions({
  queryKey: ["conversations"],
  queryFn: async ({ client }) => {
    const list = await api.conversations();
    // A session sent to since its copy here was fetched (from another device, say) is out of date: refetch it now if
    // it's on screen, and when it's next shown otherwise.
    for (const c of list) {
      const copy = client.getQueryData<Conversation>(["conversation", c.id]);
      if (copy && Date.parse(copy.updated_at) < Date.parse(c.updated_at)) {
        void client.invalidateQueries({ queryKey: ["conversation", c.id], exact: true });
      }
    }
    return list;
  },
  staleTime: REFRESH_MS,
  refetchInterval: 5 * REFRESH_MS,
  // Coming back to the tab asks again even within the minute: it's how a send from your phone shows here. The list
  // is small, and only a session it says changed is fetched again.
  refetchOnWindowFocus: "always",
});

export function useConversations() {
  return useQuery(conversationsQuery);
}

const answering = (c: Conversation | undefined) => c?.messages.at(-1)?.status === "running";

/**
 * A session with its messages, for useConversation and for fetching ahead of a visit (prefetchQuery). While its
 * answer runs it polls, and is always stale, so a revisit or a prefetch gets the latest; otherwise it stays fresh
 * a while. When an answer lands, the concept map is refetched once for the ideas the tutor saved with it, however
 * many views of the session are open.
 */
export const conversationQuery = (id: number | null) =>
  queryOptions({
    queryKey: ["conversation", id],
    queryFn:
      id === null
        ? skipToken
        : async ({ client }) => {
            const before = client.getQueryData<Conversation>(["conversation", id]);
            const after = await api.conversation(id);
            if (answering(before) && !answering(after)) void client.invalidateQueries({ queryKey: ["concepts"] });
            return after;
          },
    staleTime: (q) => (answering(q.state.data) ? 0 : SESSION_FRESH_MS),
    refetchInterval: (q) => (answering(q.state.data) ? POLL_MS : false),
  });

/**
 * A session. Until it's first fetched, its entry in the sessions list stands in (isPlaceholderData), so the title,
 * course and mode show at once; that entry has no messages, so it can't tell whether an answer is running.
 *
 * `recheck`, for the view that shows it: each time it's shown (opened, or a kept one shown again), the server is
 * asked whether it changed, as a send from another device would have, however fresh the copy here. Only once the
 * copy has been painted and the page is idle (within a second), so neither the asking nor its answer (a 304 when
 * nothing did, by its ETag) holds up the switch, or the frames just after it on a slow phone. Not when it was
 * fetched just before it showed or since: a stale copy (an answer running) is fetched again as it shows, and the
 * sessions list fetches those ahead too.
 */
export function useConversation(id: number | null, { recheck = false } = {}) {
  const client = useQueryClient();
  const query = useQuery({
    ...conversationQuery(id),
    placeholderData: () => client.getQueryData(conversationsQuery.queryKey)?.find((c) => c.id === id),
  });
  useEffect(() => {
    if (!recheck || id === null) return;
    const since = Date.now() - POLL_MS;
    let idle = () => {};
    const frame = requestAnimationFrame(() => (idle = whenIdle(() => recheckConversation(client, id, since), 1_000)));
    return () => {
      cancelAnimationFrame(frame);
      idle();
    };
  }, [client, id, recheck]);
  return query;
}

/**
 * Asks the server again for a session on screen, however fresh its copy: not when it's being fetched already, or
 * hasn't been yet (that fetch is on its way), or was asked for at `since` or after (a time, as Date.now() gives).
 */
export function recheckConversation(client: QueryClient, id: number, since = Infinity) {
  const { queryKey } = conversationQuery(id);
  const state = client.getQueryState(queryKey);
  if (state?.data === undefined || state.fetchStatus !== "idle") return;
  if (Math.max(state.dataUpdatedAt, state.errorUpdatedAt) >= since) return;
  void client.refetchQueries({ queryKey, exact: true, type: "active" }, { cancelRefetch: false });
}

interface AskBody {
  id: number | null;
  text: string;
  start?: ConversationStart;
  photos?: string[];
  answers?: Answers | null; // to the cards in one of the tutor's messages
}

/** Ask in a conversation, or start one (about an item, if given). Resolves to the conversation. */
export function useAsk() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, text, start, photos = [], answers = null }: AskBody) =>
      id === null ? api.startConversation(text, start, photos) : api.sendMessage(id, text, photos, answers),
    onSuccess: (conv) => {
      client.setQueryData(["conversation", conv.id], conv);
      return client.invalidateQueries({ queryKey: ["conversations"] });
    },
  });
}

/** The concept map: every idea the tutor has saved, each course's together. */
export const conceptsQuery = queryOptions({
  queryKey: ["concepts"],
  queryFn: () => api.concepts(),
  staleTime: REFRESH_MS,
  refetchInterval: 5 * REFRESH_MS,
});

export function useConcepts() {
  return useQuery(conceptsQuery);
}

/** Set an idea's status yourself, or take it off the map. */
export function useConceptChange() {
  const client = useQueryClient();
  const done = () => client.invalidateQueries({ queryKey: ["concepts"] });
  return {
    status: useMutation({
      mutationFn: ({ id, status }: { id: number; status: ConceptStatus }) => api.setConceptStatus(id, status),
      onSuccess: done,
    }),
    remove: useMutation({ mutationFn: (id: number) => api.deleteConcept(id), onSuccess: done }),
  };
}

export function useDeleteConversation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.deleteConversation(id),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["concepts"] });
      return client.invalidateQueries({ queryKey: ["conversations"] });
    },
  });
}

/**
 * After a delete, a session's copy goes, so a view of it kept elsewhere (the board's Ask, a session kept on the
 * Tutor page) asks again when it's next shown and hears it's gone. Only once the view it was deleted from has let it
 * go: on screen, it would show "Loading…" and ask for it first.
 */
export function forgetConversation(client: QueryClient, id: number) {
  client.removeQueries({ queryKey: conversationQuery(id).queryKey, exact: true });
}

export function useLibrary() {
  return useQuery({
    queryKey: ["library"],
    queryFn: api.library,
    refetchInterval: (q) => (q.state.data?.running ? POLL_MS * 2 : 5 * REFRESH_MS),
  });
}

export interface UploadFile {
  file: File;
  title: string;
}

interface UploadBatch {
  files: UploadFile[];
  course_id: string;
  kind: UploadKind;
  onProgress?: (done: number) => void;
  signal?: AbortSignal; // stops before the next file
}

export function useLibraryChange() {
  const client = useQueryClient();
  const done = () => client.invalidateQueries({ queryKey: ["library"] });
  return {
    sync: useMutation({ mutationFn: api.syncLibrary, onSuccess: done }),
    upload: useMutation({
      // One file at a time, so a folder doesn't swamp the server. One that fails doesn't stop the rest: it comes
      // back with why, to try again.
      mutationFn: async ({ files, onProgress, signal, ...fields }: UploadBatch) => {
        const failed: (UploadFile & { error: string })[] = [];
        for (const [i, f] of files.entries()) {
          if (signal?.aborted) break;
          try {
            await api.upload(f.file, { ...fields, title: f.title });
          } catch (e) {
            failed.push({ ...f, error: e instanceof Error ? e.message : String(e) });
          }
          onProgress?.(i + 1);
        }
        return failed;
      },
      onSettled: done,
    }),
    addText: useMutation({ mutationFn: api.addText, onSuccess: done }),
    remove: useMutation({ mutationFn: api.deleteDoc, onSuccess: done }),
  };
}
