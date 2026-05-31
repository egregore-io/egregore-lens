import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function EmptyState({
  body,
  className,
  title,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  body?: string;
  title?: string;
}) {
  return (
    <div className={cn("lens-empty-state", className)} {...props}>
      {title ? <strong>{title}</strong> : null}
      {body ? <span>{body}</span> : null}
      {props.children}
    </div>
  );
}
