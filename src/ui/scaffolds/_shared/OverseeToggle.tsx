import { Eye, EyeOff } from "lucide-react";
import { Button } from "@/ui/design/primitives";

// Oversee / Detached toggle for dual-use scaffolds (for example, shell —
// surfaces the user can directly operate). Oversee = explicit user actions
// may be mirrored into the agent's context. Detached = the user explores in
// isolation, no context bleed.
//
// The toggle itself is presentational; each scaffold surface owns the actual
// routing. User-facing preview surfaces should stay UI-only and expose
// separate add-to-context actions when the agent context should change.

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
    <Button
      type="button"
      title={title}
      aria-label={`${label} mode`}
      aria-pressed={isOversee}
      onClick={() => onChange(next)}
      variant="ghost"
      size={compact ? "icon-xs" : "xs"}
      className={`flex h-6 items-center gap-1 rounded text-xs hover:bg-accent hover:text-foreground ${
        compact ? "size-6 justify-center" : "px-1.5"
      } ${isOversee ? "text-foreground" : "text-muted-foreground"}`}
    >
      <Icon className="size-3.5" />
      {!compact && <span>{label}</span>}
    </Button>
  );
}
