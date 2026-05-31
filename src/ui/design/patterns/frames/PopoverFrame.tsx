import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function PopoverFrame({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("lens-popover-frame", className)} {...props} />;
}
