import * as React from "react";
import { ScrollArea as ScrollAreaPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

type ScrollAreaProps = React.ComponentPropsWithoutRef<typeof ScrollAreaPrimitive.Root> & {
  viewportClassName?: string;
};

export const ScrollArea = React.forwardRef<HTMLDivElement, ScrollAreaProps>(
  function ScrollArea(
    {
      children,
      className,
      onScroll,
      viewportClassName,
      ...props
    },
    ref,
  ) {
    return (
      <ScrollAreaPrimitive.Root
        className={cn("lens-scroll-area", className)}
        type="hover"
        {...props}
      >
        <ScrollAreaPrimitive.Viewport
          className={cn("lens-scroll-area-viewport", viewportClassName)}
          onScroll={onScroll}
          ref={ref}
        >
          {children}
        </ScrollAreaPrimitive.Viewport>
        <ScrollBar />
        <ScrollAreaPrimitive.Corner className="lens-scroll-area-corner" />
      </ScrollAreaPrimitive.Root>
    );
  },
);

export function ScrollBar({
  className,
  orientation = "vertical",
  ...props
}: React.ComponentPropsWithoutRef<typeof ScrollAreaPrimitive.Scrollbar>) {
  return (
    <ScrollAreaPrimitive.Scrollbar
      className={cn("lens-scroll-bar", className)}
      data-orientation={orientation}
      orientation={orientation}
      {...props}
    >
      <ScrollAreaPrimitive.Thumb className="lens-scroll-thumb" />
    </ScrollAreaPrimitive.Scrollbar>
  );
}
