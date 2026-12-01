import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";
import "./composer.css";

export type AuxNoticeStripTone =
  | "neutral"
  | "accent"
  | "good"
  | "warn"
  | "danger";

export type AuxNoticeStripProps = Omit<
  HTMLAttributes<HTMLDivElement>,
  "children"
> & {
  tone?: AuxNoticeStripTone;
  icon?: ReactNode;
  label: ReactNode;
  detail?: ReactNode;
  action?: ReactNode;
  [dataAttr: `data-${string}`]: string | number | boolean | undefined;
};

/**
 * Shared single-row auxiliary notice strip used above/within the composer
 * frame (PlanModeBar, SettledControlRequestRow, Nexus compaction cues).
 */
export function AuxNoticeStrip({
  tone = "neutral",
  icon,
  label,
  detail,
  action,
  role = "status",
  className,
  ...rest
}: AuxNoticeStripProps) {
  return (
    <div
      className={cn("lens-aux-notice-strip", className)}
      data-aux-notice-strip=""
      data-tone={tone}
      role={role}
      {...rest}
    >
      {icon != null ? (
        <span className="lens-aux-notice-strip-icon u-shrink-0">{icon}</span>
      ) : null}
      <span className="lens-aux-notice-strip-label">{label}</span>
      {detail != null ? (
        <span className="lens-aux-notice-strip-detail u-min-w-0 u-truncate">
          {detail}
        </span>
      ) : null}
      {action != null ? (
        <span className="lens-aux-notice-strip-action u-shrink-0">
          {action}
        </span>
      ) : null}
    </div>
  );
}
