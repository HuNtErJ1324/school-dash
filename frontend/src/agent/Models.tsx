import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { api, type AgentStatus, type ModelChoice } from "../api";
import { Popover } from "../ui/Popover";
import { useAgent } from "./hooks";

/** Match the server's routing, including pictures in a text-only session. */
export function tutorProblem(agent?: AgentStatus, model?: string | null, image = false): string | null {
  if (!agent) return null;
  const selected = agent.models.find((m) => m.id === model) ?? agent.models.find((m) => m.id === agent.tutor_model);
  if (image && selected?.text_only) return agent.ready ? null : (agent.problem ?? "Set up a model for photos and the canvas.");
  return selected?.available ? null : (selected?.problem ?? "Choose a tutor in Models.");
}

export function ModelsMenu() {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { data } = useAgent({ poll: true });
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: api.setModels,
    onSuccess: (status) => client.setQueryData(["agent"], status),
  });
  if (!data?.enabled) return null;
  const tutor = data.models.find((m) => m.id === data.tutor_model);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="outline-button models-toggle"
        title={`New chats use ${tutor?.label}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen(!open)}
      >
        Models
      </button>
      {open && (
        <Popover label="Models" anchor={anchor} onClose={() => setOpen(false)}>
          <div className="models-menu">
            <label>
              <span className="field-label">New tutor chats</span>
              <ModelSelect label="New tutor chats" value={data.tutor_model} models={data.models}
                disabled={save.isPending} onChange={(tutor) => save.mutate({ tutor })} />
            </label>
            {tutor?.problem && <p className="problem">{tutor.problem}</p>}
            <label>
              <span className="field-label">Plans and briefs</span>
              <ModelSelect label="Plans and briefs" value={data.agent_model} models={data.models} seeing
                disabled={save.isPending} onChange={(agent) => save.mutate({ agent })} />
            </label>
            {data.problem && data.problem !== tutor?.problem && <p className="problem">{data.problem}</p>}
            <p className="quiet">Existing chats keep their model. For text-only tutors, the planner handles photos and the canvas.</p>
            {data.ampersand_credit !== null && <p>&amp;Tutor credit · ${data.ampersand_credit.toFixed(2)}</p>}
            <div role="status">
              {save.isError ? <p className="problem">{save.error.message}</p> : save.isPending ? "Saving…" : save.isSuccess ? "Saved" : "Changes save automatically."}
            </div>
          </div>
        </Popover>
      )}
    </>
  );
}

/** "anthropic/claude-opus-5-5" -> "Claude Opus 5.5", from the agent's models (the id itself if it's not in them). */
export function modelLabel(id: string | null | undefined, models: ModelChoice[] | undefined): string {
  if (!id) return "";
  return models?.find((m) => m.id === id)?.label ?? id.split("/").pop() ?? id;
}

/**
 * A list of the models to pick from. Ones without their key or login can't be picked (the hover says what to set
 * up). `seeing` leaves out the chat-only ones (Ampersand's tutor), which can't read the library or save plans.
 */
export function ModelSelect({
  value,
  onChange,
  models,
  seeing = false,
  label,
  className,
  disabled = false,
}: {
  value: string;
  onChange: (id: string) => void;
  models: ModelChoice[];
  seeing?: boolean;
  label: string;
  className?: string;
  disabled?: boolean;
}) {
  const shown = models.filter((m) => !seeing || !m.text_only);
  return (
    <select
      className={className}
      value={value}
      aria-label={label}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    >
      {!shown.some((m) => m.id === value) && <option value={value}>{modelLabel(value, models)}</option>}
      {shown.map((m) => (
        <option key={m.id} value={m.id} disabled={!m.available && m.id !== value} title={m.problem ?? undefined}>
          {m.label}
          {m.fallback ? ` · using ${modelLabel(m.fallback, models)}` : ""}
          {m.text_only ? " · text only" : ""}
          {m.available ? "" : " · not set up"}
        </option>
      ))}
    </select>
  );
}
