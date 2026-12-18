import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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

const POLL_MS = 2_500; // while the agent is working on something you're looking at
const REFRESH_MS = 60_000;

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

export function useConversations() {
  return useQuery({ queryKey: ["conversations"], queryFn: api.conversations, refetchInterval: 5 * REFRESH_MS });
}

const answering = (c: Conversation | undefined) => c?.messages.at(-1)?.status === "running";

export function useConversation(id: number | null) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ["conversation", id],
    queryFn: () => api.conversation(id!),
    enabled: id !== null,
    refetchInterval: (q) => (answering(q.state.data) ? POLL_MS : false),
  });
  const last = query.data?.messages.at(-1);
  useEffect(() => {
    if (last?.role === "assistant" && last.status === "ready") {
      void client.invalidateQueries({ queryKey: ["concepts"] });
    }
  }, [client, last?.id, last?.role, last?.status]);
  return query;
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
export function useConcepts() {
  return useQuery({ queryKey: ["concepts"], queryFn: () => api.concepts(), refetchInterval: 5 * REFRESH_MS });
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
