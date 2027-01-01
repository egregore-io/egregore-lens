import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Minus, Plus, type LucideIcon } from "lucide-react";
import "./PaneDock.css";

/** The tools of what a pane shows, floating over its foot. The pane's content is the dock's positioned parent. */
export function PaneDock({ label, children }: { label: string; children: ReactNode }) {
  return <div className="pane-dock" role="toolbar" aria-label={label}>{children}</div>;
}

export function DockButton({ icon: Icon, label, title = label, spare, ...button }: {
  icon: LucideIcon;
  label: string;
  title?: string;
  /** Goes first where there is little room; it must be reachable elsewhere too. */
  spare?: boolean;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" aria-label={label} title={title} data-spare={spare ? "" : undefined} {...button}>
      <Icon aria-hidden="true" />
    </button>
  );
}

/** Tools that belong together, with their name where there is room. */
export function DockGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="pane-dock-group" role="group" aria-label={label}>
      <span aria-hidden="true">{label}</span>
      {children}
    </div>
  );
}

export const DockBreak = () => <span className="pane-dock-break" aria-hidden="true" />;

/** Smaller, the size now (a press fits it again), larger. A side without a next size is off. */
export function DockZoom({ percent, onSmaller, onLarger, onFit }: {
  percent: number;
  onSmaller: (() => void) | null;
  onLarger: (() => void) | null;
  onFit: () => void;
}) {
  return (
    <>
      <DockButton icon={Minus} label="Smaller" disabled={!onSmaller} onClick={onSmaller ?? undefined} />
      <button type="button" className="pane-dock-size" aria-label={`${percent}%. Fit again`} title="Fit again" onClick={onFit}>{percent}%</button>
      <DockButton icon={Plus} label="Larger" disabled={!onLarger} onClick={onLarger ?? undefined} />
    </>
  );
}
