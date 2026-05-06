// Thin bottom status bar — Zed/VS Code style.
// Single line, dense, low chrome. Hosts agent status, provider, scaffolds,
// API mode, and token usage. Replaces the cluttered topbar-right region.

import type { ReactNode } from "react";

interface Props {
  left?: ReactNode;
  center?: ReactNode;
  right?: ReactNode;
}

export function StatusBar({ left, center, right }: Props) {
  return (
    <footer className="status-bar" role="status" aria-label="Status bar">
      <div className="status-bar-left">{left}</div>
      <div className="status-bar-center">{center}</div>
      <div className="status-bar-right">{right}</div>
    </footer>
  );
}

// Small utility for consistent inline status segments. Each segment is a
// muted, monospaced cell separated by a thin vertical divider. Use the
// `accent` prop to lift a value to the foreground.
export function StatusItem({
  label,
  children,
  title,
  accent,
  onClick,
}: {
  label?: string;
  children: ReactNode;
  title?: string;
  accent?: "ok" | "warn" | "error" | "muted";
  onClick?: () => void;
}) {
  const Tag = onClick ? "button" : "span";
  return (
    <Tag
      className={`status-item ${accent ? `status-item-${accent}` : ""} ${onClick ? "is-clickable" : ""}`}
      title={title}
      onClick={onClick}
      type={onClick ? "button" : undefined}
    >
      {label && <span className="status-item-label">{label}</span>}
      <span className="status-item-value">{children}</span>
    </Tag>
  );
}
