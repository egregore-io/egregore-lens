import type {
  HTMLAttributes,
  KeyboardEvent,
  MouseEvent,
} from "react";
import { cn } from "@/lib/utils";

export type ClickableRowPressEvent =
  | MouseEvent<HTMLDivElement>
  | KeyboardEvent<HTMLDivElement>;

export type ClickableRowProps = HTMLAttributes<HTMLDivElement> & {
  disabled?: boolean;
  onPress?: (event: ClickableRowPressEvent) => void;
};

function hasNestedControl(event: ClickableRowPressEvent) {
  if (!(event.target instanceof Element)) return false;
  const control = event.target.closest(
    "button, a[href], input, select, textarea, summary, [contenteditable=true], [role=button], [role=link], [role=checkbox], [role=switch], [tabindex]",
  );
  return control !== null && control !== event.currentTarget && event.currentTarget.contains(control);
}

export function ClickableRow({
  className,
  disabled = false,
  onClick,
  onKeyDown,
  onPress,
  role = "button",
  tabIndex,
  ...props
}: ClickableRowProps) {
  return (
    <div
      {...props}
      role={role}
      tabIndex={disabled ? -1 : (tabIndex ?? 0)}
      aria-disabled={disabled ? "true" : undefined}
      className={cn(className)}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || disabled || hasNestedControl(event)) return;
        onPress?.(event);
      }}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.defaultPrevented || disabled || hasNestedControl(event)) return;
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        onPress?.(event);
      }}
    />
  );
}
