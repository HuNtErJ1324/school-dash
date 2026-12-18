import { useQuery, useQueryClient } from "@tanstack/react-query";
import { memo, useEffect, useState } from "react";

import type { CanvasData, Conversation } from "../api";
import { CanvasBoard, type SessionOptions } from "./CanvasBoard";
import { useCanvasLink } from "./link";
import { canvasQuery, savesOf } from "./load";

/**
 * A Tutor session's canvas, full screen, with the session's chat beside it: Help and messages from here carry
 * a snapshot, and the tutor draws its notes on it. Opening it the first time makes it.
 *
 * Hidden, it stays mounted under the session's chat, so it opens again at once and the chat can send from it
 * (canvas/link.ts). It's then out of sight and out of reach (inert), and out of the way of screen readers. It's
 * memoised: switching sessions or pages around a hidden one doesn't render the board and its pinned card again.
 */
export default memo(function SessionCanvas({
  conversationId,
  hidden,
  ...session
}: { conversationId: number; hidden: boolean } & SessionOptions) {
  const client = useQueryClient();
  const link = useCanvasLink();
  const canvas = useQuery(canvasQuery(conversationId));
  // The drawing as it first came: from then on the board has the latest, and a refetch mustn't reset it.
  const [loaded, setLoaded] = useState<CanvasData | null>(null);
  if (canvas.data && !loaded) setLoaded(canvas.data);

  const made = loaded?.id;
  useEffect(() => {
    if (made === undefined) return;
    // The first open made it: the session and the sessions list now have a canvas, without fetching either again.
    const mark = (c: Conversation) => (c.id === conversationId && c.canvas_id === null ? { ...c, canvas_id: made } : c);
    client.setQueryData<Conversation>(["conversation", conversationId], (c) => c && mark(c));
    client.setQueryData<Conversation[]>(["conversations"], (list) => list?.map(mark));
  }, [made, conversationId, client]);

  const { error } = canvas;
  useEffect(() => {
    if (error) link?.fail(new Error(`The canvas couldn't be opened: ${error.message}`));
  }, [error, link]);

  // Gone for real (not hidden), after saving: the next open fetches the drawing again, never this copy. The board
  // saved what you drew as it unmounted, just before this runs (React cleans up parents first, hence the
  // microtask), and that fetch waits for the save. A canvas that never saved keeps it, as it's still what the
  // server has: one mounted ahead of time and left unopened isn't fetched again on the next visit. StrictMode's
  // practice unmount remounts in the same pass, so it keeps its watcher.
  useEffect(() => {
    const { queryKey } = canvasQuery(conversationId);
    const before = savesOf(conversationId);
    return () =>
      queueMicrotask(() => {
        const watched = client.getQueryCache().find({ queryKey, exact: true })?.getObserversCount();
        if (!watched && savesOf(conversationId) !== before) client.removeQueries({ queryKey, exact: true });
      });
  }, [conversationId, client]);

  return (
    <div
      className="session-canvas"
      data-hidden={hidden || undefined}
      inert={hidden}
      aria-hidden={hidden || undefined}
      role={hidden ? undefined : "dialog"}
      aria-modal={hidden ? undefined : true}
      aria-label={hidden ? undefined : `Canvas: ${session.title}`}
    >
      {loaded ? (
        <CanvasBoard canvas={loaded} session={session} hidden={hidden} />
      ) : hidden ? null : canvas.isError ? (
        <p className="problem canvas-message">
          The canvas couldn't be opened: {canvas.error.message}{" "}
          <button type="button" className="text-button" onClick={session.onClose}>
            Back to the chat
          </button>
        </p>
      ) : (
        <p className="quiet canvas-message">Opening the canvas…</p>
      )}
    </div>
  );
});
