import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export type StatusBadgeTone = "default" | "good" | "danger";

export type StatusBadgeProps = HTMLAttributes<HTMLSpanElement> & {
  tone?: StatusBadgeTone;
};

export function StatusBadge({
  className,
  tone = "default",
  ...props
}: StatusBadgeProps) {
  return (
    <span
      className={cn("lens-status-badge", className)}
      data-tone={tone}
      {...props}
    />
  );
}
