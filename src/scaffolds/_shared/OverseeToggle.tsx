import { Eye, EyeOff } from "lucide-react";

// Oversee / Detached toggle for dual-use scaffolds (file_manager, shell —
// surfaces the user can directly operate). Oversee = user actions land in
// the agent's context (read a file → agent sees it; run a command → agent
// sees it). Detached = the user explores in isolation, no context bleed.
//
// The toggle itself is presentational; each scaffold surface owns the actual
// routing. For example, file_manager in oversee mode calls file_manager.read,
// while detached mode uses a user-only preview command.

export type OverseeMode = "oversee" | "detached";

interface Props {
  mode: OverseeMode;
  onChange: (mode: OverseeMode) => void;
  /** Compact label-less variant for tight chrome rows. */
  compact?: boolean;
}

export function OverseeToggle({ mode, onChange, compact }: Props) {
  const isOversee = mode === "oversee";
  const next: OverseeMode = isOversee ? "detached" : "oversee";
  const Icon = isOversee ? Eye : EyeOff;
  const label = isOversee ? "Oversee" : "Detached";
  const title = isOversee
    ? "Oversee — your actions land in the agent's context. Click to detach."
    : "Detached — your actions stay local. Click to oversee.";

  return (
    <button
      type="button"
      title={title}
      aria-label={`${label} mode`}
      aria-pressed={isOversee}
      onClick={() => onChange(next)}
      className={`flex h-6 items-center gap-1 rounded text-xs hover:bg-accent hover:text-foreground ${
        compact ? "size-6 justify-center" : "px-1.5"
      } ${isOversee ? "text-foreground" : "text-muted-foreground"}`}
    >
      <Icon className="size-3.5" />
      {!compact && <span>{label}</span>}
    </button>
  );
}
