import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

// Base fold: a native <details> disclosure with the standard chevron, label,
// and right-aligned meta (counts like "1 live · 3 done"). ANY collapsible
// section rides this one primitive — features never hand-roll summary rows.
export function Disclosure({
  label,
  meta,
  defaultOpen = true,
  className,
  children,
}: {
  label: ReactNode;
  /** Right-aligned summary meta — typically a count. */
  meta?: ReactNode;
  defaultOpen?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <details className={cn("lens-disclosure", className)} open={defaultOpen}>
      <summary>
        <span className="lens-disclosure-chev" aria-hidden="true">
          ▶
        </span>
        <span className="lens-disclosure-label">{label}</span>
        {meta != null && meta !== "" ? (
          <span className="lens-disclosure-meta">{meta}</span>
        ) : null}
      </summary>
      <div className="lens-disclosure-body">{children}</div>
    </details>
  );
}
