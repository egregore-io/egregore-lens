import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function KeyboardHint({
  className,
  ...props
}: HTMLAttributes<HTMLElement>) {
  return <kbd className={cn("lens-keyboard-hint", className)} {...props} />;
}
