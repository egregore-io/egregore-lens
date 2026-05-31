import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function EmptyState({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("lens-empty-state", className)} {...props} />;
}
