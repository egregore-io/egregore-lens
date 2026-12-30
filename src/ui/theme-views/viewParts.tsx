import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { cn } from "@/lib/utils";
import "./viewParts.css";

/** What every view can use, as `import { Row } from "lens"`. */
export const VIEW_PARTS = {
  Title: ({ children }: { children?: ReactNode }) => <h2 className="lens-view-title">{children}</h2>,
  Text: ({ children }: { children?: ReactNode }) => <p className="lens-view-text">{children}</p>,
  /** A line one can press, with the mouse or the keyboard. */
  Row: ({ onPress, children, className, ...rest }: ComponentPropsWithoutRef<"button"> & { onPress?: () => void }) =>
    <button type="button" {...rest} className={cn("lens-view-row", className)} onClick={onPress}>{children}</button>,
  Button: ({ onPress, children, className, ...rest }: ComponentPropsWithoutRef<"button"> & { onPress?: () => void }) =>
    <button type="button" {...rest} className={cn("lens-view-button", className)} onClick={onPress}>{children}</button>,
  /** Where a ticket stands. */
  Stage: ({ of }: { of: { stage: { name: string; kind: string } } }) => <span className="lens-view-stage" data-kind={of.stage.kind}>{of.stage.name}</span>,
  /** Side by side: `columns` as in CSS, or as many as fit. */
  Grid: ({ columns = "repeat(auto-fit, minmax(16rem, 1fr))", gap = "1rem", children }: { columns?: string; gap?: string; children?: ReactNode }) =>
    <div className="lens-view-grid" style={{ gridTemplateColumns: columns, gap }}>{children}</div>,
  /** Below each other. */
  Stack: ({ gap = "0.5rem", children }: { gap?: string; children?: ReactNode }) => <div className="lens-view-stack" style={{ gap }}>{children}</div>,
};
