import type { HTMLAttributes } from "react";
import { Slot } from "radix-ui";
import { cn } from "@/lib/utils";

export function Chip({
  asChild,
  className,
  ...props
}: HTMLAttributes<HTMLSpanElement> & {
  /** Render the chip chrome onto a child element (e.g. a <button> for
   * clickable chips) instead of a <span>. */
  asChild?: boolean;
}) {
  const Comp = asChild ? Slot.Root : "span";
  return <Comp className={cn("lens-chip", className)} {...props} />;
}
