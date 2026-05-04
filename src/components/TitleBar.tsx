// Custom title bar — replaces the default OS chrome (decorations:false in
// tauri.conf.json) with a Starship-shaped breadcrumb + native-style window
// controls. Drag region covers the whole row except interactive elements.

import { useState, useEffect, useRef } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

export interface TitleBarProps {
  profileName?: string | null;
  sessionTitle?: string | null;
  cwd?: string | null;
  // Click handlers — wire to the existing panels / settings.
  onProfileClick?: () => void;
  onSessionClick?: () => void;
  onCwdClick?: () => void;
  // Menu items rendered as a dropdown from the leading ≡ trigger. Each
  // entry is either a clickable item or a divider.
  menus?: TitleBarMenu[];
}

export interface TitleBarMenu {
  label: string;
  items: TitleBarMenuItem[];
}

export type TitleBarMenuItem =
  | { kind: "item"; label: string; onClick: () => void; accelerator?: string; disabled?: boolean }
  | { kind: "divider" };

export function TitleBar({
  profileName,
  sessionTitle,
  cwd,
  onProfileClick,
  onSessionClick,
  onCwdClick,
  menus = [],
}: TitleBarProps) {
  // The menu has two visual modes:
  //   collapsed → just the ≡ trigger + the Starship breadcrumb
  //   expanded  → top-level menu triggers (File / View / Help) replace
  //               the breadcrumb; clicking one opens its own dropdown.
  // Click ≡ to morph between them; click outside to collapse back.
  const [expanded, setExpanded] = useState(false);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const menuRootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!expanded) return;
    const onDocClick = (e: MouseEvent) => {
      if (!menuRootRef.current) return;
      if (!menuRootRef.current.contains(e.target as Node)) {
        setExpanded(false);
        setOpenMenu(null);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [expanded]);

  const onMin = () => getCurrentWindow().minimize();
  const onMax = () => getCurrentWindow().toggleMaximize();
  const onClose = () => getCurrentWindow().close();

  return (
    <div className="title-bar" data-tauri-drag-region>
      <div className="title-bar-menus" ref={menuRootRef}>
        <button
          type="button"
          className={`title-bar-burger ${expanded ? "is-open" : ""}`}
          onClick={() => {
            setExpanded((v) => !v);
            setOpenMenu(null);
          }}
          aria-label="Application menu"
          aria-expanded={expanded}
          title="Application menu"
        >
          ≡
        </button>
        {expanded &&
          menus.map((menu) => {
            const isOpen = openMenu === menu.label;
            return (
              <div key={menu.label} className="title-bar-menu">
                <button
                  type="button"
                  className={`title-bar-menu-trigger ${isOpen ? "is-open" : ""}`}
                  onClick={() => setOpenMenu(isOpen ? null : menu.label)}
                  onMouseEnter={() => {
                    // Hover-jump between top-level menus once one is
                    // already open — matches native menubar behaviour.
                    if (openMenu !== null) setOpenMenu(menu.label);
                  }}
                >
                  {menu.label}
                </button>
                {isOpen && (
                  <div className="title-bar-menu-pop" role="menu">
                    {menu.items.map((item, i) =>
                      item.kind === "divider" ? (
                        <div key={`d-${i}`} className="title-bar-menu-divider" />
                      ) : (
                        <button
                          key={item.label}
                          type="button"
                          role="menuitem"
                          className="title-bar-menu-item"
                          disabled={item.disabled}
                          onClick={() => {
                            item.onClick();
                            setOpenMenu(null);
                            setExpanded(false);
                          }}
                        >
                          <span className="title-bar-menu-item-label">{item.label}</span>
                          {item.accelerator && (
                            <span className="title-bar-menu-item-accel">{item.accelerator}</span>
                          )}
                        </button>
                      ),
                    )}
                  </div>
                )}
              </div>
            );
          })}
      </div>

      {!expanded && (
        <div className="title-bar-breadcrumb">
          {profileName && (
            <button
              type="button"
              className="title-bar-chip"
              onClick={onProfileClick}
              title="Active profile — click to open the Profiles switcher"
            >
              <span className="title-bar-chip-glyph" aria-hidden>◆</span>
              <span className="title-bar-chip-label">{profileName}</span>
            </button>
          )}
          {profileName && <Separator />}
          <button
            type="button"
            className="title-bar-chip"
            onClick={onSessionClick}
            title="Current session — click to open Sessions"
          >
            <span className="title-bar-chip-glyph" aria-hidden>⌥</span>
            <span className="title-bar-chip-label">
              {sessionTitle || "new"}
            </span>
          </button>
          {cwd && (
            <>
              <Separator />
              <button
                type="button"
                className="title-bar-chip"
                onClick={onCwdClick}
                title={cwd}
              >
                <span className="title-bar-chip-glyph" aria-hidden></span>
                <span className="title-bar-chip-label">{shortenCwd(cwd)}</span>
              </button>
            </>
          )}
        </div>
      )}

      <div className="title-bar-spacer" data-tauri-drag-region />

      <div className="title-bar-controls">
        <button
          type="button"
          className="title-bar-control"
          onClick={onMin}
          title="Minimize"
          aria-label="Minimize"
        >
          ⎯
        </button>
        <button
          type="button"
          className="title-bar-control"
          onClick={onMax}
          title="Maximize"
          aria-label="Maximize"
        >
          ▢
        </button>
        <button
          type="button"
          className="title-bar-control title-bar-control-close"
          onClick={onClose}
          title="Close"
          aria-label="Close"
        >
          ✕
        </button>
      </div>
    </div>
  );
}

function Separator() {
  return <span className="title-bar-sep" data-tauri-drag-region>·</span>;
}

function shortenCwd(cwd: string): string {
  // Replace $HOME with ~ for readability — same convention as Starship.
  // Falls back to the raw path on non-unix-y inputs.
  const homeMatch = cwd.match(/^\/home\/[^/]+|^\/Users\/[^/]+/);
  if (homeMatch) return cwd.replace(homeMatch[0], "~");
  return cwd;
}
