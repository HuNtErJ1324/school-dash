import { queryOptions, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState, useSyncExternalStore, type RefObject } from "react";

import { api, itemParams, type Item, type ItemQuery, type OverlayPatch } from "./api";
import { useQuarter } from "./quarter";

const REFRESH_MS = 60_000;

/**
 * Items for the selected quarter's courses. Waits for the quarter list, so no other quarter flashes up. Until a
 * window's items come, the same list's from an earlier window stand in (sameList), so a widget doesn't empty out
 * each hour, nor on opening the app with the items its last visit saved (persist.ts).
 */
export function useItems(q: ItemQuery) {
  const client = useQueryClient();
  const { selected } = useQuarter();
  const query = { ...q, quarter: selected ?? undefined };
  const params = itemParams(query);
  return useQuery({
    queryKey: ["items", params.toString()],
    queryFn: () => api.items(query),
    refetchInterval: REFRESH_MS,
    enabled: selected !== null,
    placeholderData: () => sameList(client, params, query),
  });
}

/**
 * The latest items fetched for the same list (the same kinds, courses and so on) over another window, cut to this
 * one: windows move on with the hour (hourFloor), and its items mostly overlap.
 */
export function sameList(client: QueryClient, params: URLSearchParams, q: ItemQuery): Item[] | undefined {
  if (!q.start && !q.end) return undefined;
  const shape = (p: URLSearchParams) => {
    const rest = new URLSearchParams(p);
    rest.delete("start");
    rest.delete("end");
    return rest.toString();
  };
  const want = shape(params);
  let latest: { data: Item[]; at: number } | undefined;
  for (const query of client.getQueryCache().findAll({ queryKey: ["items"] })) {
    const { data, dataUpdatedAt: at } = query.state as { data: Item[] | undefined; dataUpdatedAt: number };
    if (!data || (latest && latest.at >= at)) continue;
    if (shape(new URLSearchParams(String(query.queryKey[1]))) === want) latest = { data, at };
  }
  const start = q.start?.getTime() ?? -Infinity;
  const end = q.end?.getTime() ?? Infinity;
  return latest?.data.filter((i) => i.at !== null && Date.parse(i.at) >= start && Date.parse(i.at) <= end);
}

/** Courses that currently have items, for pickers and course cards. */
export function useCourses() {
  const { selected, isCurrent } = useQuarter();
  return useQuery(coursesQuery(isCurrent, selected));
}

// This quarter's: only courses current sources still see. Another quarter's: all of them.
export const coursesQuery = (isCurrent: boolean, selected: string | null) =>
  queryOptions({
    queryKey: ["courses", isCurrent, selected],
    queryFn: () => api.courses(isCurrent, selected),
    refetchInterval: 5 * REFRESH_MS,
    enabled: selected !== null,
  });

/** Every course in any quarter, for labeling things that may be from another quarter. */
export function useAllCourses() {
  return useQuery({ queryKey: ["courses", "all"], queryFn: () => api.courses(false), refetchInterval: 5 * REFRESH_MS });
}

/**
 * Change your overlay on an item (done, hidden, pinned, note). Every list showing the item
 * updates immediately; if the server refuses, they roll back.
 */
export function useOverlay() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: number; patch: OverlayPatch }) => api.patchOverlay(id, patch),
    onMutate: async ({ id, patch }) => {
      await client.cancelQueries({ queryKey: ["items"] });
      const previous = client.getQueriesData<Item[]>({ queryKey: ["items"] });
      const applied = { ...patch, ...(patch.note !== undefined && { note: patch.note.trim() || null }) };
      client.setQueriesData<Item[]>({ queryKey: ["items"] }, (items) =>
        items?.map((i) => (i.id === id ? { ...i, ...applied } : i)),
      );
      return { previous };
    },
    onError: (_error, _vars, context) => context?.previous.forEach(([key, data]) => client.setQueryData(key, data)),
    onSettled: (_data, _error, { patch }) => {
      // Splitting a merged item changes how many items there are, and grades count items.
      if (patch.separate !== undefined) client.invalidateQueries({ queryKey: ["grades"] });
      return client.invalidateQueries({ queryKey: ["items"] });
    },
  });
}

export function useGrades() {
  return useQuery(gradesQuery(useQuarter().selected));
}

export const gradesQuery = (selected: string | null) =>
  queryOptions({
    queryKey: ["grades", selected],
    queryFn: () => api.grades(selected),
    refetchInterval: 5 * REFRESH_MS,
    enabled: selected !== null,
  });

/** An element's current width, for components that lay out differently when narrow. */
export function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** A board as the server keeps it (board/boardState.ts): fetched once a visit, as only the Board changes it. */
export const boardQuery = (name = "default") =>
  queryOptions({ queryKey: ["board", name], queryFn: () => api.board(name), staleTime: Infinity, retry: 1 });

export function useSources() {
  return useQuery({ queryKey: ["sources"], queryFn: api.sources, refetchInterval: REFRESH_MS });
}

export function useMeta() {
  return useQuery({ queryKey: ["meta"], queryFn: api.meta, staleTime: Infinity });
}

/** The dashboard's timezone (from config.yaml), falling back to the device's until it loads. */
export function useTimezone(): string {
  return useMeta().data?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Current time, re-rendering every `everyMs` so countdowns stay live. */
export function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    // A page kept hidden (App's <Activity>) stops ticking: catch up when it shows again, but not on a first mount.
    const start = Date.now();
    setNow((last) => (start - last > 1000 ? start : last));
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}

/** `now` rounded down to the hour: for query windows, so they don't refetch on every tick. */
/** Whether a media query matches now, following it as the window changes. */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (notify: () => void) => {
      const list = matchMedia(query);
      list.addEventListener("change", notify);
      return () => list.removeEventListener("change", notify);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => matchMedia(query).matches, () => false);
}

export function hourFloor(now: number): number {
  return Math.floor(now / 3_600_000) * 3_600_000;
}
