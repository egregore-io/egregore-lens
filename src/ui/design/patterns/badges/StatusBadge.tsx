import { forwardRef, type HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

/** `strong` reads as primary text (counts, Busy); `warning` asks for attention. */
export type StatusBadgeTone = "default" | "good" | "danger" | "warning" | "strong";

export type StatusBadgeProps = HTMLAttributes<HTMLSpanElement> & {
  tone?: StatusBadgeTone;
};

export const StatusBadge = forwardRef<HTMLSpanElement, StatusBadgeProps>(
  function StatusBadge({ className, tone = "default", ...props }, ref) {
    return (
      <span
        ref={ref}
        className={cn("lens-status-badge", className)}
        data-tone={tone}
        {...props}
      />
    );
  },
);
