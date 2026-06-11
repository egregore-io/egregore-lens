import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function Spinner({
  className,
  size = "default",
  ...props
}: HTMLAttributes<HTMLSpanElement> & { size?: "sm" | "default" | "lg" }) {
  return (
    <span
      role="status"
      aria-label="Loading"
      className={cn("lens-spinner", className)}
      data-lens-size={size}
      {...props}
    />
  );
}
