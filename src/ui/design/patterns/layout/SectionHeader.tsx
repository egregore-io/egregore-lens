import { createElement, type HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function SectionHeader({
  as = "div",
  className,
  ...props
}: HTMLAttributes<HTMLElement> & { as?: "div" | "header" }) {
  return createElement(as, { className: cn("lens-section-header", className), ...props });
}
