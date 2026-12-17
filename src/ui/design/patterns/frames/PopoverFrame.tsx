import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function PopoverFrame({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return <div {...useThemeScopeProps()} className={cn("lens-popover-frame", className)} {...props} />;
}
