import type { ComponentProps } from "react";
import { Input as BaseInput } from "@/ui/components/ui/input";

export function Input({
  type,
  ...props
}: ComponentProps<typeof BaseInput>) {
  return <BaseInput type={type} {...props} />;
}
