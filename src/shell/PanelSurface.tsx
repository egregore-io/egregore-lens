import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

// Standard work-area surface: full-bleed flex column on the `--panel` token
// (chat + explorer + file tree share this color so the right pane reads as
// one continuous surface). Re-theme by changing `--panel` in styles.css —
// not by editing each call site.
//
// Header-overlay padding is NOT added here — it depends on how the surface
// is mounted. Single-surface slots (chat, rail) need pt-9 because they
// render directly into the panel root. Multi-surface slots (side) get the
// padding from SlotFrame's Tabs wrapper above PanelSurface, so doubling
// it would leave a 72px gap. Call sites add pt-9 themselves when needed.

export function PanelSurface({
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "flex h-full w-full flex-col bg-panel text-panel-foreground",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}
