import type { CSSProperties, HTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";
import "./projectMark.css";

/** The owner supplies identity artwork/color and current work facts. */
export function ProjectMark({
  name, glyph, color, working, size = "default", className, style, ...props
}: Omit<HTMLAttributes<HTMLSpanElement>, "color"> & {
  name: string; glyph?: ReactNode; color?: string | null; working?: number | null; size?: "default" | "lg";
}) {
  const identity = color ? { "--project-mark-ink": color } as CSSProperties : undefined;
  return <span {...props} className={cn("lens-project-mark", className)} data-size={size} style={{ ...style, ...identity }} aria-hidden="true">
    {glyph ?? Array.from(name.trim()).slice(0, 2).join("").toUpperCase()}
    {working != null && <i data-working={working > 0} />}
  </span>;
}
