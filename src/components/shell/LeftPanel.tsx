// Left sidebar — Codex-shape navigation. Holds Search / Plugins /
// Automations rows (placeholders for parity), plus Projects (Profiles
// list) and Chats (Sessions list) sections, with Settings + Inspector
// in the footer.
//
// Replaces the ActivityBar role: anything that used to be a far-left
// icon (Files / Notes / Tasks / Shell / Logs) lives here as a section
// row OR keeps its activity-bar icon when the sidebar is collapsed.
//
// The actual session/profile lists are mounted as their existing
// SessionsPanel / ProfilesPanel components — preserves all current
// behavior (rename, delete, switch).

import { useState, type ReactNode } from "react";
import { Icons } from "../ActivityBar";
import { SessionsPanel } from "../SessionsPanel";
import { ProfilesPanel } from "../ProfilesPanel";

const SECTION_EXPAND_KEY = "lens.left_panel.section_expanded";

function loadExpandedSections(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(SECTION_EXPAND_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Record<string, boolean>;
  } catch {
    return {};
  }
}

export interface LeftPanelChatsProps {
  provider: string | null;
  scaffolds: string[];
  onSessionSwitched: () => void;
  onSessionReset?: () => void;
  onSessionLoadStart?: (label?: string) => void;
  refreshKey?: number;
}

export interface LeftPanelProjectsProps {
  onApplied: () => void;
  onOpenSettings: () => void;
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
  chats: LeftPanelChatsProps;
  projects: LeftPanelProjectsProps;
  panelToggles: LeftPanelToggle[];
  footerActions: LeftPanelFooterAction[];
  onOpenSettings: () => void;
}

const NewChatIcon = (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round">
    <path d="M2.5 12V4a1 1 0 0 1 1-1h6" />
    <path d="M2.5 12a1 1 0 0 0 1 1H11" />
    <path d="M11 13l1.5-1.5" />
    <path d="M10 5.5l3 3-4.5 4.5H5.5v-3l4.5-4.5z" />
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
  chats,
  projects,
  panelToggles,
  footerActions,
  onOpenSettings,
}: Props) {
  // Each section's expanded state persists across reloads. Default
  // expanded for first-launch parity with the prior render.
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>(
    loadExpandedSections,
  );
  const isExpanded = (id: string): boolean => expandedSections[id] ?? true;
  const toggleSection = (id: string) => {
    setExpandedSections((prev) => {
      const next = { ...prev, [id]: !(prev[id] ?? true) };
      try {
        localStorage.setItem(SECTION_EXPAND_KEY, JSON.stringify(next));
      } catch {
        // Persistence failures are non-critical — state still works for the session.
      }
      return next;
    });
  };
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
          <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round">
            <rect x="2" y="3" width="12" height="10" rx="1" />
            <path d="M6 3v10" />
          </svg>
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
            onToggleExpanded={() => toggleSection("panels")}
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
            <Section
              id="projects"
              title="Projects"
              hint="Switch the active profile."
              expanded={isExpanded("projects")}
              onToggleExpanded={() => toggleSection("projects")}
            >
              <ProfilesPanel
                onApplied={projects.onApplied}
                onOpenSettings={projects.onOpenSettings}
                refreshKey={projects.refreshKey}
              />
            </Section>

            <Section
              id="chats"
              title="Chats"
              hint="Resume a saved session."
              expanded={isExpanded("chats")}
              onToggleExpanded={() => toggleSection("chats")}
              actions={[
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
  actions?: { id: string; icon: ReactNode; label: string; onClick: () => void }[];
  children: ReactNode;
}) {
  return (
    <div className="left-panel-section" data-expanded={expanded ? "true" : "false"}>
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
