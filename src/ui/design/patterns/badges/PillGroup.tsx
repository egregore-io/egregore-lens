import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function PillGroup({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("lens-pill-group", className)} {...props} />;
}
