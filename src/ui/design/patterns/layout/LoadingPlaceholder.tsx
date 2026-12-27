import type { ElementType, HTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Spinner } from "@/ui/design/primitives";

type LoadingPlaceholderProps = HTMLAttributes<HTMLElement> & {
  as?: "div" | "section" | "p";
  label?: ReactNode;
  spinner?: boolean;
  spinnerSize?: "sm" | "default" | "lg";
};

export function LoadingPlaceholder({
  as,
  children,
  className,
  label = "Loading…",
  spinner = false,
  spinnerSize = "sm",
  ...props
}: LoadingPlaceholderProps) {
  const Component = (as ?? "div") as ElementType;
  const content = children ?? label;
  const ariaLabel =
    props["aria-label"] ?? (typeof content === "string" ? content : undefined);

  return (
    <Component
      data-lens-opening-pending=""
      role="status"
      aria-busy="true"
      aria-label={ariaLabel}
      className={cn("lens-loading-placeholder", className)}
      {...props}
    >
      {spinner ? (
        <Spinner
          size={spinnerSize}
          className="lens-loading-placeholder-spinner"
        />
      ) : null}
      <span>{content}</span>
    </Component>
  );
}
