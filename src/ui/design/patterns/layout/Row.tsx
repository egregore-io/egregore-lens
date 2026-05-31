import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function Row({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("lens-row", className)} {...props} />;
}
