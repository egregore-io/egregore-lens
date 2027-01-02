import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import {
  forwardRef,
  type ComponentProps,
  type ComponentPropsWithoutRef,
  type ComponentRef,
} from "react";
import { Popover as PopoverPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

export function Popover(
  props: ComponentProps<typeof PopoverPrimitive.Root>,
) {
  return <PopoverPrimitive.Root {...props} />;
}

export const PopoverAnchor = forwardRef<
  ComponentRef<typeof PopoverPrimitive.Anchor>,
  ComponentPropsWithoutRef<typeof PopoverPrimitive.Anchor>
>(function PopoverAnchor(props, ref) {
  return <PopoverPrimitive.Anchor ref={ref} {...props} />;
});

// Forwards its ref: a Slot that wraps the trigger (a tooltip trigger) must
// reach the real button, or React drops the ref and the wrapper is unanchored.
export const PopoverTrigger = forwardRef<
  ComponentRef<typeof PopoverPrimitive.Trigger>,
  ComponentPropsWithoutRef<typeof PopoverPrimitive.Trigger>
>(function PopoverTrigger(props, ref) {
  return <PopoverPrimitive.Trigger ref={ref} {...props} />;
});

export function PopoverContent({
  align = "center",
  className,
  sideOffset = 4,
  collisionPadding = 8,
  onEscapeKeyDown,
  ...props
}: ComponentProps<typeof PopoverPrimitive.Content>) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        {...useThemeScopeProps()}
        align={align}
        className={cn("lens-popover-content", className)}
        collisionPadding={collisionPadding}
        sideOffset={sideOffset}
        onEscapeKeyDown={(event) => {
          onEscapeKeyDown?.(event);
          event.stopPropagation();
        }}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}
