import { cn } from "@/lib/utils";

// Base capacity meter: a thin track with a fill ratio and an optional warn
// threshold. ANY gauge rides this one primitive (context usage, scaffold
// token budgets, quota strips) — features supply numbers only, never their
// own track/fill markup. Unreported values (null/undefined max) render an
// empty track with data-reported="false" so callers can style honesty states.
export function Meter({
  value,
  max,
  warnAt = 0.8,
  dangerAt,
  className,
  label,
}: {
  value?: number | null;
  max?: number | null;
  /** Fraction of `max` at which the fill flips to the warning tone. */
  warnAt?: number;
  /** Optional fraction of `max` at which the fill flips to the danger tone. */
  dangerAt?: number;
  className?: string;
  /** Accessible name supplied by the feature that owns this measurement. */
  label?: string;
}) {
  const reported = value != null && max != null && max > 0;
  const ratio = reported ? Math.min(1, Math.max(0, value / max)) : 0;
  return (
    <div
      className={cn("lens-meter", className)}
      role="meter"
      aria-label={label}
      aria-valuenow={reported ? Math.round(value) : undefined}
      aria-valuemin={0}
      aria-valuemax={reported ? Math.round(max) : undefined}
      data-reported={reported ? "true" : "false"}
      data-warn={reported && ratio >= warnAt ? "true" : "false"}
      data-danger={
        reported && dangerAt != null && ratio >= dangerAt ? "true" : "false"
      }
    >
      <span style={{ width: `${ratio * 100}%` }} />
    </div>
  );
}
