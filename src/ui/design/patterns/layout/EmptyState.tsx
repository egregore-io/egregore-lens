import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";

export function EmptyState({
  body,
  children,
  className,
  title,
  ...props
}: Omit<HTMLAttributes<HTMLDivElement>, "title"> & {
  body?: ReactNode;
  title?: ReactNode;
}) {
  return (
    <div className={cn("lens-empty-state", className)} {...props}>
      {title ? <strong>{title}</strong> : null}
      {body ? <span>{body}</span> : null}
      {children}
    </div>
  );
}
