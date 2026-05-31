import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export type PillProps = HTMLAttributes<HTMLSpanElement> & {
  active?: boolean;
};

export function Pill({ active = false, className, ...props }: PillProps) {
  return (
    <span
      className={cn("lens-pill", className)}
      data-active={active ? "true" : "false"}
      {...props}
    />
  );
}
