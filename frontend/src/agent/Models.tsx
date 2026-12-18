import type { ModelChoice } from "../api";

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
          {m.text_only ? " · text only" : ""}
          {m.available ? "" : " · not set up"}
        </option>
      ))}
    </select>
  );
}
