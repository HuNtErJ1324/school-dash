import { useMutation, useQueryClient } from "@tanstack/react-query";

import { api, type Answers, type CanvasAskKind, type CanvasSnapshot } from "../api";

/** Ask the tutor from a session's canvas. Resolves to the session, which then polls until the answer is in. */
export function useCanvasAsk(canvasId: number) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      kind: CanvasAskKind;
      text?: string;
      snapshot?: CanvasSnapshot;
      answers?: Answers;
      where: "canvas" | "chat"; // with the canvas open beside the chat, or closed and sent from the chat
    }) => api.askCanvas(canvasId, body),
    onSuccess: (conv) => {
      client.setQueryData(["conversation", conv.id], conv);
      return client.invalidateQueries({ queryKey: ["conversations"] });
    },
  });
}
