import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";
import { usePhoneHold, type PhoneHold } from "./phoneHold";

/** From here on the ring says: soon full. */
const TIGHT = 85;

/** How full something is, drawn as a fine ring around a round key. */
export function PhoneRing({ full }: { full: number }) {
  const shown = Math.max(0, Math.min(100, Math.round(full)));
  return (
    <svg className="lens-phone-ring" viewBox="0 0 44 44" aria-hidden="true" data-tight={shown >= TIGHT || undefined}>
      <circle cx="22" cy="22" r="20.5" />
      {shown > 0 && <circle cx="22" cy="22" r="20.5" pathLength={100} strokeDasharray={`${shown} 100`} />}
    </svg>
  );
}

/** The one main key of a screen, at the lower right. A tap does the first thing, a hold the second. */
export function PhoneKey({ label, full, quiet = false, large = false, hold, className, children, ...press }:
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label" | "children"> & {
    label: string;
    /** In percent; without it no ring is drawn. */
    full?: number;
    /** Nothing to send yet. */
    quiet?: boolean;
    /** It stands alone over a list. */
    large?: boolean;
    hold?: PhoneHold;
    children: ReactNode;
  }) {
  const held = usePhoneHold(press.disabled ? undefined : hold);
  return (
    <button type="button" {...press} {...held} aria-label={label} data-quiet={quiet || undefined}
      data-large={large || undefined} className={cn("lens-phone-key", className)}>
      {full !== undefined && <PhoneRing full={full} />}
      <span className="lens-phone-key-face">{children}</span>
    </button>
  );
}

/** Where the main key of a list stands. `beside` is a pill on the same line, at the left. */
export function PhoneMain({ beside, children }: { beside?: ReactNode; children: ReactNode }) {
  return <div className="lens-phone-main">{beside}{children}</div>;
}
