import type { HTMLAttributes, ReactNode, Ref } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "../../primitives";

export type ToastTone = "info" | "success" | "error";

export function Toast({
  className,
  tone = "info",
  role,
  ...props
}: HTMLAttributes<HTMLDivElement> & { tone?: ToastTone }) {
  return (
    <div
      role={role ?? (tone === "error" ? "alert" : "status")}
      className={cn("lens-toast", className)}
      data-lens-tone={tone}
      {...props}
    />
  );
}

export function ToastViewport({ children, viewportRef }: { children: ReactNode; viewportRef?: Ref<HTMLDivElement> }) {
  return <div ref={viewportRef} className="lens-toast-viewport">{children}</div>;
}

export function ToastAction({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  return (
    <Button size="xs" variant="secondary" onClick={onClick}>
      {label}
    </Button>
  );
}

export function ToastDismiss({ onClick }: { onClick: () => void }) {
  return (
    <Button
      size="icon-xs"
      variant="ghost"
      aria-label="Dismiss notification"
      onClick={onClick}
    >
      <X className="size-3.5" />
    </Button>
  );
}
