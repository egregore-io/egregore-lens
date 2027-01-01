/**
 * The lines a page puts into the left rail while it is open, all in one look.
 * A page hands them over itself, so a press changes the page directly:
 *
 *   <WindowList kind="lists" label="Jobs"><RailLines label="Jobs">...</RailLines></WindowList>
 */
import type { ReactNode } from "react";

export function RailLines({ label, children }: { label: string; children: ReactNode }) {
  return <nav className="lens-lr-lines" aria-label={label}>{children}</nav>;
}

export function RailLine({
  label,
  subtitle,
  featured,
  count,
  icon,
  current,
  indented,
  branch,
  note,
  testid,
  onOpen,
}: {
  label: string;
  subtitle?: string;
  featured?: boolean;
  count?: number | null;
  icon?: ReactNode;
  current?: boolean;
  indented?: boolean;
  branch?: "middle" | "end";
  note?: ReactNode;
  testid?: string;
  /** Without it the line is there, but leads nowhere yet. */
  onOpen?: () => void;
}) {
  const shownIcon = indented ? null : icon;
  return (
    <button
      type="button"
      className="lens-lr-row"
      title={label}
      disabled={!onOpen}
      data-featured={featured ? "true" : undefined}
      data-indented={indented || undefined}
      data-branch={branch}
      aria-current={current ? "page" : undefined}
      data-testid={testid}
      onClick={onOpen}
    >
      {branch ? <i className="lens-lr-branch" aria-hidden="true" /> : null}
      {shownIcon ? (
        <i className={featured ? "lens-lr-face" : "lens-lr-mark"} aria-hidden="true">
          {shownIcon}
        </i>
      ) : null}
      {featured ? (
        <span className="lens-lr-featured-text">
          <b className="lens-lr-featured-name">{label}</b>
          {subtitle ? <small className="lens-lr-featured-sub">{subtitle}</small> : null}
        </span>
      ) : (
        <span>{label}</span>
      )}
      {!featured && note ? <small>{note}</small> : null}
      {!featured && (count === null || count === undefined) ? null : !featured ? <small>{count}</small> : null}
    </button>
  );
}

export const RailHeading = ({ children }: { children: ReactNode }) => <h3 className="lens-lr-heading"><span>{children}</span></h3>;
