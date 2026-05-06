// Right drawer — compact review/file-browser shape.
//
// The drawer still hosts ordered tabs internally, but the chrome exposes
// them as icon-only views, like a review sidebar. The kebab owns toggles
// and tab closing so there is no "close whole panel" button in the main
// toolbar.

import { useEffect, useRef, useState, type ReactNode } from "react";

export interface SidePanelTab {
  // Stable id — used to match the active tab and to detect "this
  // scaffold is open" from outside the panel (e.g. LeftPanel toggles).
  id: string;
  title: string;
  icon?: ReactNode;
  body: ReactNode;
}

export interface ScaffoldOption {
  // The id is the same as SidePanelTab.id — toggling open/close uses
  // these as keys so the kebab menu can drive open state via a single
  // dispatch.
  id: string;
  label: string;
  icon?: ReactNode;
  // True if this scaffold is currently open as a tab. The kebab
  // checkmark shows accordingly.
  open: boolean;
  onToggle: () => void;
}

interface Props {
  tabs: SidePanelTab[];
  activeId: string | null;
  width: number;
  // True = expand to take the full canvas (Codex parity). The aside
  // grows past its rightWidth and pushes the chat off-screen.
  maximized?: boolean;
  onToggleMaximize?: () => void;
  onActivate: (id: string) => void;
  onCloseTab: (id: string) => void;
  // Close the entire panel (drops every tab).
  onClose: () => void;
  // Options shown under the kebab "..." menu — typically every
  // scaffold available on the active profile, with `open` reflecting
  // whether it's currently a tab.
  scaffoldOptions?: ScaffoldOption[];
  // Click handler for the "+" button. Caller decides what to do
  // (open a picker, default-add the next un-opened scaffold, etc.).
  onAddTab?: () => void;
}

export function RightPanel({
  tabs,
  activeId,
  width,
  maximized = false,
  onToggleMaximize,
  onActivate,
  onCloseTab,
  onClose,
  scaffoldOptions,
  onAddTab,
}: Props) {
  const open = tabs.length > 0;
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0] ?? null;
  const [kebabOpen, setKebabOpen] = useState(false);
  const kebabRef = useRef<HTMLDivElement>(null);

  // Close the kebab on outside click.
  useEffect(() => {
    if (!kebabOpen) return;
    const handler = (e: MouseEvent) => {
      if (!kebabRef.current?.contains(e.target as Node)) setKebabOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [kebabOpen]);

  return (
    <aside
      className={`app-shell-right ${open ? "is-open" : "is-closed"} ${maximized ? "is-maximized" : ""}`}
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
        {open && (
          <header className="right-panel-head">
            <div className="right-panel-tabs" role="tablist">
              <span className="right-panel-active-title" title={active?.title ?? "Panel"}>
                {active?.title ?? "Panel"}
              </span>
            </div>

            <div className="right-panel-head-actions">
              {scaffoldOptions && scaffoldOptions.length > 0 && (
                <div
                  className="right-panel-kebab-wrap"
                  ref={kebabRef}
                >
                  <button
                    type="button"
                    className="right-panel-kebab"
                    onClick={() => setKebabOpen((v) => !v)}
                    title="Toggle scaffolds"
                    aria-haspopup="menu"
                    aria-expanded={kebabOpen}
                  >
                    …
                  </button>
                  {kebabOpen && (
                    <div className="right-panel-kebab-menu" role="menu">
                      <div className="cap right-panel-kebab-cap">Scaffolds</div>
                      {scaffoldOptions.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          role="menuitemcheckbox"
                          aria-checked={opt.open}
                          className={`right-panel-kebab-item ${opt.open ? "is-on" : ""}`}
                          onClick={() => {
                            opt.onToggle();
                          }}
                        >
                          <span className="right-panel-kebab-glyph" aria-hidden>
                            {opt.open ? "●" : "○"}
                          </span>
                          {opt.icon && (
                            <span className="right-panel-kebab-icon" aria-hidden>
                              {opt.icon}
                            </span>
                          )}
                          <span className="right-panel-kebab-label">
                            {opt.label}
                          </span>
                        </button>
                      ))}
                      {active && (
                        <>
                          <div className="right-panel-kebab-sep" />
                          <button
                            type="button"
                            role="menuitem"
                            className="right-panel-kebab-item"
                            onClick={() => {
                              onCloseTab(active.id);
                              setKebabOpen(false);
                            }}
                          >
                            <span className="right-panel-kebab-glyph" aria-hidden>×</span>
                            <span className="right-panel-kebab-label">
                              Close {active.title}
                            </span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className="right-panel-kebab-item"
                            onClick={() => {
                              onClose();
                              setKebabOpen(false);
                            }}
                          >
                            <span className="right-panel-kebab-glyph" aria-hidden>×</span>
                            <span className="right-panel-kebab-label">Close all views</span>
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}
              <div className="right-panel-view-tabs" role="tablist" aria-label="Right panel views">
                {tabs.map((tab) => {
                  const isActive = tab.id === active?.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      className={`right-panel-view-tab ${isActive ? "is-active" : ""}`}
                      onClick={() => onActivate(tab.id)}
                      title={tab.title}
                      aria-label={tab.title}
                    >
                      {tab.icon ?? <span className="right-panel-view-fallback" aria-hidden />}
                    </button>
                  );
                })}
              </div>
              {onAddTab && (
                <button
                  type="button"
                  className="right-panel-icon-btn"
                  onClick={onAddTab}
                  title="Add scaffold tab"
                  aria-label="Add scaffold tab"
                >
                  +
                </button>
              )}
              {onToggleMaximize && (
                <button
                  type="button"
                  className="right-panel-icon-btn right-panel-maximize"
                  onClick={onToggleMaximize}
                  title={maximized ? "Restore panel" : "Maximize panel"}
                  aria-label={maximized ? "Restore panel" : "Maximize panel"}
                  aria-pressed={maximized}
                >
                  {maximized ? "⇲" : "⇱"}
                </button>
              )}
            </div>
          </header>
        )}
        {active && <div className="right-panel-body">{active.body}</div>}
      </div>
    </aside>
  );
}
