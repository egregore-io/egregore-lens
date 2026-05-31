import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function Toolbar({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("lens-toolbar", className)} {...props} />;
}
