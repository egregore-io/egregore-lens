// IDE region — vertical-stack container for one or more scaffold panels.
// Has its own header (region label + count) and an empty-state hint when
// no panels live there. The Region itself doesn't decide which scaffolds
// belong here — that's App's job; Region just lays them out.

import type { ReactNode } from "react";

interface Props {
  id: "left" | "right" | "bottom";
  label: string;
  count?: number;
  emptyHint?: string;
  children: ReactNode;
  isEmpty?: boolean;
}

export function Region({ id, label, count, emptyHint, children, isEmpty }: Props) {
  return (
    <section className={`region region-${id}`} aria-label={label}>
      <header className="region-head">
        <span className="cap region-label">{label}</span>
        {count !== undefined && count > 0 && (
          <span className="region-count cap">{count}</span>
        )}
      </header>
      <div className="region-body">
        {isEmpty ? (
          <div className="region-empty">
            <p className="muted">{emptyHint ?? `Nothing in this region.`}</p>
          </div>
        ) : (
          children
        )}
      </div>
    </section>
  );
}
