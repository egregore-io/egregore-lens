import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function AsyncListBoundary({
  children,
  className,
  contentClassName,
  emptyFallback,
  isEmpty,
  loading,
  loadingFallback,
}: {
  children: ReactNode;
  className?: string;
  contentClassName?: string;
  emptyFallback?: ReactNode;
  isEmpty: boolean;
  loading: boolean;
  loadingFallback: ReactNode;
}) {
  let content: ReactNode;
  if (loading && isEmpty) {
    content = loadingFallback;
  } else if (isEmpty && emptyFallback !== undefined) {
    content = emptyFallback;
  } else {
    content = contentClassName ? (
      <div className={contentClassName}>{children}</div>
    ) : (
      children
    );
  }

  return className ? <div className={cn(className)}>{content}</div> : content;
}
