import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function ModalFrame({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("lens-modal-frame", className)} {...props} />;
}
