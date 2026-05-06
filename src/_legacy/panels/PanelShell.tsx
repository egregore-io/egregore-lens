// Wrapper for a scaffold "document" — header + collapsible body, with an
// optional expand button that lets the parent pop the panel into a modal.

import { useState, type ReactNode } from "react";

interface Props {
  type: string;
  summary?: string;
  children: ReactNode;
  defaultOpen?: boolean;
  onExpand?: () => void;        // fire to open in modal
  expanded?: boolean;           // hide expand+collapse when rendered inside modal
}

export function PanelShell({
  type,
  summary,
  children,
  defaultOpen = true,
  onExpand,
  expanded = false,
}: Props) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyVisible = expanded || open;

  return (
    <section className={`panel ${expanded ? "panel-expanded" : ""}`}>
      <header
        className="panel-head"
        onClick={() => !expanded && setOpen((o) => !o)}
        style={{ cursor: expanded ? "default" : "pointer" }}
      >
        <span className="cap">{type.replace(/_/g, " ")}</span>
        <div className="panel-head-right">
          {summary && <span className="panel-summary">{summary}</span>}
          {!expanded && onExpand && (
            <button
              className="panel-icon-btn"
              onClick={(e) => {
                e.stopPropagation();
                onExpand();
              }}
              title="Expand"
              aria-label="Expand"
            >
              ⤢
            </button>
          )}
          {!expanded && <span className="panel-toggle">{open ? "−" : "+"}</span>}
        </div>
      </header>
      {bodyVisible && <div className="panel-body">{children}</div>}
    </section>
  );
}
