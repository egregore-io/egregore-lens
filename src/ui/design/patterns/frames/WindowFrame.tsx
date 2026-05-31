import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function WindowFrame({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return <section className={cn("lens-window-frame", className)} {...props} />;
}
