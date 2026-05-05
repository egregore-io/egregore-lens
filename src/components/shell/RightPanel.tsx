// Codex-shape right panel — content-aware sliding host. Hosts a
// single registered "side panel content" at a time. App.tsx owns the
// active state and passes it in; this component just renders the
// chrome + body and emits an onClose callback.
//
// Shape:
//   ┌──────────────────────────────┐
//   │ [icon] Title              ✕  │  ← header
//   ├──────────────────────────────┤
//   │                              │
//   │       body                   │
//   │                              │
//   └──────────────────────────────┘
//
// Animation: when content is non-null, the .right-panel-shell slides
// in via transform translateX(100%) → 0; the aside's width animates
// from 0 → `width` so the grid track follows. .panel-animated +
// [data-panel] on the parent lets the transition inherit cleanly.

import type { ReactNode } from "react";

export interface SidePanelContent {
  // Stable id — used by toggles to detect "this panel is open" state.
  id: string;
  title: string;
  icon?: ReactNode;
  body: ReactNode;
}

interface Props {
  active: SidePanelContent | null;
  onClose: () => void;
  width: number;
}

export function RightPanel({ active, onClose, width }: Props) {
  const open = active != null;

  return (
    <aside
      className={`app-shell-right ${open ? "is-open" : "is-closed"}`}
      data-panel="right"
      data-state={open ? "open" : "closed"}
      style={
        {
          "--app-shell-right-w": open ? `${width}px` : "0px",
          width: open ? `${width}px` : "0px",
        } as React.CSSProperties
      }
      aria-hidden={!open}
    >
      <div className="right-panel-shell">
        {active && (
          <>
            <header className="right-panel-head">
              {active.icon && (
                <span className="right-panel-head-icon" aria-hidden>
                  {active.icon}
                </span>
              )}
              <span className="right-panel-head-title">{active.title}</span>
              <button
                type="button"
                className="right-panel-close"
                onClick={onClose}
                title="Close panel"
                aria-label="Close panel"
              >
                ✕
              </button>
            </header>
            <div className="right-panel-body">{active.body}</div>
          </>
        )}
      </div>
    </aside>
  );
}
