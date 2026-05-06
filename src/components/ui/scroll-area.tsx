import * as React from "react"

import { cn } from "@/lib/utils"

// Native scroll, not Radix overlay. Radix's overlay layer doubled up
// against the WebKit native bar (and wasn't always reliably hidden) —
// global `*::-webkit-scrollbar` styling in styles.css gives a subtle
// thumb on its own. Existing call sites just need a flexible scroll
// container, so this matches that shape (`size-full overflow-auto`)
// without dragging Radix in.

function ScrollArea({
  className,
  children,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="scroll-area"
      className={cn("relative overflow-auto", className)}
      {...props}
    >
      {children}
    </div>
  )
}

// Compatibility re-export — old call sites that reached for the manual
// scrollbar mount get a no-op so they don't crash. New code should not
// import this.
function ScrollBar() {
  return null
}

export { ScrollArea, ScrollBar }
