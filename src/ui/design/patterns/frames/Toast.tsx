import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function Toast({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("lens-toast", className)} {...props} />;
}
