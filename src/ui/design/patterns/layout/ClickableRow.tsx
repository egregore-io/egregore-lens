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
        if (event.defaultPrevented || disabled) return;
        onPress?.(event);
      }}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.defaultPrevented || disabled) return;
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        onPress?.(event);
      }}
    />
  );
}
