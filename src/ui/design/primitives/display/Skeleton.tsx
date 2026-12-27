import type { CSSProperties } from "react";
import { cn } from "@/lib/utils";

const dim = (v: number | string | undefined) =>
  v == null ? undefined : typeof v === "number" ? `${v}px` : v;

export function Skeleton({
  width = "100%",
  height,
  radius = "sm",
  className,
}: {
  width?: number | string;
  height?: number | string;
  radius?: "sm" | "md" | "full";
  className?: string;
}) {
  const style: CSSProperties = { width: dim(width), height: dim(height) };
  return (
    <span
      data-lens-opening-pending=""
      aria-hidden="true"
      className={cn("lens-skeleton", className)}
      data-radius={radius}
      style={style}
    />
  );
}

export function SkeletonList({
  rows = 5,
  leading = false,
  rowHeight = 24,
  className,
}: {
  rows?: number;
  leading?: boolean;
  rowHeight?: number;
  className?: string;
}) {
  return (
    <div
      data-lens-opening-pending=""
      role="status"
      aria-busy="true"
      aria-label="Loading"
      className={cn("lens-skeleton-list", className)}
    >
      {Array.from({ length: rows }).map((_, i) => (
        <div className="lens-skeleton-row" style={{ height: `${rowHeight}px` }} key={i}>
          {leading ? (
            <Skeleton
              className="lens-skeleton-lead"
              width={Math.max(12, rowHeight - 12)}
              height={Math.max(12, rowHeight - 12)}
              radius="sm"
            />
          ) : null}
          <Skeleton width={`${70 - (i % 3) * 12}%`} height={10} />
        </div>
      ))}
    </div>
  );
}
