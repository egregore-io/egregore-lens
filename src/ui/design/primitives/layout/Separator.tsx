import type { ComponentPropsWithoutRef } from "react";
import { Separator as SeparatorPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

export function Separator({
  className,
  decorative = true,
  orientation = "horizontal",
  ...props
}: ComponentPropsWithoutRef<typeof SeparatorPrimitive.Root>) {
  return (
    <SeparatorPrimitive.Root
      className={cn("lens-separator", className)}
      data-orientation={orientation}
      decorative={decorative}
      orientation={orientation}
      {...props}
    />
  );
}
