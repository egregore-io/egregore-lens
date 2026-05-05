// Left sidebar — Codex-shape navigation. Holds Search / Plugins /
// Automations rows (placeholders for parity), Projects (workspace
// folders, v1 = current cwd), and Chats (SessionsPanel). Profiles are
// NOT a sidebar section — they open as a modal from the title-bar
// profile chip.
//
// Anything that used to be a far-left icon (Files / Notes / Tasks /
// Shell / Logs) lives in the Panels section here as a quick-toggle.

import type { ReactNode } from "react";
import { Icons } from "../ActivityBar";
import { SessionsPanel } from "../SessionsPanel";

export interface LeftPanelChatsProps {
  provider: string | null;
  scaffolds: string[];
  onSessionSwitched: () => void;
  onSessionReset?: () => void;
  onSessionLoadStart?: (label?: string) => void;
  refreshKey?: number;
}

export interface LeftPanelFooterAction {
  id: string;
  label: string;
  icon: ReactNode;
  active: boolean;
  onToggle: () => void;
}

// Each entry is a quick-toggle for a scaffold/builtin panel that lives
// in the right or bottom region. Replaces the old ActivityBar's icon
// strip so users can see at a glance which panels are mounted/visible.
export interface LeftPanelToggle {
  id: string;
  label: string;
  icon: ReactNode;
  visible: boolean;
  onToggle: () => void;
}

interface Props {
  collapsed: boolean;
  onToggleCollapsed: () => void;
  // Click handler for the "New chat" primary row. Tears down current
  // session + clears chat state — App.tsx wires this to the same path
  // SessionsPanel "+ New" uses.
  onNewChat: () => void;
  // Projects (workspace folders). v1 surfaces a single project — the
  // Lens process's cwd — as a static row. Project switching infra
  // lands later.
  currentProjectLabel: string | null;
  chats: LeftPanelChatsProps;
  panelToggles: LeftPanelToggle[];
  footerActions: LeftPanelFooterAction[];
  onOpenSettings: () => void;
  // Lifted section expanded state — App.tsx owns the map so title-bar
  // chips can flip Chats open from outside the LeftPanel.
  expandedSections: Record<string, boolean>;
  onToggleSection: (id: string) => void;
}

const NewChatIcon = (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round">
    <path d="M2.5 12V4a1 1 0 0 1 1-1h6" />
    <path d="M2.5 12a1 1 0 0 0 1 1H11" />
    <path d="M11 13l1.5-1.5" />
    <path d="M10 5.5l3 3-4.5 4.5H5.5v-3l4.5-4.5z" />
  </svg>
);

const FolderIcon = (
  <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 5a1 1 0 0 1 1-1h3.5l1.5 1.5H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5Z" />
  </svg>
);

// Funnel — Codex's "filter" affordance on section headers.
const FilterIcon = (
  <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 4h12" />
    <path d="M4 8h8" />
    <path d="M6.5 12h3" />
  </svg>
);

// Folder-plus — "add project" affordance, paired with the folder
// concept in the Projects section.
const FolderPlusIcon = (
  <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 5a1 1 0 0 1 1-1h3.5l1.5 1.5H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5Z" />
    <path d="M8 7.5v3M6.5 9h3" />
  </svg>
);

const SearchIcon = (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="7" cy="7" r="4" />
    <path d="M10 10l3 3" />
  </svg>
);

const PluginsIcon = (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 3h4v4H3zM9 3h4v4H9zM3 9h4v4H3zM9 9h4v4H9z" />
  </svg>
);

const AutomationsIcon = (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="8" cy="8" r="2" />
    <path d="M8 1v3M8 12v3M1 8h3M12 8h3M3.5 3.5l2 2M10.5 10.5l2 2M3.5 12.5l2-2M10.5 5.5l2-2" />
  </svg>
);


export function LeftPanel({
  collapsed,
  onToggleCollapsed,
  onNewChat,
  currentProjectLabel,
  chats,
  panelToggles,
  footerActions,
  onOpenSettings,
  expandedSections,
  onToggleSection,
}: Props) {
  const isExpanded = (id: string): boolean => expandedSections[id] ?? true;
  return (
    <nav className="left-panel" aria-label="Sidebar">
      <div className="left-panel-head">
        <button
          type="button"
          className="left-panel-toggle"
          title="Toggle sidebar (Ctrl+B)"
          aria-label="Toggle sidebar"
          onClick={onToggleCollapsed}
        >
          {/* Plain <img> — webkit-gtk in this build drops both inline
              svg and css mask-image but renders external svg via <img>
              (the brand sigil at /black-sigil.svg is the proof). The
              source svg ships with a black fill; CSS filter inverts
              the channel so it reads as parchment on the dark canvas. */}
          <img
            src="/icons/sidebar-toggle.svg"
            alt=""
            aria-hidden
            className="left-panel-toggle-img"
            draggable={false}
          />
        </button>
        {!collapsed && (
          <div className="left-panel-nav-history" aria-label="History (placeholder)">
            <button type="button" className="left-panel-nav-btn" disabled title="Back">
              ‹
            </button>
            <button type="button" className="left-panel-nav-btn" disabled title="Forward">
              ›
            </button>
          </div>
        )}
      </div>

      <div className="left-panel-body">
        <NavRow icon={NewChatIcon} label="New chat" onClick={onNewChat} />
        <NavRow icon={SearchIcon} label="Search" shortcut="Ctrl+K" disabled />
        <NavRow icon={PluginsIcon} label="Plugins" disabled />
        <NavRow icon={AutomationsIcon} label="Automations" disabled />

        {!collapsed && panelToggles.length > 0 && (
          <Section
            id="panels"
            title="Panels"
            hint="Toggle scaffold panels in the right and bottom docks."
            expanded={isExpanded("panels")}
            onToggleExpanded={() => onToggleSection("panels")}
          >
            <div className="left-panel-section-list left-panel-toggle-list">
              {panelToggles.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className={`left-panel-row ${t.visible ? "is-active" : ""}`}
                  onClick={t.onToggle}
                  title={t.label}
                  aria-pressed={t.visible}
                >
                  <span className="left-panel-row-icon">{t.icon}</span>
                  <span className="left-panel-row-label">{t.label}</span>
                  <span
                    className="left-panel-row-shortcut"
                    aria-hidden
                    title={t.visible ? "visible" : "hidden"}
                  >
                    {t.visible ? "●" : "○"}
                  </span>
                </button>
              ))}
            </div>
          </Section>
        )}

        {!collapsed && (
          <>
            {/* Projects = workspace folders. v1: a single static row
                pointing at the Lens process's cwd. Project switching
                will get a real impl when the data model lands. */}
            <Section
              id="projects"
              title="Projects"
              hint="Workspace folders that own the chat history."
              expanded={isExpanded("projects")}
              onToggleExpanded={() => onToggleSection("projects")}
              actions={[
                {
                  id: "filter-projects",
                  label: "Filter projects (coming soon)",
                  icon: FilterIcon,
                  onClick: () => {},
                },
                {
                  id: "add-project",
                  label: "Add project (coming soon)",
                  icon: FolderPlusIcon,
                  onClick: () => {},
                },
              ]}
            >
              {currentProjectLabel ? (
                <button
                  type="button"
                  className="left-panel-row is-active"
                  title={currentProjectLabel}
                  disabled
                >
                  <span className="left-panel-row-icon">{FolderIcon}</span>
                  <span className="left-panel-row-label">{currentProjectLabel}</span>
                </button>
              ) : (
                <div className="left-panel-section-empty">No project bound.</div>
              )}
            </Section>

            <Section
              id="chats"
              title="Chats"
              hint="Resume a saved session."
              expanded={isExpanded("chats")}
              onToggleExpanded={() => onToggleSection("chats")}
              actions={[
                {
                  id: "filter-chats",
                  label: "Filter chats (coming soon)",
                  icon: FilterIcon,
                  onClick: () => {},
                },
                {
                  id: "new-chat",
                  label: "New chat",
                  icon: NewChatIcon,
                  onClick: onNewChat,
                },
              ]}
            >
              <SessionsPanel
                provider={chats.provider}
                scaffolds={chats.scaffolds}
                onSessionSwitched={chats.onSessionSwitched}
                onSessionReset={chats.onSessionReset}
                onSessionLoadStart={chats.onSessionLoadStart}
                refreshKey={chats.refreshKey}
              />
            </Section>
          </>
        )}
      </div>

      <div className="left-panel-foot">
        {footerActions.map((a) => (
          <button
            key={a.id}
            type="button"
            className={`left-panel-row ${a.active ? "is-active" : ""}`}
            onClick={a.onToggle}
            title={a.label}
            aria-pressed={a.active}
          >
            <span className="left-panel-row-icon">{a.icon}</span>
            <span className="left-panel-row-label">{a.label}</span>
          </button>
        ))}
        <button
          type="button"
          className="left-panel-row"
          onClick={onOpenSettings}
          title="Settings (Ctrl+,)"
        >
          <span className="left-panel-row-icon">{Icons.Settings}</span>
          <span className="left-panel-row-label">Settings</span>
        </button>
      </div>
    </nav>
  );
}

function NavRow({
  icon,
  label,
  shortcut,
  active,
  onClick,
  disabled,
}: {
  icon: ReactNode;
  label: string;
  shortcut?: string;
  active?: boolean;
  onClick?: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className={`left-panel-row ${active ? "is-active" : ""}`}
      onClick={onClick}
      disabled={disabled}
      title={disabled ? `${label} — coming soon` : label}
    >
      <span className="left-panel-row-icon">{icon}</span>
      <span className="left-panel-row-label">{label}</span>
      {shortcut && <span className="left-panel-row-shortcut">{shortcut}</span>}
    </button>
  );
}

function Section({
  id,
  title,
  hint,
  expanded,
  onToggleExpanded,
  actions,
  children,
}: {
  id: string;
  title: string;
  hint?: string;
  expanded: boolean;
  onToggleExpanded: () => void;
  // Right-aligned action icons inside the section header (e.g. Chats's
  // "+" and filter buttons). Each is a button — Codex parity.
  actions?: {
    id: string;
    icon: ReactNode;
    label: string;
    onClick: () => void;
    disabled?: boolean;
  }[];
  children: ReactNode;
}) {
  return (
    <div
      className="left-panel-section"
      data-section-id={id}
      data-expanded={expanded ? "true" : "false"}
    >
      <div className="left-panel-section-head-row">
        <button
          type="button"
          className="left-panel-section-head cap"
          title={hint}
          onClick={onToggleExpanded}
          aria-expanded={expanded}
          aria-controls={`left-panel-section-${id}`}
        >
          {/* Chevron is visible only on hover/focus — Codex's section
              headers are clean, but we still need the collapse affordance.
              Position is reserved with width:10px so layout doesn't jump. */}
          <span className="left-panel-section-chevron" aria-hidden>
            {expanded ? "▾" : "▸"}
          </span>
          <span>{title}</span>
        </button>
        {actions && actions.length > 0 && (
          <div className="left-panel-section-head-actions">
            {actions.map((a) => (
              <button
                key={a.id}
                type="button"
                className="left-panel-section-action"
                title={a.label}
                aria-label={a.label}
                onClick={a.onClick}
                disabled={a.disabled}
              >
                {a.icon}
              </button>
            ))}
          </div>
        )}
      </div>
      {expanded && (
        <div id={`left-panel-section-${id}`} className="left-panel-section-list">
          {children}
        </div>
      )}
    </div>
  );
}
