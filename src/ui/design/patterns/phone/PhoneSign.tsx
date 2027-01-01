import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";

type Press = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label" | "children">;

/** One round sign over the content. Inside `PhoneSigns` it stands on their common ground. */
export function PhoneSign({ label, bare = false, lit = false, className, children, ...press }: Press & {
  label: string;
  /** It stands on a ground that is there already. */
  bare?: boolean;
  /** Something is set behind it, as a filter. */
  lit?: boolean;
  children: ReactNode;
}) {
  return (
    <button type="button" {...press} aria-label={label} title={label} data-lit={lit || undefined}
      className={cn("lens-phone-sign", !bare && "lens-phone-part", className)}>
      {children}
    </button>
  );
}

/** Two signs, seldom three, on one ground. */
export function PhoneSigns({ children }: { children: ReactNode }) {
  return <span className="lens-phone-signs lens-phone-part">{children}</span>;
}

/** How many things wait: a round sign with the number in it. */
export function PhoneCount({ count, label, ...press }: Press & { count: number; label: string }) {
  return <PhoneSign {...press} label={label} className="lens-phone-count">{count}</PhoneSign>;
}
