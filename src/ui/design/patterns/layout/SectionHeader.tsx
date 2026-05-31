import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function SectionHeader({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("lens-section-header", className)} {...props} />;
}
