import type { ComponentPropsWithoutRef } from "react";
import { cn } from "@/lib/utils";

export function Input({
  className,
  type,
  ...props
}: ComponentPropsWithoutRef<"input">) {
  return <input className={cn("lens-input", className)} type={type} {...props} />;
}
