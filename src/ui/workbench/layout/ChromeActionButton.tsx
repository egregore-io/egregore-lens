// ChromeActionButton — THE window-control primitive (missing-primitives hunt
// A3). Every frame/overlay chrome action (split, maximize, float, detach,
// dock, close) composes this; the icon-in-a-chrome-button markup lives ONCE.
import type { ComponentType } from "react";

export function ChromeActionButton({
  icon: Icon,
  label,
  title,
  onClick,
  close = false,
  dataTestId,
}: {
  icon: ComponentType<{ className?: string }>;
  /** Accessible name; also the hover title unless `title` overrides. */
  label: string;
  title?: string;
  onClick: () => void;
  /** Close-tinted variant (the destructive corner action). */
  close?: boolean;
  dataTestId?: string;
}) {
  return (
    <button
      type="button"
      className={
        close
          ? "lens-tile-frame-action lens-tile-frame-action-close"
          : "lens-tile-frame-action"
      }
      title={title ?? label}
      aria-label={label}
      data-testid={dataTestId}
      onClick={onClick}
    >
      <Icon className="lens-layout-action-icon" />
    </button>
  );
}
