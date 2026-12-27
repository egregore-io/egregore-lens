/**
 * The lines a page puts into the left rail while it is open, all in one look.
 * A page hands them over itself, so a press changes the page directly:
 *
 *   <CompanionContent kind="lists"><RailLines label="Jobs">...</RailLines></CompanionContent>
 */
import type { ReactNode } from "react";

export function RailLines({ label, children }: { label: string; children: ReactNode }) {
  return <nav className="lens-lr-lines" aria-label={label}>{children}</nav>;
}

export function RailLine({ label, count, icon, current, indented, note, testid, onOpen }: {
  label: string;
  count?: number | null;
  icon?: ReactNode;
  current?: boolean;
  indented?: boolean;
  note?: ReactNode;
  testid?: string;
  /** Without it the line is there, but leads nowhere yet. */
  onOpen?: () => void;
}) {
  return (
    <button type="button" className="lens-lr-row" title={label} disabled={!onOpen} data-indented={indented || undefined}
      aria-current={current ? "page" : undefined} data-testid={testid} onClick={onOpen}>
      {icon}
      <span>{label}</span>
      {note ? <small>{note}</small> : null}
      {count === null || count === undefined ? null : <small>{count}</small>}
    </button>
  );
}

export const RailHeading = ({ children }: { children: ReactNode }) => <h3 className="lens-lr-heading"><span>{children}</span></h3>;
