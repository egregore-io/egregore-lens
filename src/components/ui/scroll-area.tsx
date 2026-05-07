import * as React from "react"
import { ScrollArea as ScrollAreaPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

type ScrollAreaProps = React.ComponentPropsWithoutRef<typeof ScrollAreaPrimitive.Root> & {
  viewportClassName?: string
}

// shadcn/Radix scroll area. We forward refs and scroll events to the
// viewport because app code reads/writes scrollTop directly.
const ScrollArea = React.forwardRef<HTMLDivElement, ScrollAreaProps>(function ScrollArea({
  className,
  viewportClassName,
  children,
  onScroll,
  ...props
}, ref) {
  return (
    <ScrollAreaPrimitive.Root
      data-slot="scroll-area"
      className={cn("relative overflow-hidden", className)}
      type="hover"
      {...props}
    >
      <ScrollAreaPrimitive.Viewport
        data-slot="scroll-area-viewport"
        ref={ref}
        onScroll={onScroll}
        className={cn(
          "size-full rounded-[inherit]",
          viewportClassName,
        )}
      >
        {children}
      </ScrollAreaPrimitive.Viewport>
      <ScrollBar />
      <ScrollAreaPrimitive.Corner />
    </ScrollAreaPrimitive.Root>
  )
})

function ScrollBar({
  className,
  orientation = "vertical",
  ...props
}: React.ComponentPropsWithoutRef<typeof ScrollAreaPrimitive.Scrollbar>) {
  return (
    <ScrollAreaPrimitive.Scrollbar
      data-slot="scroll-area-scrollbar"
      orientation={orientation}
      className={cn(
        "flex touch-none select-none transition-colors",
        orientation === "vertical" &&
          "h-full w-2.5 border-l border-l-transparent p-px",
        orientation === "horizontal" &&
          "h-2.5 flex-col border-t border-t-transparent p-px",
        className,
      )}
      {...props}
    >
      <ScrollAreaPrimitive.Thumb
        data-slot="scroll-area-thumb"
        className="relative flex-1 rounded-full border border-[rgb(24_24_24_/_0.7)] bg-[rgb(54_54_54_/_0.72)] transition-colors hover:border-[rgb(112_112_112_/_0.72)] hover:bg-[rgb(46_46_46_/_0.94)] active:border-[rgb(132_132_132_/_0.82)] active:bg-[rgb(58_58_58_/_0.98)]"
      />
    </ScrollAreaPrimitive.Scrollbar>
  )
}

export { ScrollArea, ScrollBar }
