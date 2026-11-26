import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { Slot } from "radix-ui";
import { cn } from "@/lib/utils";

export type ButtonVariant =
  | "default"
  | "destructive"
  | "ghost"
  | "link"
  | "outline"
  | "primary"
  | "quiet"
  | "secondary";

export type ButtonSize =
  | "default"
  | "icon"
  | "icon-lg"
  | "icon-sm"
  | "icon-xs"
  | "lg"
  | "sm"
  | "xs";

export type ButtonProps = ComponentPropsWithoutRef<"button"> & {
  asChild?: boolean;
  size?: ButtonSize;
  variant?: ButtonVariant;
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({
  asChild = false,
  className,
  size = "default",
  type = "button",
  variant = "default",
  ...props
}, ref) {
  const Component = asChild ? Slot.Root : "button";

  return (
    <Component
      className={cn("lens-button", className)}
      data-lens-size={size}
      data-lens-variant={variant}
      ref={ref}
      type={asChild ? undefined : type}
      {...props}
    />
  );
});
