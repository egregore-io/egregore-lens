import type { ComponentProps } from "react";
import { Button as BaseButton } from "@/ui/components/ui/button";

type BaseButtonProps = ComponentProps<typeof BaseButton>;

export type ButtonVariant = NonNullable<BaseButtonProps["variant"]> | "primary";

export type ButtonProps = Omit<BaseButtonProps, "variant"> & {
  variant?: ButtonVariant;
};

export function Button({
  variant = "default",
  ...props
}: ButtonProps) {
  const baseVariant = variant === "primary" ? "default" : variant;
  return <BaseButton variant={baseVariant} {...props} />;
}
