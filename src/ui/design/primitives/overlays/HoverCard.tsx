import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import type { ComponentProps } from "react";
import { HoverCard as HoverCardPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

// The base hover primitive (Owner 2026-07-05): ANY rich hover surface — agent
// profile cards, artifact previews, link peeks — rides this one behavior:
// open intent delay, leave grace (pointer can travel into the card),
// viewport-aware positioning via Radix collision handling, portal rendering,
// and scroll/escape dismissal. Features supply CONTENT ONLY; hand-rolled
// hover timers + manual positioning (the old nexus hovercard) are a defect.

export const HOVER_CARD_OPEN_DELAY_MS = 300;
export const HOVER_CARD_CLOSE_DELAY_MS = 200;

export function HoverCard({
  openDelay = HOVER_CARD_OPEN_DELAY_MS,
  closeDelay = HOVER_CARD_CLOSE_DELAY_MS,
  ...props
}: ComponentProps<typeof HoverCardPrimitive.Root>) {
  return (
    <HoverCardPrimitive.Root
      openDelay={openDelay}
      closeDelay={closeDelay}
      {...props}
    />
  );
}

export function HoverCardTrigger(
  props: ComponentProps<typeof HoverCardPrimitive.Trigger>,
) {
  return <HoverCardPrimitive.Trigger {...props} />;
}

export function HoverCardContent({
  align = "start",
  className,
  sideOffset = 6,
  collisionPadding = 8,
  ...props
}: ComponentProps<typeof HoverCardPrimitive.Content>) {
  return (
    <HoverCardPrimitive.Portal>
      <HoverCardPrimitive.Content
        {...useThemeScopeProps()}
        align={align}
        className={cn("lens-hovercard-content", className)}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        {...props}
      />
    </HoverCardPrimitive.Portal>
  );
}
