import "./widgetPresentation.css";
import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

// Standard work-area surface: full-bleed flex column on Lens panel tokens.
// Chat, explorer, and file tree share this color so the right pane reads as
// one continuous surface. Re-theme through Lens foundation variables, not by
// editing each call site.
//
// Header-overlay padding is NOT added here — it depends on how the surface
// is mounted. Single-surface panes reserve the scalable AppHeader height
// themselves; workbench chrome owns any surrounding pane spacing.

export function PanelSurface({
  className,
  children,
  variant = "default",
  ...rest
}: HTMLAttributes<HTMLDivElement> & { variant?: "default" | "flush" }) {
  return (
    <div
      className={cn("lens-panel-surface", className)}
      data-variant={variant}
      {...rest}
    >
      {children}
    </div>
  );
}
