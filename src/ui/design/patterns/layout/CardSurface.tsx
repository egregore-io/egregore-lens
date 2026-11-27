import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";
import "./cardSurface.css";

/** Shared card paint. Native child controls retain their own actions and focus. */
export function CardSurface({
  className, hoverable = false, selected = false, disabled = false, ...props
}: HTMLAttributes<HTMLDivElement> & {
  hoverable?: boolean;
  selected?: boolean;
  /** Disabled is an explicit capability state, never an idle/quiet decoration. */
  disabled?: boolean;
}) {
  return <div {...props} className={cn("lens-card-surface", className)}
    data-hoverable={hoverable || undefined} data-selected={selected || undefined}
    data-disabled={disabled || undefined} aria-disabled={disabled || undefined} />;
}
