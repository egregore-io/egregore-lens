import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function ResizeHandle({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("lens-resize-handle", className)} {...props} />;
}
