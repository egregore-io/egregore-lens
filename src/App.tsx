// Lens — Codex-shape agent workspace.
//
// Layout:
//
//   ┌─ TitleBar ───────────────────────────────────────────────┐
//   │  ≡  ◆ profile · ⌥ session ·  cwd          [_][▢][✕]   │
//   ├──────────┬─────────────────────────────┬─────────────────┤
//   │ LeftPanel│ MainCanvas                  │ Right (Region)  │
//   │  Search  │  EditorTabs (when open)     │  Files          │
//   │  Plugins │  ChatPane                   │  Notes          │
//   │  Auto    │                             │  Tasks          │
//   │  Projects│                             │                 │
//   │   (prof) │                             │                 │
//   │  Chats   │                             │                 │
//   │   (sess) │                             │                 │
//   │  Settings├─ ComposerFooter ────────────┤                 │
//   │          │  status · model · usage     │                 │
//   │          ├─ BottomDock (Region) ───────┤                 │
//   │          │  Shell · Logs               │                 │
//   └──────────┴─────────────────────────────┴─────────────────┘
//
// LeftPanel houses sessions/profiles/settings (replaces the old
// ActivityBar). ComposerFooter sits under the chat input and absorbs
// the old StatusBar's contents. Right + Bottom use Region.tsx unchanged
// (drag/drop tab groups preserved). Inspector is a floating overlay.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getActiveProfile,
  getContext,
  getMessages,
  initAgent,
  invokeScaffold,
  listProviders,
  listScaffolds,
  listSessions,
  sendMessage,
  stopSend,
  injectMessage,
  onToken,
  onToolEvent,
  onSnapshot,
  onTurnComplete,
  type ToolEvent,
  type SendMode,
} from "./lib/ipc";
import { TitleBar, type TitleBarMenu, type TitleBarMenuItem } from "./components/TitleBar";
import { useSubscribe } from "./lib/useSubscribe";
import type {
  ChatStreamItem,
  ContextSnapshot,
  ProviderGroup,
  ScaffoldInfo,
  ScaffoldPanelData,
  ShellState,
  InternalNotesState,
  FileManagerState,
  TaskListState,
  ToolCallChip,
  NoteBlock,
} from "./lib/types";
import { ChatPane } from "./components/ChatPane";
import { InspectorWindow } from "./components/InspectorWindow";
import { LogsPanel } from "./components/LogsPanel";
// ApiModeSelect + SubscriptionUsage live inside the composer surface
// now (rendered via ChatPane's composerInside slot). UsageMeter stays
// in the ComposerFooter status row. ScaffoldPicker mounts in
// SettingsPanel.
import { ApiModeSelect } from "./components/ApiModeSelect";
import { SubscriptionUsage } from "./components/SubscriptionUsage";
import { ProviderLogo } from "./components/ProviderLogo";
import {
  Region,
  type RegionPanel,
  type RegionRenderGroup,
} from "./components/Region";
import { Resizer } from "./components/Resizer";
import { Icons } from "./components/ActivityBar";
import { LeftPanel } from "./components/shell/LeftPanel";
import { ComposerFooter } from "./components/shell/ComposerFooter";
import { EditorTabs } from "./components/EditorTabs";
import { FileViewer } from "./components/FileViewer";
import { NoteViewer } from "./components/NoteViewer";
// SessionsPanel + ProfilesPanel are mounted inside LeftPanel now —
// their imports moved with the rendering responsibility.
import { SettingsPanel } from "./components/SettingsPanel";
import { ProfilesModal } from "./components/ProfilesModal";
import { RightPanel, type SidePanelTab } from "./components/shell/RightPanel";
import { ScaffoldPanel } from "./components/panels";
import { PanelShell } from "./components/panels/PanelShell";
import { ShellPanel } from "./components/panels/ShellPanel";
import { InternalNotesPanel } from "./components/panels/InternalNotesPanel";
import { FileManagerPanel } from "./components/panels/FileManagerPanel";
import { TaskListPanel } from "./components/panels/TaskListPanel";
import { DefaultPanel } from "./components/panels/DefaultPanel";
import "./App.css";

// ============================================================
// Persistence keys
// ============================================================
const STORAGE_KEY = "lens.provider";
const SCAFFOLDS_KEY = "lens.scaffolds";
const LAYOUT_KEY = "lens.layout";
const API_MODE_KEY = "lens.api_mode";

const VALID_MODES: SendMode[] = ["acall", "call", "astream", "stream", "events"];

// Type-while-busy queue priority levels. Mirrors Claude Code's
// now/next/later model:
//   - "now":   preempt the current turn — call stop, then send
//              immediately when the cancellation lands. Use when the
//              user wants to redirect the agent mid-thought.
//   - "next":  jump to head of queue, fires as the very next turn
//              after the current tool loop completes naturally. Use
//              when "let it finish but then do this".
//   - "later": append to tail (default). Use for "stack this on
//              after everything else queued is done".
//
// Drain order is `now > next > later`, FIFO within each priority —
// older "next" submissions still beat newer "next" submissions.
export type QueuePriority = "now" | "next" | "later";

export interface QueuedMessage {
  id: string;
  content: string;
  priority: QueuePriority;
}

// Sort comparator for the drain order. Stable sort + this comparator
// preserves FIFO within priority. Lower number = higher priority.
const PRIORITY_RANK: Record<QueuePriority, number> = {
  now: 0,
  next: 1,
  later: 2,
};

function loadApiMode(): SendMode {
  try {
    const raw = localStorage.getItem(API_MODE_KEY);
    if (raw && (VALID_MODES as string[]).includes(raw)) return raw as SendMode;
  } catch {
    // ignore
  }
  return "acall";
}

// ============================================================
// Dockable panels — region + ordered index, mutable, persisted.
// Foundation for VS-Code-style drag-and-drop. Stage 1 lifts this out
// of a constant map so subsequent stages (tabs, DnD) have a target to
// mutate. No DnD yet — defaults reproduce today's behavior.
// ============================================================
type RegionId = "left" | "right" | "bottom";

interface PanelPlacement {
  region: RegionId;
  // Group within the region (0-indexed). Each group renders as its own
  // tab strip + body, stacked vertically (left/right regions) or
  // horizontally (bottom region) — like VS Code's "split editor".
  group: number;
  index: number;
  hidden?: boolean;
}

// Panel id namespace: scaffold types ("file_manager", "shell", …) and
// built-in ids ("sessions"). Stable strings, single registry — that's
// what lets placement persist across snapshots.
const DEFAULT_PLACEMENT: Record<string, PanelPlacement> = {
  // File manager joins notes/tasks in the right region. The old
  // left-region zone was retired — sessions/profiles now live in the
  // LeftPanel sidebar directly, not as Region tabs.
  file_manager: { region: "right", group: 0, index: 0 },
  internal_notes: { region: "right", group: 0, index: 1 },
  task_list: { region: "right", group: 0, index: 2 },
  shell: { region: "bottom", group: 0, index: 0 },
  // Logs sits as a tab next to Shell in the bottom region.
  logs: { region: "bottom", group: 0, index: 1, hidden: true },
  // Sessions and profiles are rendered by LeftPanel directly. Their
  // placement entries are kept (hidden) so legacy code paths that
  // togglePanelVisibility("sessions"/"profiles") still resolve, but
  // they no longer surface as Region tabs.
  sessions: { region: "right", group: 0, index: 99, hidden: true },
  profiles: { region: "right", group: 0, index: 100, hidden: true },
};

interface BuiltinPanel {
  id: string;
}

const BUILTIN_PANELS: BuiltinPanel[] = [
  { id: "sessions" },
  { id: "profiles" },
  { id: "logs" },
];

type RegionPanelEntry =
  | { kind: "scaffold"; panelId: string; data: ScaffoldPanelData; group: number; index: number }
  | { kind: "builtin"; panelId: string; group: number; index: number };

interface RegionGroupEntry {
  group: number;        // numeric id within region
  panels: RegionPanelEntry[];
}

function activeTabKey(region: RegionId, group: number): string {
  return `${region}:${group}`;
}

// User-facing tab labels. Falls back to a humanized panel id.
const PANEL_LABELS: Record<string, string> = {
  file_manager: "Files",
  shell: "Shared shell",
  internal_notes: "Notes",
  task_list: "Tasks",
  sessions: "Sessions",
  logs: "Logs",
  profiles: "Profiles",
};
function panelLabel(id: string): string {
  return PANEL_LABELS[id] ?? id.replace(/_/g, " ");
}

// Renumber group + index entries in a region after moves so groups are
// contiguous (0..g-1) and indexes within each group are 0..n-1. Skips
// groups that became empty (e.g. last panel moved out). Pure.
function compactRegion(
  placement: Record<string, PanelPlacement>,
  region: RegionId,
): Record<string, PanelPlacement> {
  const inRegion = Object.entries(placement).filter(([, p]) => p.region === region);
  if (inRegion.length === 0) return placement;
  // Bucket by current group id, sort within bucket by index.
  const buckets = new Map<number, [string, PanelPlacement][]>();
  for (const entry of inRegion) {
    const g = entry[1].group;
    if (!buckets.has(g)) buckets.set(g, []);
    buckets.get(g)!.push(entry);
  }
  const orderedGroupIds = [...buckets.keys()].sort((a, b) => a - b);
  const next = { ...placement };
  orderedGroupIds.forEach((oldGroupId, newGroupId) => {
    const entries = buckets.get(oldGroupId)!.sort((a, b) => a[1].index - b[1].index);
    entries.forEach(([id, p], i) => {
      if (p.group !== newGroupId || p.index !== i) {
        next[id] = { ...p, group: newGroupId, index: i };
      }
    });
  });
  return next;
}

// ============================================================
// Layout state — region visibility + sizes + placement map, persisted.
// Schema:
//   2: sessionsOpen/sessionsWidth retired; placement[id] = {region, index}.
//   3: placement adds `group: number`; activeTab keyed by "region:group"
//      to support multiple groups (splits) per region.
//   4: Codex-shape shell pivot. Left region retired; any panel placed
//      there migrates to the right region. New `sidebarCollapsed` flag.
//      `leftWidth` is reused as the LeftPanel sidebar width.
//   5: `sectionExpanded` map lifted out of LeftPanel-local state into
//      LayoutState so the title-bar chips can flip a section open.
// ============================================================
const LAYOUT_SCHEMA = 5;

interface LayoutState {
  schema: number;
  // Region open/close flags retired: regions auto-collapse when no
  // visible panels live there. Toggle individual panels via the
  // sidebar / view menu instead.
  logsOpen: boolean;
  inspectorOpen: boolean;
  settingsOpen: boolean;
  // True = sidebar collapsed to icon-rail width. Toggled by Ctrl+B
  // or the burger button in the LeftPanel head.
  sidebarCollapsed: boolean;
  // Sidebar width when expanded. (Was `leftWidth` for the old left
  // Region; reused unchanged so legacy persisted values still apply.)
  leftWidth: number;
  rightWidth: number;
  bottomHeight: number;
  placement: Record<string, PanelPlacement>;
  // Keyed by `${region}:${group}` (see activeTabKey). One active panel
  // per group, persisted.
  activeTab: Record<string, string | null>;
  // Per-section expanded flag for the LeftPanel sections (panels /
  // projects / chats). Lifted into LayoutState so the title-bar chips
  // (which sit outside the LeftPanel) can flip a section open without
  // poking into LeftPanel internals. Default `undefined` reads as true.
  sectionExpanded: Record<string, boolean>;
}

const DEFAULT_LAYOUT: LayoutState = {
  schema: LAYOUT_SCHEMA,
  logsOpen: false,
  inspectorOpen: false,
  settingsOpen: false,
  sidebarCollapsed: false,
  leftWidth: 260,
  rightWidth: 340,
  bottomHeight: 220,
  placement: { ...DEFAULT_PLACEMENT },
  activeTab: {},
  sectionExpanded: {},
};

const MIN_PANEL = 180;
const MAX_PANEL = 700;
const MIN_HEIGHT = 120;
const MAX_HEIGHT = 600;

function loadLayout(): LayoutState {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    if (!raw) return DEFAULT_LAYOUT;
    const parsed = JSON.parse(raw) as Partial<LayoutState> & {
      sessionsOpen?: boolean;
      sessionsWidth?: number;
    };
    const layout: LayoutState = {
      ...DEFAULT_LAYOUT,
      ...parsed,
      // Merge placement map, preferring stored entries over seeds for
      // keys that exist in both. Unknown keys (panels added in future
      // versions) are still picked up from DEFAULT_PLACEMENT.
      placement: { ...DEFAULT_PLACEMENT, ...(parsed.placement ?? {}) },
      schema: LAYOUT_SCHEMA,
    };
    const fromSchema = parsed.schema ?? 1;
    // Schema 1 → 2: sessionsOpen/sessionsWidth retired. Translate
    // sessionsOpen into placement.sessions.hidden so users keep their
    // last-known visibility for the Sessions panel.
    if (fromSchema < 2 && parsed.sessionsOpen !== undefined) {
      layout.placement = {
        ...layout.placement,
        sessions: {
          ...(layout.placement.sessions ?? DEFAULT_PLACEMENT.sessions),
          hidden: !parsed.sessionsOpen,
        },
      };
    }
    // Schema 2 → 3: placement gains `group: number` (everything → 0);
    // activeTab is re-keyed from {region: id} to "region:group" → id.
    if (fromSchema < 3) {
      const migratedPlacement: Record<string, PanelPlacement> = {};
      for (const [id, p] of Object.entries(layout.placement)) {
        migratedPlacement[id] = {
          ...p,
          group: typeof (p as PanelPlacement).group === "number"
            ? (p as PanelPlacement).group
            : 0,
        };
      }
      layout.placement = migratedPlacement;
      // Old activeTab shape: { left: id, right: id, bottom: id }.
      const oldActive = (parsed.activeTab ?? {}) as Record<string, string | null>;
      const migratedActive: Record<string, string | null> = {};
      for (const r of ["left", "right", "bottom"] as RegionId[]) {
        const id = oldActive[r];
        if (id) migratedActive[activeTabKey(r, 0)] = id;
      }
      layout.activeTab = migratedActive;
    }
    // Schema 3 → 4: left region retired. Any panel still placed in the
    // left region moves to the right region, appended after existing
    // entries in group 0. Sessions/profiles are now LeftPanel-resident,
    // so their placement entries are kept hidden as harmless dead state.
    if (fromSchema < 4) {
      const placement = { ...layout.placement };
      const rightG0 = Object.entries(placement).filter(
        ([, p]) => p.region === "right" && p.group === 0,
      );
      let nextIdx =
        rightG0.length === 0 ? 0 : Math.max(...rightG0.map(([, p]) => p.index)) + 1;
      for (const [id, p] of Object.entries(placement)) {
        if (p.region !== "left") continue;
        if (id === "sessions" || id === "profiles") {
          placement[id] = { ...p, hidden: true };
        } else {
          placement[id] = { ...p, region: "right", group: 0, index: nextIdx++ };
        }
      }
      layout.placement = placement;
      layout.sidebarCollapsed = layout.sidebarCollapsed ?? false;
    }
    // Schema 5: section expanded state moved into LayoutState (was in
    // its own localStorage key inside LeftPanel). Migrate the old key
    // once if present.
    if (fromSchema < 5 && Object.keys(layout.sectionExpanded ?? {}).length === 0) {
      try {
        const legacy = localStorage.getItem("lens.left_panel.section_expanded");
        if (legacy) {
          layout.sectionExpanded = JSON.parse(legacy) as Record<string, boolean>;
        }
      } catch {
        // Non-critical — fall through with the default empty map.
      }
    }
    return layout;
  } catch {
    return DEFAULT_LAYOUT;
  }
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

// Fold a tool_event into the chat stream. `start` appends a running chip,
// `end`/`error` mutate the most recent matching chip in-place. We match by
// name + most-recent-running so concurrent calls of the same tool stay
// distinct in append order.
function mergeToolEvent(prev: ChatStreamItem[], ev: ToolEvent): ChatStreamItem[] {
  if (ev.phase === "start") {
    const chip: ToolCallChip = {
      kind: "tool_call",
      id: crypto.randomUUID(),
      name: ev.name,
      params: ev.params,
      status: "running",
      timestamp: Date.now(),
    };
    return [...prev, chip];
  }

  // For end/error, find the most recent matching running chip and mutate.
  const next = [...prev];
  for (let i = next.length - 1; i >= 0; i--) {
    const it = next[i];
    if (
      it.kind === "tool_call" &&
      it.name === ev.name &&
      it.status === "running"
    ) {
      if (ev.phase === "end") {
        next[i] = {
          ...it,
          status: ev.ok ? "done" : "error",
          result: ev.result,
          durationMs: ev.duration_ms,
        };
      } else {
        next[i] = { ...it, status: "error", error: ev.error };
      }
      return next;
    }
  }
  // No matching running chip — append a terminal chip so the event isn't lost.
  if (ev.phase === "end") {
    return [
      ...prev,
      {
        kind: "tool_call",
        id: crypto.randomUUID(),
        name: ev.name,
        params: ev.params,
        status: ev.ok ? "done" : "error",
        result: ev.result,
        durationMs: ev.duration_ms,
        timestamp: Date.now(),
      },
    ];
  }
  return [
    ...prev,
    {
      kind: "tool_call",
      id: crypto.randomUUID(),
      name: ev.name,
      params: {},
      status: "error",
      error: ev.error,
      timestamp: Date.now(),
    },
  ];
}

// ============================================================
// Provider bootstrap
// ============================================================
function pickInitialProvider(groups: ProviderGroup[]): string | null {
  if (groups.length === 0) return null;
  const allModelIds = groups.flatMap((g) => g.models.map((m) => m.id));
  const availableIds = groups
    .filter((g) => g.available)
    .flatMap((g) => g.models.map((m) => m.id));
  const stored = localStorage.getItem(STORAGE_KEY);
  if (stored && availableIds.includes(stored)) return stored;
  if (availableIds.length > 0) return availableIds[0];
  return allModelIds[0] ?? null;
}

// Render a file path as a Codex-shape breadcrumb: parent / parent /
// file. Replaces $HOME with ~ for readability. Used in right-panel
// file tabs so the user can see where the file lives at a glance.
function breadcrumbFor(path: string): string {
  const home = "/home/";
  let display = path;
  if (path.startsWith(home)) {
    const rest = path.slice(home.length);
    const slash = rest.indexOf("/");
    display = slash === -1 ? "~" : `~/${rest.slice(slash + 1)}`;
  }
  return display.split("/").filter(Boolean).join(" / ");
}

// Pull a workspace-level cwd from the snapshot. Prefers shell (canonical
// per agent.state.cwd convention), then file_manager working_dir.
function deriveCwd(snapshot: ContextSnapshot | null): string | null {
  if (!snapshot) return null;
  for (const s of snapshot.scaffolds) {
    if (s.type === "shell") {
      const st = s.state as ShellState;
      if (st?.current_directory) return st.current_directory;
    }
  }
  for (const s of snapshot.scaffolds) {
    if (s.type === "file_manager") {
      const st = s.state as FileManagerState;
      if (st?.working_dir) return st.working_dir;
    }
  }
  return null;
}

// ============================================================
// Modal expand — lifted to App so it works regardless of region.
// ============================================================
function ScaffoldExpanded({
  data,
  onInvoke,
  onOpenInEditor,
}: {
  data: ScaffoldPanelData;
  onInvoke?: (t: string, op: string, params: Record<string, unknown>) => Promise<void> | void;
  onOpenInEditor?: (path: string) => void;
}) {
  switch (data.type) {
    case "shell":
      return (
        <PanelShell type="shell" summary={data.summary} expanded>
          <ShellPanel summary={data.summary} state={data.state as ShellState} onInvoke={onInvoke} />
        </PanelShell>
      );
    case "internal_notes":
      return (
        <PanelShell type="internal notes" summary={data.summary} expanded>
          <InternalNotesPanel
            summary={data.summary}
            state={data.state as InternalNotesState}
            onInvoke={onInvoke}
            onOpenInEditor={onOpenInEditor}
          />
        </PanelShell>
      );
    case "file_manager":
      return (
        <PanelShell type="file manager" summary={data.summary} expanded>
          <FileManagerPanel
            summary={data.summary}
            state={data.state as FileManagerState}
            onInvoke={onInvoke}
            onOpenInEditor={onOpenInEditor}
          />
        </PanelShell>
      );
    case "task_list":
      return (
        <PanelShell type="task list" summary={data.summary} expanded>
          <TaskListPanel
            summary={data.summary}
            state={data.state as TaskListState}
            onInvoke={onInvoke}
          />
        </PanelShell>
      );
    default:
      return (
        <PanelShell type={data.type} summary={data.summary} expanded>
          <DefaultPanel type={data.type} summary={data.summary} state={data.state} />
        </PanelShell>
      );
  }
}

// ============================================================
// App
// ============================================================
export default function App() {
  const [provider, setProvider] = useState<string | null>(null);
  // availableScaffolds was consumed by the in-status-bar ScaffoldPicker
  // before the SubscriptionUsage pill replaced it. The setter is still
  // kept (and called below) so the catalog flows into anything else
  // that might need it; the unused getter is dropped.
  const [, setAvailableScaffolds] = useState<ScaffoldInfo[]>([]);
  const [scaffolds, setScaffolds] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(SCAFFOLDS_KEY);
      return raw ? (JSON.parse(raw) as string[]) : [];
    } catch {
      return [];
    }
  });
  const [ready, setReady] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [items, setItems] = useState<ChatStreamItem[]>([]);
  const [streaming, setStreaming] = useState("");
  const [snapshot, setSnapshot] = useState<ContextSnapshot | null>(null);
  const [layout, setLayout] = useState<LayoutState>(loadLayout);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // Profiles modal — opens from the title-bar profile chip. Profiles
  // are no longer a sidebar section; the chip is the canonical entry
  // point for switching/managing profiles.
  const [profilesModalOpen, setProfilesModalOpen] = useState(false);
  // Right-panel tab list (Codex-shape). Empty array = panel closed.
  // Toggles add/remove tabs via openScaffoldInRightPanel + closeTab.
  const [sidePanelTabs, setSidePanelTabs] = useState<SidePanelTab[]>([]);
  const [sidePanelActiveId, setSidePanelActiveId] = useState<string | null>(null);
  const [rightPanelMaximized, setRightPanelMaximized] = useState(false);
  const rightPanelOpen = sidePanelTabs.length > 0;
  const [busy, setBusy] = useState(false);
  // Type-while-busy queue with three priority levels (mirrors CC's
  // now/next/later model):
  //   - "now":   preempt the current turn — call stop, then submit
  //              immediately when the turn ends
  //   - "next":  jump to head of queue, ahead of any "later" items
  //   - "later": default; append to tail of queue
  // The drain useEffect picks items in priority order: now > next >
  // later, FIFO within priority. Each "now" item also triggers
  // stop() to release the current turn so the drain fires promptly.
  const [pendingMessages, setPendingMessages] = useState<QueuedMessage[]>([]);
  const [apiMode, setApiMode] = useState<SendMode>(loadApiMode);
  const [activeTabPath, setActiveTabPath] = useState<string | null>(null);
  // Editor tabs are user-controlled, NOT a mirror of agent context.
  // Tabs appear when the user explicitly opens a file (clicks in the tree,
  // clicks a row in the side panel's "Open files"). Tabs disappear when the
  // user closes a tab, or when the underlying file leaves agent context.
  // Reads issued by the LLM do NOT auto-tab — the user opens those manually
  // from the side panel if/when they want to view them.
  const [tabbedPaths, setTabbedPaths] = useState<Set<string>>(new Set());
  // Bumped after end-of-turn auto-save so the SessionsPanel re-fetches the
  // list (new sessions appear, current session's title may have updated).
  const [sessionsRefreshKey, setSessionsRefreshKey] = useState(0);
  // Title of the current session — surfaced in the TitleBar breadcrumb so
  // the user always knows which conversation they're on. Pulled from
  // listSessions() and refreshed on `sessions_changed` events.
  const [currentSessionTitle, setCurrentSessionTitle] = useState<string | null>(null);
  // True while a session restore is in flight (Python is rebuilding the
  // agent + replaying messages). ChatPane swaps its body for a loading
  // state during this window so the previous session's messages don't
  // linger and the user knows the click registered.
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionLoadingLabel, setSessionLoadingLabel] = useState<string | null>(null);
  // Transient — the panel id being dragged. Drives drop-target highlights.
  // Not persisted; resets on dragend or successful drop.
  const [draggingPanelId, setDraggingPanelId] = useState<string | null>(null);
  // Active profile metadata, surfaced in the status bar so the user can
  // see at a glance which profile the agent is running under, AND used
  // as the source of truth for `provider` + `scaffolds` so any mutation
  // path (apply, save, etc.) can sync the running agent without going
  // through init_agent twice.
  const [activeProfile, setActiveProfile] = useState<{
    id: string;
    name: string;
    provider: string;
    scaffolds: string[];
    builtin: boolean;
  } | null>(null);
  const streamingRef = useRef("");
  // After apply_profile (etc.) the backend has already built the agent
  // with the profile's provider/scaffolds. We then sync App's `provider`
  // and `scaffolds` state so they reflect reality — but that re-trigger
  // would fire init_agent AGAIN, double-rebuilding. This ref tells the
  // [provider, scaffolds] effect to skip exactly one run.
  const skipNextInitRef = useRef(false);
  // Don't bootstrap an agent until the user gestures (sends a chat or
  // applies a profile). Lets users browse profiles + tweak settings on
  // first launch without committing to whatever localStorage/default
  // happened to be set. Flipped to true on first user action.
  const agentBootedRef = useRef(false);
  // The task_id of the in-flight send_message turn (if any). The
  // backend's send_message returns this immediately and emits the
  // final reply later via `turn_complete` keyed by the same id; we
  // match on it so out-of-order events from a stale turn don't get
  // applied to the new one.
  const activeTaskRef = useRef<string | null>(null);

  const refreshActiveProfile = useCallback(async () => {
    try {
      const r = await getActiveProfile();
      setActiveProfile({
        id: r.profile_id,
        name: r.bundle.name || r.profile_id,
        provider: r.bundle.provider,
        scaffolds: r.bundle.scaffolds,
        builtin: r.bundle.builtin,
      });
    } catch (e) {
      console.debug("getActiveProfile failed", e);
    }
  }, []);
  useEffect(() => {
    void refreshActiveProfile();
  }, [refreshActiveProfile]);
  useSubscribe("profiles_changed", refreshActiveProfile);
  useSubscribe("scaffold_configs_changed", refreshActiveProfile);
  useSubscribe("instructions_changed", refreshActiveProfile);
  useSubscribe("agent_settings_changed", refreshActiveProfile);

  // Current session title — drives the TitleBar breadcrumb. Refresh on
  // boot and whenever the session list changes (auto-save, rename,
  // delete, switch).
  const refreshCurrentSession = useCallback(async () => {
    try {
      const r = await listSessions();
      if (!r.current_session_id) {
        setCurrentSessionTitle(null);
        return;
      }
      const cur = r.sessions.find((s) => s.id === r.current_session_id);
      setCurrentSessionTitle(cur?.title ?? null);
    } catch (e) {
      console.debug("listSessions for title bar failed", e);
    }
  }, []);
  useEffect(() => {
    void refreshCurrentSession();
  }, [refreshCurrentSession, sessionsRefreshKey]);
  useSubscribe("sessions_changed", refreshCurrentSession);

  useEffect(() => {
    localStorage.setItem(API_MODE_KEY, apiMode);
  }, [apiMode]);

  // Drag-resize starting sizes (captured on Resizer mousedown)
  const dragStartRef = useRef<{
    leftWidth: number;
    rightWidth: number;
    bottomHeight: number;
  } | null>(null);

  useEffect(() => {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
  }, [layout]);

  useEffect(() => {
    let unlistenToken: (() => void) | undefined;
    let unlistenTool: (() => void) | undefined;
    let unlistenSnapshot: (() => void) | undefined;
    let unlistenTurn: (() => void) | undefined;
    // Guard against React StrictMode's double-invoke + the async-listener
    // race: cleanup may run BEFORE `await onToolEvent(...)` resolves, so
    // the unlistenTool variable is still undefined when cleanup checks it
    // — cleanup is a no-op, then the listener registers and stays alive
    // when StrictMode re-mounts. Symptom was every Tauri event being
    // processed twice (every tool call rendered as two chips). Setting
    // `cancelled=true` in cleanup makes async resolutions check it and
    // immediately unregister themselves.
    let cancelled = false;
    (async () => {
      try {
        // Boot order: prefer the active profile's provider + scaffolds
        // (profile is the canonical config). Fall back to pickInitial-
        // Provider's heuristic only if the active profile has no provider
        // set yet (first launch under a fresh default profile).
        const [provList, scaffoldList, active] = await Promise.all([
          listProviders(),
          listScaffolds(),
          getActiveProfile().catch(() => null),
        ]);
        if (cancelled) return;
        setAvailableScaffolds(scaffoldList.scaffolds);
        const profileProvider = active?.bundle.provider || null;
        const profileScaffolds = active?.bundle.scaffolds ?? null;
        const chosen = profileProvider || pickInitialProvider(provList.groups);
        if (chosen) setProvider(chosen);
        if (profileScaffolds && profileScaffolds.length > 0) {
          setScaffolds(profileScaffolds);
        }
        if (active) {
          setActiveProfile({
            id: active.profile_id,
            name: active.bundle.name || active.profile_id,
            provider: active.bundle.provider,
            scaffolds: active.bundle.scaffolds,
            builtin: active.bundle.builtin,
          });
        }
      } catch (e) {
        if (cancelled) return;
        console.error("listProviders/listScaffolds failed", e);
        setBootError(String(e));
      }

      const tokenFn = await onToken((delta) => {
        streamingRef.current += delta;
        setStreaming(streamingRef.current);
      });
      if (cancelled) { tokenFn(); return; }
      unlistenToken = tokenFn;

      const toolFn = await onToolEvent((ev) => {
        setItems((prev) => mergeToolEvent(prev, ev));
      });
      if (cancelled) { toolFn(); return; }
      unlistenTool = toolFn;

      const snapFn = await onSnapshot((snap) => {
        // Mid-turn snapshot push — refresh scaffold panels live as the
        // agent operates rather than waiting for send_message to return.
        setSnapshot(snap);
        // Reconcile chat items against the snapshot's full message
        // thread so mid-turn assistant messages (between tool calls)
        // appear live. Existing items are kept; only new messages
        // (matched by id) are appended. Tool chips (added separately
        // via on_tool_event) are untouched.
        const msgs = snap.messages;
        if (msgs && msgs.length > 0) {
          setItems((prev) => {
            // Drop any optimistic placeholders whose role+content the
            // canonical snapshot now covers — otherwise the optimistic
            // uuid and the PACT id are treated as different messages
            // and the same content appears twice in the chat pane.
            const incoming = new Set(
              msgs.map((m) => `${m.role}:${m.content}`)
            );
            const pruned = prev.filter((it) => {
              if (it.kind !== "message") return true;
              if (!it.id.startsWith("optimistic-")) return true;
              return !incoming.has(`${it.role}:${it.content}`);
            });
            const seen = new Set(
              pruned.filter((it) => it.kind === "message").map((it) => it.id)
            );
            const additions = msgs
              .filter((m) => !seen.has(m.id))
              .map((m) => ({ ...m, kind: "message" as const }));
            if (additions.length === 0 && pruned.length === prev.length) {
              return prev;
            }
            return [...pruned, ...additions];
          });
        }
      });
      if (cancelled) { snapFn(); return; }
      unlistenSnapshot = snapFn;

      const turnFn = await onTurnComplete((p) => {
        // Ignore stale events from a previous turn — match on task_id.
        if (activeTaskRef.current && p.task_id !== activeTaskRef.current) return;
        if (p.status === "ok" && p.message) {
          // Dedup: the snapshot reconcile may have already added this
          // exact message under its PACT id while the turn was still
          // in flight. Only append if its id isn't already in items.
          const incoming = p.message!;
          setItems((prev) => {
            if (prev.some((it) => it.kind === "message" && it.id === incoming.id)) {
              return prev;
            }
            return [...prev, { ...incoming, kind: "message" }];
          });
          if (p.snapshot) setSnapshot(p.snapshot);
          setSessionsRefreshKey((k) => k + 1);
        } else if (p.status === "error") {
          console.error("turn error:", p.error);
        }
        // status === "stopped" — drop the streaming buffer; user
        // cancelled mid-turn. No assistant message lands.
        activeTaskRef.current = null;
        streamingRef.current = "";
        setStreaming("");
        setBusy(false);
      });
      if (cancelled) { turnFn(); return; }
      unlistenTurn = turnFn;
    })();
    return () => {
      cancelled = true;
      unlistenToken?.();
      unlistenTool?.();
      unlistenSnapshot?.();
      unlistenTurn?.();
    };
  }, []);

  useEffect(() => {
    if (!provider) return;
    // Skip-once gate: when sync'ing from an apply_profile that's already
    // built the agent on the backend, we don't want to call init_agent
    // again and rebuild it. The ref clears on its first read so future
    // intentional changes to provider/scaffolds still re-init.
    if (skipNextInitRef.current) {
      skipNextInitRef.current = false;
      agentBootedRef.current = true;
      setReady(true);
      return;
    }
    // Don't auto-init on first-mount provider/scaffolds resolution.
    // Wait for an explicit user gesture (apply profile, send chat).
    // After the agent has been booted once, subsequent provider/scaffolds
    // changes do trigger re-init as before.
    if (!agentBootedRef.current) return;
    let cancelled = false;
    (async () => {
      setReady(false);
      setBootError(null);
      try {
        const init = await initAgent(provider, scaffolds);
        if (cancelled) return;
        setSnapshot(init.snapshot);
        setReady(true);
        localStorage.setItem(STORAGE_KEY, provider);
        localStorage.setItem(SCAFFOLDS_KEY, JSON.stringify(scaffolds));
      } catch (e) {
        if (cancelled) return;
        console.error("init_agent failed", e);
        setBootError(String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [provider, scaffolds]);

  useEffect(() => {
    if (!expandedId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpandedId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expandedId]);

  // handleScaffoldsChange was the in-status-bar ScaffoldPicker's
  // onChange callback. Kept intentionally unused since the picker
  // surface moved into the settings panel; if a future entry-point
  // needs the same scaffold-swap-with-cleared-history flow, this is
  // the canonical implementation. Prefix with `_` so TypeScript
  // doesn't flag it as unused.
  const _handleScaffoldsChange = (next: string[]) => {
    if (
      next.length === scaffolds.length &&
      next.every((id) => scaffolds.includes(id))
    ) {
      return;
    }
    setItems([]);
    setSnapshot(null);
    streamingRef.current = "";
    setStreaming("");
    setScaffolds(next);
  };
  void _handleScaffoldsChange;

  const handleScaffoldInvoke = useCallback(
    async (
      scaffold_type: string,
      operation: string,
      params: Record<string, unknown>,
    ) => {
      if (!ready) return;
      try {
        const res = await invokeScaffold(scaffold_type, operation, params);
        setSnapshot(res.snapshot);
        if (scaffold_type === "file_manager") {
          if (operation === "read" && typeof params.path === "string") {
            // file_manager.read came from a deliberate user/agent action.
            // Add a tab and activate it.
            const path = params.path;
            setTabbedPaths((prev) => {
              if (prev.has(path)) return prev;
              const next = new Set(prev);
              next.add(path);
              return next;
            });
            setActiveTabPath(path);
          } else if (operation === "close" && typeof params.path === "string") {
            // Side-panel × — file leaves agent context. Drop the tab too;
            // the openFiles-sync effect would do this anyway via diff, but
            // doing it eagerly avoids a frame of stale UI.
            const path = params.path;
            setTabbedPaths((prev) => {
              if (!prev.has(path)) return prev;
              const next = new Set(prev);
              next.delete(path);
              return next;
            });
            setActiveTabPath((cur) => (cur === path ? null : cur));
          }
        }
      } catch (e) {
        console.error("invoke_scaffold failed", e);
      }
    },
    [ready],
  );

  // Tab close (× on an editor tab). UI-only — file stays in agent context.
  // To remove the file from the agent's context, use the side panel's ×.
  const handleCloseTab = useCallback((path: string) => {
    setTabbedPaths((prev) => {
      if (!prev.has(path)) return prev;
      const next = new Set(prev);
      next.delete(path);
      return next;
    });
    setActiveTabPath((cur) => (cur === path ? null : cur));
  }, []);

  // Side-panel "Open files" row click — open the agent-loaded file as an
  // editor tab. No agent invoke; the file is already in context. Lets the
  // user view files the LLM has read without re-issuing file_manager.read.
  const handleOpenInEditor = useCallback((path: string) => {
    // Legacy: keep the EditorTabs strip in sync (still rendered above
    // the chat for now). The right-panel tab is the primary surface,
    // populated by the effect below that watches openFiles/snapshot.
    setTabbedPaths((prev) => {
      if (prev.has(path)) {
        setActiveTabPath(path);
        return prev;
      }
      const next = new Set(prev);
      next.add(path);
      return next;
    });
    setActiveTabPath(path);
    // Codex-shape: each opened file becomes a sibling tab in the right
    // panel. Tab id is `file:<path>`, title is the basename. Body is
    // populated by the snapshot effect that watches sidePanelTabs.
    const tabId = `file:${path}`;
    setSidePanelTabs((prev) => {
      if (prev.some((t) => t.id === tabId)) {
        setSidePanelActiveId(tabId);
        return prev;
      }
      const basename = path.split("/").filter(Boolean).pop() ?? path;
      const tab: SidePanelTab = {
        id: tabId,
        title: basename,
        icon: Icons.Files,
        body: (
          <div className="right-panel-empty">
            <p className="cap">Loading…</p>
            <p>{path}</p>
          </div>
        ),
      };
      setSidePanelActiveId(tabId);
      return [...prev, tab];
    });
  }, []);

  const send = async (content: string, priority: QueuePriority = "later") => {
    // Type-while-busy: if a turn is already in flight, queue the
    // message instead of dropping it. The drain effect below picks
    // items in priority order (now > next > later). Without provider,
    // can't queue meaningfully — silent reject (was the original
    // behavior anyway).
    if (!provider) return;
    if (busy) {
      // "now" → inject into the backend's between-hops yield queue.
      // Loop completes the current tool batch, then the agent sees this
      // message in its next prompt — the model decides whether to pivot.
      // Like Claude Code: typing while the agent works doesn't stop it,
      // it gets steered. Echo the message into the local chat stream
      // optimistically so the user sees what they sent immediately;
      // the backend snapshot will reconcile on next turn_complete.
      if (priority === "now") {
        setItems((prev) => [
          ...prev,
          {
            kind: "message",
            id: crypto.randomUUID(),
            role: "user",
            content,
            timestamp: Date.now(),
          },
        ]);
        void injectMessage(content, "now").catch((e) => {
          console.error("inject_message failed", e);
        });
        return;
      }
      // "next" / "later" → frontend queue. Drains via the busy=false
      // useEffect below; each picked item starts as a fresh send_message
      // turn AFTER the current one completes naturally.
      const item: QueuedMessage = {
        id: crypto.randomUUID(),
        content,
        priority,
      };
      setPendingMessages((prev) => [...prev, item]);
      return;
    }
    setBusy(true);
    streamingRef.current = "";
    setStreaming("");
    // Lazy boot: agent is deferred at app start so the user can browse
    // profiles first. First chat triggers the actual init_agent call.
    if (!ready) {
      try {
        const init = await initAgent(provider, scaffolds);
        setSnapshot(init.snapshot);
        setReady(true);
        agentBootedRef.current = true;
        localStorage.setItem(STORAGE_KEY, provider);
        localStorage.setItem(SCAFFOLDS_KEY, JSON.stringify(scaffolds));
      } catch (e) {
        console.error("init_agent failed", e);
        setBootError(String(e));
        setBusy(false);
        return;
      }
    }
    // Optimistic local echo so the user sees their message instantly.
    // Tagged with `optimistic-` prefix so the snapshot reconcile below
    // can recognize and replace it once the canonical PACT-id version
    // arrives — otherwise the same message lands twice (uuid copy +
    // PACT copy) because the reconcile dedups by id only.
    setItems((prev) => [
      ...prev,
      {
        kind: "message",
        id: `optimistic-${crypto.randomUUID()}`,
        role: "user",
        content,
        timestamp: Date.now(),
      },
    ]);
    // Fire-and-forget: backend spawns the actual work as an asyncio.Task
    // and returns the task_id immediately. The reply lands later on the
    // `turn_complete` event channel — listened for in the bootstrap
    // useEffect below. This keeps the IPC dispatcher unblocked so other
    // commands (sessions, scaffolds, etc.) work while the LLM is busy.
    try {
      const start = await sendMessage(content, apiMode);
      activeTaskRef.current = start.task_id;
    } catch (e) {
      console.error("send_message failed", e);
      streamingRef.current = "";
      setStreaming("");
      setBusy(false);
    }
  };

  const stop = useCallback(async () => {
    try {
      await stopSend();
    } catch (e) {
      console.error("stop_send failed", e);
    }
  }, []);

  // Type-while-busy queue drain. Watches `busy` flipping false; pulls
  // the highest-priority queued item (stable-sorted: now > next >
  // later, FIFO within priority) and submits it as the next turn.
  // The recursive structure (send → busy=true → completes →
  // busy=false → effect re-fires → next message) handles arbitrary
  // queue depth without explicit looping.
  //
  // Safety: only drain when `provider && !busy` AND the queue has
  // items. The `send` function itself re-checks `busy` before
  // proceeding, so a race where `busy` toggles mid-effect is benign
  // (the message goes back to the queue).
  useEffect(() => {
    if (busy || !provider || pendingMessages.length === 0) return;
    // Find the highest-priority oldest item. We don't sort the array
    // in state (would cause unnecessary re-renders + lose insertion
    // order semantics for chip display). Just scan once.
    let pickIndex = 0;
    for (let i = 1; i < pendingMessages.length; i++) {
      if (PRIORITY_RANK[pendingMessages[i].priority] < PRIORITY_RANK[pendingMessages[pickIndex].priority]) {
        pickIndex = i;
      }
      // tie on priority: keep older (lower index) — already the case
    }
    const picked = pendingMessages[pickIndex];
    setPendingMessages((prev) => prev.filter((_, i) => i !== pickIndex));
    // Drain at "later" priority — the priority decision was made when
    // it was queued; re-submitting it shouldn't re-promote.
    void send(picked.content, "later");
    // Disable exhaustive-deps warning: `send` is a fresh closure each
    // render but stable enough for our needs (just calls the IPC). If
    // we put it in the deps array it would re-fire on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, provider, pendingMessages]);

  // Remove a queued message before it's submitted. UI binds this to
  // an "x" on each queued chip so the user can prune messages they
  // queued in haste.
  const removeQueuedMessage = useCallback((index: number) => {
    setPendingMessages((prev) => prev.filter((_, i) => i !== index));
  }, []);

  // Clear all queued messages — useful escape hatch when the user
  // wants to start over without sending anything queued.
  const clearQueuedMessages = useCallback(() => {
    setPendingMessages([]);
  }, []);

  // Flush the entire queue mid-loop. Pulls every pending item, echoes
  // into the chat stream, and routes through backend inject_message in
  // order — the YIELD hook between hops drains them all into a single
  // prompt so the agent sees the full batch on its next response. The
  // loop never stops; the model decides whether to pivot.
  const flushQueuedNow = useCallback(() => {
    setPendingMessages((prev) => {
      if (prev.length === 0) return prev;
      const ordered = [...prev]; // current chip order = queued order
      setItems((it) => [
        ...it,
        ...ordered.map((p) => ({
          kind: "message" as const,
          id: crypto.randomUUID(),
          role: "user" as const,
          content: p.content,
          timestamp: Date.now(),
        })),
      ]);
      // Inject in chip order. Backend drains all "now" injections at
      // the next YIELD; the model sees them as N consecutive user
      // messages in the prompt.
      for (const p of ordered) {
        void injectMessage(p.content, "now").catch((e) => {
          console.error("inject_message (flush) failed", e);
        });
      }
      return [];
    });
  }, []);

  // Called after SessionsPanel kicks off load_session or new_session.
  // The running agent on the Python side has been swapped; we need to
  // (1) repopulate the chat from the restored ProviderThread (the agent
  // owns the canonical message thread; React `items` is just a view
  // over it), and (2) pull a fresh snapshot so scaffold panels reflect
  // the restored state.
  // Called after SessionsPanel "+ New" — backend has already torn down
  // _agent and cleared _current_session_id. We mirror that on the
  // frontend (clear chat, drop ready) so the next chat triggers lazy
  // init from the active profile.
  const handleSessionReset = useCallback(() => {
    streamingRef.current = "";
    setStreaming("");
    setItems([]);
    setSnapshot(null);
    setReady(false);
    agentBootedRef.current = false;
    setSessionsRefreshKey((k) => k + 1);
  }, []);

  // "New chat" entry point — same flow as SessionsPanel's "+ New":
  // tear down current backend agent + clear frontend state. Lazy-init
  // kicks in on the next user message under whichever profile is
  // active at that moment.
  const handleNewChat = useCallback(async () => {
    if (!provider) return;
    try {
      const { newSession } = await import("./lib/ipc");
      await newSession(provider, scaffolds);
      handleSessionReset();
    } catch (e) {
      console.error("newSession failed", e);
    }
  }, [provider, scaffolds, handleSessionReset]);

  const handleSessionSwitched = useCallback(async () => {
    streamingRef.current = "";
    setStreaming("");
    try {
      // Pull the active profile alongside snapshot/messages. If the
      // backend just rebuilt the agent (load_session, or apply_profile
      // when an agent was already mounted), App's `provider` /
      // `scaffolds` state needs to follow without re-triggering
      // init_agent — that's the skip-once ref's job. But apply_profile
      // skips the rebuild when no agent is mounted (settings tweaking
      // before the first chat); in that case we MUST NOT flip ready or
      // mark agentBootedRef, because send() relies on `!ready` to lazy-
      // init the agent. We detect "agent built" via the snapshot's
      // `provider` field, which the LensAgent.snapshot only sets when
      // an agent is live.
      const [snap, msgs, active] = await Promise.all([
        getContext(),
        getMessages(),
        getActiveProfile(),
      ]);
      const agentBuilt = !!(snap as { provider?: string }).provider;
      setSnapshot(snap);
      setItems(
        msgs.map((m) => ({
          kind: "message",
          id: m.id,
          role: m.role,
          content: m.content,
          timestamp: m.timestamp,
        })),
      );
      setActiveProfile({
        id: active.profile_id,
        name: active.bundle.name || active.profile_id,
        provider: active.bundle.provider,
        scaffolds: active.bundle.scaffolds,
        builtin: active.bundle.builtin,
      });
      const nextScaffolds = active.bundle.scaffolds;
      const willChange =
        active.bundle.provider !== provider ||
        JSON.stringify(nextScaffolds) !== JSON.stringify(scaffolds);
      if (willChange) {
        // Only skip-init if the backend has an agent — otherwise we'd
        // mark ready=true while _agent is None, and the next chat would
        // bypass lazy-init and hit "agent not initialized".
        if (agentBuilt) skipNextInitRef.current = true;
        if (active.bundle.provider) setProvider(active.bundle.provider);
        setScaffolds(nextScaffolds);
      }
      // If no agent on the backend, ensure the frontend reflects that
      // — otherwise stale ready=true from a previous session blocks
      // lazy-init when the user types under the new profile.
      if (!agentBuilt) {
        agentBootedRef.current = false;
        setReady(false);
      }
      setSessionsRefreshKey((k) => k + 1);
    } catch (e) {
      console.error("post-switch refresh failed", e);
    } finally {
      setSessionLoading(false);
      setSessionLoadingLabel(null);
    }
  }, [provider, scaffolds]);

  // Called by SessionsPanel BEFORE awaiting loadSession so we can
  // flip ChatPane into the loading state immediately on click,
  // without waiting for the whole restore to finish.
  const handleSessionLoadStart = useCallback((label?: string) => {
    setSessionLoading(true);
    setSessionLoadingLabel(label ?? null);
    // Clear the streaming buffer + previous items so the loading
    // state isn't competing with stale chat content underneath.
    streamingRef.current = "";
    setStreaming("");
    setItems([]);
  }, []);

  // ----- region partitioning -----
  // Each region renders as a list of *groups*, each group with its own
  // tab strip + body. Hidden panels and unmounted scaffolds are skipped;
  // groups with zero visible panels are skipped (they auto-collapse).
  const groupsByRegion = useMemo(() => {
    const out: Record<RegionId, RegionGroupEntry[]> = { left: [], right: [], bottom: [] };
    const placement = layout.placement;
    // Bucket entries by (region, group). Sort buckets by group, then
    // sort entries within each bucket by index.
    const bucket = new Map<string, RegionPanelEntry[]>();
    const keyOf = (r: RegionId, g: number) => `${r}:${g}`;
    const push = (r: RegionId, g: number, entry: RegionPanelEntry) => {
      const k = keyOf(r, g);
      if (!bucket.has(k)) bucket.set(k, []);
      bucket.get(k)!.push(entry);
    };

    for (const s of snapshot?.scaffolds ?? []) {
      const place = placement[s.type] ?? DEFAULT_PLACEMENT[s.type] ?? { region: "right" as RegionId, group: 0, index: 999 };
      // Hidden flag applies to scaffolds too — the activity-bar icon is
      // the user's toggle for showing/hiding a panel without unmounting
      // the scaffold itself. Skipping here is what makes the toggle work.
      if (place.hidden) continue;
      push(place.region, place.group, {
        kind: "scaffold",
        panelId: s.type,
        data: s,
        group: place.group,
        index: place.index,
      });
    }
    for (const b of BUILTIN_PANELS) {
      const place = placement[b.id] ?? DEFAULT_PLACEMENT[b.id];
      if (!place || place.hidden) continue;
      push(place.region, place.group, {
        kind: "builtin",
        panelId: b.id,
        group: place.group,
        index: place.index,
      });
    }

    for (const r of ["left", "right", "bottom"] as RegionId[]) {
      // Collect distinct group ids in this region from placement, sorted.
      const groupIds = new Set<number>();
      for (const k of bucket.keys()) {
        if (k.startsWith(`${r}:`)) {
          groupIds.add(Number(k.slice(r.length + 1)));
        }
      }
      const sortedGroups = [...groupIds].sort((a, b) => a - b);
      for (const g of sortedGroups) {
        const panels = (bucket.get(keyOf(r, g)) ?? []).sort((a, b) => a.index - b.index);
        if (panels.length === 0) continue;
        out[r].push({ group: g, panels });
      }
    }
    return out;
  }, [snapshot, layout.placement]);

  // Flat panels-per-region (visible panels only), useful for region
  // visibility checks and the activity-bar dockable list.
  const panelsByRegion = useMemo(() => {
    const out: Record<RegionId, RegionPanelEntry[]> = { left: [], right: [], bottom: [] };
    for (const r of ["left", "right", "bottom"] as RegionId[]) {
      for (const g of groupsByRegion[r]) {
        out[r].push(...g.panels);
      }
    }
    return out;
  }, [groupsByRegion]);

  // ----- open files (for editor tabs beside chat) -----
  // Derived from the file_manager scaffold's `state.files`. Each tab is
  // one open file; closing happens via file_manager.close.
  const openFiles = useMemo(() => {
    const fm = (snapshot?.scaffolds ?? []).find((s) => s.type === "file_manager");
    if (!fm) return [] as Array<{ path: string; content?: string; lines?: number; tokens?: number; modified?: boolean }>;
    const files = (fm.state as FileManagerState).files || {};
    const out: Array<{ path: string; content?: string; lines?: number; tokens?: number; modified?: boolean }> = [];
    for (const [key, block] of Object.entries(files)) {
      const path = block?.path || key;
      if (!path) continue;
      out.push({
        path,
        content: block?.content,
        lines: block?.lines,
        tokens: block?.tokens,
        modified: block?.modified,
      });
    }
    return out;
  }, [snapshot]);

  // Notes data, indexed by id — second source for editor tabs. A note
  // tab key is `note:<id>` so we can mix freely with file path keys in
  // the same `tabbedPaths` Set.
  const notesById = useMemo(() => {
    const ns = (snapshot?.scaffolds ?? []).find((s) => s.type === "internal_notes");
    if (!ns) return new Map<string, NoteBlock>();
    const notes = (ns.state as InternalNotesState).notes || [];
    const m = new Map<string, NoteBlock>();
    for (const n of notes) {
      if (n.id) m.set(n.id, n);
    }
    return m;
  }, [snapshot]);

  // Tabs are user-controlled; never auto-add. The only sync this effect
  // does is drop tabs whose underlying source is no longer present
  // (file closed via side-panel × or agent close, note removed via
  // internal_notes.update wiping all notes, etc.). Mixed file + note
  // keys live in the same set; we split on the `note:` prefix here.
  useEffect(() => {
    const openFilePaths = new Set(openFiles.map((f) => f.path));
    setTabbedPaths((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const k of prev) {
        if (k.startsWith("note:")) {
          const id = k.slice("note:".length);
          if (notesById.has(id)) next.add(k);
          else changed = true;
        } else if (openFilePaths.has(k)) {
          next.add(k);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [openFiles, notesById]);

  // Unified tab item list — files first (preserves existing UX), then
  // notes — for the editor strip. Each entry carries its kind so the
  // EditorTabs component picks the right icon and label.
  const tabbedItems = useMemo(() => {
    const items: Array<{
      kind: "file" | "note";
      key: string;
      label: string;
      modified?: boolean;
    }> = [];
    for (const f of openFiles) {
      if (tabbedPaths.has(f.path)) {
        items.push({ kind: "file", key: f.path, label: f.path, modified: f.modified });
      }
    }
    for (const k of tabbedPaths) {
      if (!k.startsWith("note:")) continue;
      const id = k.slice("note:".length);
      const note = notesById.get(id);
      if (!note) continue;
      const content = note.content ?? "";
      const title =
        content.split("\n").find((l: string) => l.trim())?.trim().slice(0, 60) ||
        `Note ${id.slice(0, 6)}`;
      items.push({ kind: "note", key: k, label: title });
    }
    return items;
  }, [openFiles, tabbedPaths, notesById]);

  // Keep activeTabPath valid against the *visible tabs*.
  useEffect(() => {
    setActiveTabPath((cur) => {
      if (tabbedItems.length === 0) return null;
      if (cur && tabbedItems.some((it) => it.key === cur)) return cur;
      return tabbedItems[0].key;
    });
  }, [tabbedItems]);

  const activeFile =
    activeTabPath && !activeTabPath.startsWith("note:")
      ? openFiles.find((f) => f.path === activeTabPath) ?? null
      : null;
  const activeNote =
    activeTabPath && activeTabPath.startsWith("note:")
      ? notesById.get(activeTabPath.slice("note:".length)) ?? null
      : null;

  const expandedScaffold =
    expandedId == null
      ? null
      : (snapshot?.scaffolds ?? []).find((s) => s.id === expandedId) ?? null;

  // ----- resize handlers (each captures starting size on mousedown) -----
  const startLeft = () => {
    dragStartRef.current = {
      leftWidth: layout.leftWidth,
      rightWidth: layout.rightWidth,
      bottomHeight: layout.bottomHeight,
    };
  };
  const onLeftResize = (delta: number) => {
    if (!dragStartRef.current) {
      startLeft();
    }
    const next = clamp((dragStartRef.current?.leftWidth ?? layout.leftWidth) + delta, MIN_PANEL, MAX_PANEL);
    setLayout((l) => ({ ...l, leftWidth: next }));
  };
  const onRightResize = (delta: number) => {
    if (!dragStartRef.current) {
      startLeft();
    }
    // Dragging gutter LEFT (negative delta) grows right. Dragging RIGHT shrinks it.
    const next = clamp((dragStartRef.current?.rightWidth ?? layout.rightWidth) - delta, MIN_PANEL, MAX_PANEL);
    setLayout((l) => ({ ...l, rightWidth: next }));
  };
  const onBottomResize = (delta: number) => {
    if (!dragStartRef.current) {
      startLeft();
    }
    // Dragging gutter UP (negative delta) grows bottom. Dragging DOWN shrinks it.
    const next = clamp((dragStartRef.current?.bottomHeight ?? layout.bottomHeight) - delta, MIN_HEIGHT, MAX_HEIGHT);
    setLayout((l) => ({ ...l, bottomHeight: next }));
  };
  const endDrag = () => {
    dragStartRef.current = null;
  };

  const togglePane = (key: keyof LayoutState) => () =>
    setLayout((l) => ({ ...l, [key]: !l[key] }));

  // Region visibility is auto-derived: a region renders iff it has at
  // least one visible panel. No explicit open/close flags. During an
  // active drag, empty regions still render as thin drop-target strips
  // so users can drag a tab into a previously-collapsed region.
  const regionVisible: Record<RegionId, boolean> = {
    left: panelsByRegion.left.length > 0,
    right: panelsByRegion.right.length > 0,
    bottom: panelsByRegion.bottom.length > 0,
  };
  // Build the renderable group list for a region. Each group becomes its
  // own tab strip + active body (Region renders them stacked).
  const groupsForRegion = (region: RegionId): RegionRenderGroup[] =>
    groupsByRegion[region].map((g): RegionRenderGroup => ({
      group: g.group,
      panels: g.panels.map((p): RegionPanel => {
        if (p.kind === "scaffold") {
          return {
            id: p.panelId,
            label: panelLabel(p.panelId),
            body: (
              <ScaffoldPanel
                data={p.data}
                onExpand={() => setExpandedId(p.data.id)}
                onInvoke={handleScaffoldInvoke}
                onOpenInEditor={handleOpenInEditor}
              />
            ),
          };
        }
        // sessions / profiles no longer render as Region tabs — they
        // live in the LeftPanel sidebar directly. See LeftPanel.tsx.
        if (p.panelId === "logs") {
          return {
            id: "logs",
            label: panelLabel("logs"),
            body: <LogsPanel />,
          };
        }
        return { id: p.panelId, label: panelLabel(p.panelId), body: null };
      }),
    }));

  // Keep activeTab valid against the current panel set, per (region, group).
  // If a group's active panel is unmounted/hidden, fall back to the first
  // remaining panel in that group. Stale keys for groups that no longer
  // exist are kept in storage (cheap, and useful if the user re-creates
  // the same group later).
  useEffect(() => {
    setLayout((l) => {
      let changed = false;
      const next = { ...l.activeTab };
      for (const r of ["left", "right", "bottom"] as RegionId[]) {
        for (const g of groupsByRegion[r]) {
          const k = activeTabKey(r, g.group);
          const ids = g.panels.map((p) => p.panelId);
          const cur = next[k] ?? null;
          if (!cur || !ids.includes(cur)) {
            next[k] = ids[0];
            changed = true;
          }
        }
      }
      return changed ? { ...l, activeTab: next } : l;
    });
  }, [groupsByRegion]);

  // ----- region tab activation + drag-and-drop -----
  // Set which panel is active within a (region, group). Persisted.
  const setActiveTab = useCallback(
    (region: RegionId, group: number, panelId: string) => {
      setLayout((l) => {
        const k = activeTabKey(region, group);
        if (l.activeTab[k] === panelId) return l;
        return { ...l, activeTab: { ...l.activeTab, [k]: panelId } };
      });
    },
    [],
  );

  // Move a panel to (region, group, beforeIndex). Used by tab-strip
  // drops (insert into an existing group). Updates placement with index
  // renumbering, unhides the panel, activates it in the target group.
  const movePanel = useCallback(
    (panelId: string, toRegion: RegionId, toGroup: number, beforeIndex: number) => {
      setLayout((l) => {
        const cur = l.placement[panelId] ?? DEFAULT_PLACEMENT[panelId];
        if (!cur) return l;
        const fromRegion = cur.region;
        const fromGroup = cur.group;
        const fromIndex = cur.index;
        // No-op: dropping a panel in the exact slot it already occupies.
        if (
          fromRegion === toRegion &&
          fromGroup === toGroup &&
          (beforeIndex === fromIndex || beforeIndex === fromIndex + 1)
        ) {
          return l;
        }
        let nextPlacement = { ...l.placement };
        for (const [id, p] of Object.entries(nextPlacement)) {
          if (id === panelId) continue;
          if (p.region === toRegion && p.group === toGroup && p.index >= beforeIndex) {
            nextPlacement[id] = { ...p, index: p.index + 1 };
          }
        }
        nextPlacement[panelId] = {
          region: toRegion,
          group: toGroup,
          index: beforeIndex,
          hidden: false,
        };
        nextPlacement = compactRegion(nextPlacement, fromRegion);
        if (fromRegion !== toRegion) {
          nextPlacement = compactRegion(nextPlacement, toRegion);
        }
        return {
          ...l,
          placement: nextPlacement,
          activeTab: { ...l.activeTab, [activeTabKey(toRegion, toGroup)]: panelId },
        };
      });
    },
    [],
  );

  // Split: drop next to an existing group to create a new group beside it.
  // `beside` is the group id of the existing group; `where` is "before"
  // (new group above/left of it) or "after" (below/right).
  const splitPanel = useCallback(
    (panelId: string, toRegion: RegionId, beside: number, where: "before" | "after") => {
      setLayout((l) => {
        const cur = l.placement[panelId] ?? DEFAULT_PLACEMENT[panelId];
        if (!cur) return l;
        // Edge case: if the moving panel is the only panel in its source
        // group AND that group is the `beside` target, the move is a no-op
        // (the source group is itself, can't split off from oneself).
        const sourceGroupSize = Object.values(l.placement).filter(
          (p) => p.region === cur.region && p.group === cur.group && !p.hidden,
        ).length;
        if (
          cur.region === toRegion &&
          cur.group === beside &&
          sourceGroupSize === 1
        ) {
          return l;
        }
        const insertAtGroup = where === "before" ? beside : beside + 1;
        let nextPlacement = { ...l.placement };
        // Shift: every entry in toRegion with group >= insertAtGroup
        // moves up by 1 to make room for the new group.
        for (const [id, p] of Object.entries(nextPlacement)) {
          if (p.region === toRegion && p.group >= insertAtGroup) {
            nextPlacement[id] = { ...p, group: p.group + 1 };
          }
        }
        // Place the moving panel as the sole occupant of the new group.
        nextPlacement[panelId] = {
          region: toRegion,
          group: insertAtGroup,
          index: 0,
          hidden: false,
        };
        // Compact source + (if different) target region.
        nextPlacement = compactRegion(nextPlacement, cur.region);
        if (cur.region !== toRegion) {
          nextPlacement = compactRegion(nextPlacement, toRegion);
        }
        // Active tab for the new group is the moving panel. Recompute the
        // group id post-compaction (compactRegion may have renumbered).
        const finalGroup = nextPlacement[panelId].group;
        return {
          ...l,
          placement: nextPlacement,
          activeTab: { ...l.activeTab, [activeTabKey(toRegion, finalGroup)]: panelId },
        };
      });
    },
    [],
  );

  const handleDragStartTab = useCallback((panelId: string) => {
    setDraggingPanelId(panelId);
  }, []);
  const handleDragEnd = useCallback(() => {
    setDraggingPanelId(null);
  }, []);
  const handleDropOnTabStrip = useCallback(
    (panelId: string, region: RegionId, group: number, beforeIndex: number) => {
      movePanel(panelId, region, group, beforeIndex);
      setDraggingPanelId(null);
    },
    [movePanel],
  );
  const handleDropSplit = useCallback(
    (panelId: string, region: RegionId, beside: number, where: "before" | "after") => {
      splitPanel(panelId, region, beside, where);
      setDraggingPanelId(null);
    },
    [splitPanel],
  );
  // Drop on an empty region's drop strip (only visible during drag).
  // Plants the panel in a fresh group at index 0.
  const handleDropToEmptyRegion = useCallback(
    (panelId: string, region: RegionId) => {
      movePanel(panelId, region, 0, 0);
      setDraggingPanelId(null);
    },
    [movePanel],
  );

  // Toggle ANY dockable panel's visibility (scaffold or built-in). When
  // unhiding, also activate the panel in its (region, group) so the user
  // sees it immediately. Regions / groups auto-collapse when their last
  // visible panel is hidden.
  //
  // Sessions live in the LeftPanel sidebar — toggling expands the
  // sidebar AND the Chats section so the user sees the list. Profiles
  // open in a modal (see ProfilesModal); the View menu route falls
  // through to that modal too.
  const togglePanelVisibility = useCallback((panelId: string) => {
    if (panelId === "sessions") {
      setLayout((l) => ({
        ...l,
        sidebarCollapsed: false,
        sectionExpanded: { ...l.sectionExpanded, chats: true },
      }));
      return;
    }
    if (panelId === "profiles") {
      setProfilesModalOpen(true);
      return;
    }
    setLayout((l) => {
      const cur = l.placement[panelId] ?? DEFAULT_PLACEMENT[panelId];
      if (!cur) return l;
      const willBeHidden = !cur.hidden;
      const next: LayoutState = {
        ...l,
        placement: {
          ...l.placement,
          [panelId]: { ...cur, hidden: willBeHidden },
        },
      };
      if (!willBeHidden) {
        next.activeTab = {
          ...l.activeTab,
          [activeTabKey(cur.region, cur.group)]: panelId,
        };
      }
      return next;
    });
  }, []);

  // Ctrl/⌘+B toggles the sidebar — Codex parity.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === "b" || e.key === "B")) {
        e.preventDefault();
        setLayout((l) => ({ ...l, sidebarCollapsed: !l.sidebarCollapsed }));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Close (×) on a region tab — UI shorthand for "hide this panel". The
  // panel's placement is preserved; clicking its activity-bar icon brings
  // it back to the same group/index.
  const handleCloseRegionTab = useCallback(
    (panelId: string) => {
      setLayout((l) => {
        const cur = l.placement[panelId] ?? DEFAULT_PLACEMENT[panelId];
        if (!cur || cur.hidden) return l;
        return {
          ...l,
          placement: {
            ...l.placement,
            [panelId]: { ...cur, hidden: true },
          },
        };
      });
    },
    [],
  );

  // ----- footer overlays -----
  // The activity-bar icon strip retired with the Codex-shape pivot.
  // Inspector + Logs + Settings now reach the user via the LeftPanel
  // foot and the title-bar View menu. The TitleBar breadcrumb chips
  // surface profile/session/cwd. The composer footer holds status,
  // model id, subscription usage, API mode, and the cumulative usage
  // meter — see ComposerFooter for the rendering.
  const cwd = deriveCwd(snapshot);

  const titleBarMenus: TitleBarMenu[] = [
    {
      label: "File",
      items: [
        {
          kind: "item",
          label: "New session",
          accelerator: "Ctrl+N",
          onClick: () => {
            // Same path SessionsPanel "+ New" uses — clear chat + drop
            // ready, lazy-init on next message.
            handleSessionReset();
          },
        },
        {
          kind: "item",
          label: "Sessions",
          onClick: () => togglePanelVisibility("sessions"),
        },
        { kind: "divider" },
        {
          kind: "item",
          label: "Export conversation",
          onClick: () => {
            // Hand-off: focus the chat-pane export icon. Keeps the
            // single source of truth (ChatPane.handleExport).
            const btn = document.querySelector<HTMLButtonElement>(
              ".chat-pane .chat-export-btn",
            );
            btn?.click();
          },
          disabled: items.length === 0,
        },
        { kind: "divider" },
        {
          kind: "item",
          label: "Settings",
          accelerator: "Ctrl+,",
          onClick: () => setLayout((l) => ({ ...l, settingsOpen: true })),
        },
        { kind: "divider" },
        {
          kind: "item",
          label: "Quit",
          accelerator: "Ctrl+Q",
          onClick: () => {
            void import("@tauri-apps/api/window").then((m) =>
              m.getCurrentWindow().close(),
            );
          },
        },
      ],
    },
    {
      label: "View",
      items: [
        {
          kind: "item",
          label: `${layout.sidebarCollapsed ? "○" : "●"}  Sidebar`,
          accelerator: "Ctrl+B",
          onClick: () =>
            setLayout((l) => ({ ...l, sidebarCollapsed: !l.sidebarCollapsed })),
        },
        { kind: "divider" },
        ...["shell", "internal_notes", "file_manager", "task_list", "logs"].map(
          (id): TitleBarMenuItem => {
            const place = layout.placement[id] ?? DEFAULT_PLACEMENT[id];
            const visible = !!place && !place.hidden;
            return {
              kind: "item",
              label: `${visible ? "●" : "○"}  ${panelLabel(id)}`,
              onClick: () => togglePanelVisibility(id),
            };
          },
        ),
      ],
    },
    {
      label: "Help",
      items: [
        {
          kind: "item",
          label: "Reveal data folder",
          onClick: () => {
            // Best-effort: copy the path to clipboard. We don't have the
            // OS folder-open plugin wired, so this is the lightest path
            // until we add it.
            void navigator.clipboard
              .writeText(`~/.local/share/egregore-lens`)
              .catch(() => {});
          },
        },
        { kind: "divider" },
        {
          kind: "item",
          label: "About Lens",
          onClick: () => {
            // Lightweight about — no modal infra yet, so fall back to
            // the system dialog. Replace with a real About panel later.
            alert("Egregore Lens · 0.1.0");
          },
        },
      ],
    },
  ];

  // Codex-shape grid sizing. The new shell collapses tracks to 0 when
  // their content is hidden — no separate visibility flags. Sidebar
  // width swaps between expanded (leftWidth) and a thin icon rail.
  const sidebarWidthPx = layout.sidebarCollapsed
    ? "var(--app-shell-sidebar-collapsed)"
    : `${layout.leftWidth}px`;
  const shellGridStyle = {
    "--app-shell-sidebar-w": sidebarWidthPx,
    "--app-shell-right-w": rightPanelOpen ? `${layout.rightWidth}px` : "0px",
    "--app-shell-bottom-h": regionVisible.bottom ? `${layout.bottomHeight}px` : "0px",
  } as React.CSSProperties;

  // Drag-resize integration: while the user is actively dragging the
  // right resizer, .panel-dragging on the shell suppresses transitions
  // (Codex parity). On release, the class is removed and transitions
  // come back. Wrap onRightResize so the class is added the moment
  // any delta arrives.
  const onRightResizeAnimated = useCallback(
    (delta: number) => {
      const shell = document.querySelector(".app-shell");
      if (shell && !shell.classList.contains("panel-dragging")) {
        shell.classList.add("panel-dragging");
      }
      onRightResize(delta);
    },
    [onRightResize],
  );
  const endRightDrag = useCallback(() => {
    document.querySelector(".app-shell")?.classList.remove("panel-dragging");
    endDrag();
  }, [endDrag]);

  // Section toggle — flips the boolean and treats undefined as true so
  // a never-touched section starts open. Default expanded matches the
  // previous LeftPanel-local impl.
  const toggleSection = useCallback((id: string) => {
    setLayout((l) => ({
      ...l,
      sectionExpanded: { ...l.sectionExpanded, [id]: !(l.sectionExpanded[id] ?? true) },
    }));
  }, []);

  // v1 single-project label = basename of the cwd. Project switching
  // infra lands later; for now this is the static row in the sidebar's
  // Projects section.
  const currentProjectLabel = (() => {
    if (!cwd) return null;
    const parts = cwd.split("/").filter(Boolean);
    return parts[parts.length - 1] ?? cwd;
  })();

  // Inside-composer chrome row content: clickable model id, API mode
  // chip, subscription usage pill. ChatPane renders this between the
  // textarea and the Send button — Codex parity. Status info (cwd,
  // tokens, etc.) stays below the surface in ComposerFooter.
  const modelId = activeProfile?.provider || provider || "";
  const formatModelLabel = (id: string): string => {
    if (!id) return "";
    const idx = id.indexOf(":");
    if (idx === -1) return id;
    return `${id.slice(0, idx)} · ${id.slice(idx + 1)}`;
  };
  // Just the model name (after the colon), so the chip pairs cleanly
  // with the provider logo. Falls back to the whole id when there's no
  // colon (e.g. legacy single-segment ids).
  const modelLabelOnly = (id: string): string => {
    if (!id) return "";
    const idx = id.indexOf(":");
    return idx === -1 ? id : id.slice(idx + 1);
  };
  const composerInsideLeft = (
    <>
      {modelId && (
        <button
          type="button"
          className="composer-chip composer-chip-model"
          title={`Running ${formatModelLabel(modelId)} — click to open Settings.`}
          onClick={() => setLayout((l) => ({ ...l, settingsOpen: true }))}
        >
          <ProviderLogo providerKey={modelId} size={14} className="composer-chip-model-logo" />
          <span className="composer-chip-model-name">{modelLabelOnly(modelId)}</span>
        </button>
      )}
    </>
  );
  // Usage ring + stream mode sit adjacent to the send button — Codex
  // parity. They describe the dispatch, not the agent identity.
  // Order: usage first (further from send), api mode next, then send.
  const composerInsideRight = (
    <>
      <SubscriptionUsage providerKey={modelId} refreshKey={snapshot?.episode} />
      <ApiModeSelect value={apiMode} onChange={setApiMode} disabled={busy} />
    </>
  );

  // Footer actions: Inspector + Logs are reachable from the sidebar
  // foot so the user always has a one-click path even when no Region
  // panels are mounted.
  const sidebarFooterActions: React.ComponentProps<typeof LeftPanel>["footerActions"] = [
    {
      id: "inspector",
      label: "Inspector",
      icon: Icons.Inspector,
      active: layout.inspectorOpen,
      onToggle: togglePane("inspectorOpen"),
    },
  ];

  // Quick toggles for the dockable scaffolds + Logs. Replaces the old
  // ActivityBar's icon strip — same behavior (one click toggles the
  // panel's hidden flag) just rehoused inside the sidebar so users
  // don't lose at-a-glance access.
  const SCAFFOLD_ICONS: Record<string, React.ReactNode> = {
    file_manager: Icons.Files,
    shell: Icons.Terminal,
    internal_notes: Icons.Notes,
    task_list: Icons.Tasks,
    logs: Icons.Logs,
  };
  const SCAFFOLD_LABELS: Record<string, string> = {
    file_manager: "Files",
    shell: "Shell",
    internal_notes: "Notes",
    task_list: "Tasks",
    logs: "Logs",
  };
  // Build a SidePanelTab from a scaffold type. Falls back to a "Not
  // mounted yet" placeholder when the agent hasn't booted or the
  // scaffold isn't on the active profile.
  const buildScaffoldTab = useCallback(
    (scaffoldType: string): SidePanelTab => {
      const data = snapshot?.scaffolds.find((s) => s.type === scaffoldType);
      const title = SCAFFOLD_LABELS[scaffoldType] ?? scaffoldType;
      const icon = SCAFFOLD_ICONS[scaffoldType] ?? Icons.Side;
      if (!data) {
        return {
          id: scaffoldType,
          title,
          icon,
          body: (
            <div className="right-panel-empty">
              <p className="cap">Not mounted yet</p>
              <p>
                This scaffold isn't on the active profile, or the agent
                hasn't booted. Send a message or open Settings to mount it.
              </p>
            </div>
          ),
        };
      }
      return {
        id: scaffoldType,
        title,
        icon,
        body: (
          <ScaffoldPanel
            data={data}
            onExpand={() => setExpandedId(data.id)}
            onInvoke={handleScaffoldInvoke}
            onOpenInEditor={handleOpenInEditor}
          />
        ),
      };
    },
    [snapshot, handleScaffoldInvoke, handleOpenInEditor],
  );

  // Toggle a scaffold tab in the right panel. If already open, switch
  // to it (or close if it's the active one). Otherwise add + activate.
  const toggleScaffoldInRightPanel = useCallback(
    (scaffoldType: string) => {
      setSidePanelTabs((prev) => {
        const existing = prev.find((t) => t.id === scaffoldType);
        if (existing) {
          if (sidePanelActiveId === scaffoldType) {
            // Already active → close it (drop from tabs).
            const next = prev.filter((t) => t.id !== scaffoldType);
            setSidePanelActiveId(next[0]?.id ?? null);
            return next;
          }
          // Open but not active → activate without re-adding.
          setSidePanelActiveId(scaffoldType);
          return prev;
        }
        // Not open → append + activate.
        const tab = buildScaffoldTab(scaffoldType);
        setSidePanelActiveId(tab.id);
        return [...prev, tab];
      });
    },
    [sidePanelActiveId, buildScaffoldTab],
  );

  // When the snapshot changes, refresh every open tab's body. Two
  // kinds today:
  //   - "file:<path>" → render the file's FileViewer with the latest
  //     content from openFiles
  //   - scaffold ids (file_manager, internal_notes, task_list) →
  //     rebuild via buildScaffoldTab
  // Drop file tabs whose path is no longer in openFiles (e.g. agent
  // closed the file).
  useEffect(() => {
    setSidePanelTabs((prev) => {
      const openPathSet = new Set(openFiles.map((f) => f.path));
      const next: SidePanelTab[] = [];
      let changed = false;
      for (const t of prev) {
        if (t.id.startsWith("file:")) {
          const path = t.id.slice("file:".length);
          if (!openPathSet.has(path)) {
            changed = true;
            continue; // drop closed files
          }
          const file = openFiles.find((f) => f.path === path);
          if (!file) continue;
          const newBody = (
            <div className="right-panel-file-tab">
              <div className="right-panel-file-tab-breadcrumb mono" title={path}>
                {breadcrumbFor(path)}
              </div>
              <FileViewer
                path={file.path}
                content={file.content}
                lines={file.lines}
                tokens={file.tokens}
              />
            </div>
          );
          next.push({ ...t, body: newBody });
          changed = true;
        } else {
          next.push({ ...t, body: buildScaffoldTab(t.id).body });
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setSidePanelActiveId((cur) => {
      if (cur && cur.startsWith("file:")) {
        const path = cur.slice("file:".length);
        const stillOpen = openFiles.some((f) => f.path === path);
        if (!stillOpen) return null;
      }
      return cur;
    });
  }, [buildScaffoldTab, openFiles]);

  const closeRightPanelTab = useCallback((scaffoldType: string) => {
    setSidePanelTabs((prev) => {
      const next = prev.filter((t) => t.id !== scaffoldType);
      setSidePanelActiveId((cur) =>
        cur === scaffoldType ? next[0]?.id ?? null : cur,
      );
      return next;
    });
  }, []);

  const closeRightPanel = useCallback(() => {
    setSidePanelTabs([]);
    setSidePanelActiveId(null);
  }, []);

  // "+" button: open the first scaffold not currently a tab. If all
  // are open, no-op.
  const addNextScaffoldTab = useCallback(() => {
    const candidates = ["file_manager", "internal_notes", "task_list"];
    const openIds = new Set(sidePanelTabs.map((t) => t.id));
    const next = candidates.find((id) => !openIds.has(id));
    if (next) toggleScaffoldInRightPanel(next);
  }, [sidePanelTabs, toggleScaffoldInRightPanel]);

  // Right-panel scaffolds (Files/Notes/Tasks) toggle through the new
  // sliding host. Bottom-dock scaffolds (Shell/Logs) keep the legacy
  // togglePanelVisibility path since the bottom Region is unchanged.
  const RIGHT_PANEL_SCAFFOLDS = new Set(["file_manager", "internal_notes", "task_list"]);

  const sidebarPanelToggles: React.ComponentProps<typeof LeftPanel>["panelToggles"] =
    ["file_manager", "shell", "internal_notes", "task_list", "logs"]
      .filter((id) => layout.placement[id] !== undefined)
      .map((id) => {
        if (RIGHT_PANEL_SCAFFOLDS.has(id)) {
          return {
            id,
            label: SCAFFOLD_LABELS[id] ?? id,
            icon: SCAFFOLD_ICONS[id] ?? Icons.Side,
            visible: sidePanelTabs.some((t) => t.id === id),
            onToggle: () => toggleScaffoldInRightPanel(id),
          };
        }
        const place = layout.placement[id];
        return {
          id,
          label: SCAFFOLD_LABELS[id] ?? id,
          icon: SCAFFOLD_ICONS[id] ?? Icons.Side,
          visible: !place?.hidden,
          onToggle: () => togglePanelVisibility(id),
        };
      });

  // Kebab dropdown options inside the right panel header — all
  // scaffolds available, with `open` reflecting tab presence.
  const rightPanelScaffoldOptions = ["file_manager", "internal_notes", "task_list"].map(
    (id) => ({
      id,
      label: SCAFFOLD_LABELS[id] ?? id,
      icon: SCAFFOLD_ICONS[id] ?? Icons.Side,
      open: sidePanelTabs.some((t) => t.id === id),
      onToggle: () => toggleScaffoldInRightPanel(id),
    }),
  );

  return (
    <div
      className="app-shell panel-animated"
      data-sidebar-collapsed={layout.sidebarCollapsed ? "true" : "false"}
      style={shellGridStyle}
    >
      <TitleBar
        profileName={activeProfile?.name ?? null}
        sessionTitle={currentSessionTitle}
        cwd={cwd}
        onProfileClick={() => setProfilesModalOpen(true)}
        onSessionClick={() => {
          setLayout((l) => ({
            ...l,
            sidebarCollapsed: false,
            sectionExpanded: { ...l.sectionExpanded, chats: true },
          }));
        }}
        onCwdClick={() => togglePanelVisibility("shell")}
        menus={titleBarMenus}
      />

      <div className="app-shell-body">
        <aside className="app-shell-left">
          <LeftPanel
            collapsed={layout.sidebarCollapsed}
            onToggleCollapsed={() =>
              setLayout((l) => ({ ...l, sidebarCollapsed: !l.sidebarCollapsed }))
            }
            onNewChat={handleNewChat}
            currentProjectLabel={currentProjectLabel}
            chats={{
              provider,
              scaffolds,
              onSessionSwitched: handleSessionSwitched,
              onSessionReset: handleSessionReset,
              onSessionLoadStart: handleSessionLoadStart,
              refreshKey: sessionsRefreshKey,
            }}
            panelToggles={sidebarPanelToggles}
            footerActions={sidebarFooterActions}
            onOpenSettings={() => setLayout((l) => ({ ...l, settingsOpen: true }))}
            expandedSections={layout.sectionExpanded}
            onToggleSection={toggleSection}
          />
        </aside>

        {!layout.sidebarCollapsed && (
          <Resizer
            className="app-shell-resizer-left"
            direction="vertical"
            onResize={onLeftResize}
            onResizeEnd={endDrag}
          />
        )}

        <main className="app-shell-main">
          {tabbedItems.length > 0 && (
            <section className="editor-area" aria-label="Editor tabs">
              <EditorTabs
                items={tabbedItems}
                activeKey={activeTabPath}
                onActivate={setActiveTabPath}
                onClose={handleCloseTab}
                cwd={cwd}
              />
              {activeFile && (
                <FileViewer
                  path={activeFile.path}
                  content={activeFile.content}
                  lines={activeFile.lines}
                  tokens={activeFile.tokens}
                />
              )}
              {activeNote && <NoteViewer note={activeNote} />}
            </section>
          )}
          <ChatPane
            items={items}
            streaming={streaming}
            onSend={send}
            onStop={stop}
            busy={busy}
            connected={!!provider}
            loadingSession={sessionLoading}
            loadingSessionLabel={sessionLoadingLabel ?? undefined}
            pendingMessages={pendingMessages}
            onRemoveQueued={removeQueuedMessage}
            onClearQueued={clearQueuedMessages}
            onFlushQueuedNow={flushQueuedNow}
            composerInsideLeft={composerInsideLeft}
            composerInsideRight={composerInsideRight}
          />
          <ComposerFooter
            bootError={bootError}
            ready={ready}
            provider={provider}
            cwd={cwd}
            snapshot={snapshot}
          />
        </main>

        {/* Right panel — Codex-shape sliding host. RightPanel reads
            its open/closed state from the RightPanelProvider context;
            the resizer adjusts width when content is open. */}
        {rightPanelOpen && (
          <Resizer
            className="app-shell-resizer-right"
            direction="vertical"
            onResize={onRightResizeAnimated}
            onResizeEnd={endRightDrag}
          />
        )}
        <RightPanel
          tabs={sidePanelTabs}
          activeId={sidePanelActiveId}
          width={layout.rightWidth}
          maximized={rightPanelMaximized}
          onToggleMaximize={() => setRightPanelMaximized((v) => !v)}
          onActivate={setSidePanelActiveId}
          onCloseTab={closeRightPanelTab}
          onClose={() => {
            setRightPanelMaximized(false);
            closeRightPanel();
          }}
          scaffoldOptions={rightPanelScaffoldOptions}
          onAddTab={addNextScaffoldTab}
        />

        {regionVisible.bottom && (
          <Resizer
            className="app-shell-resizer-bottom"
            direction="horizontal"
            onResize={onBottomResize}
            onResizeEnd={endDrag}
          />
        )}
        {regionVisible.bottom && (
          <section className="app-shell-bottom">
            <Region
              id="bottom"
              groups={groupsForRegion("bottom")}
              activeTab={layout.activeTab}
              onActivate={setActiveTab}
              onCloseTab={handleCloseRegionTab}
              emptyLabel="Terminal"
              emptyHint="Drag a panel here, or mount Shell."
              draggingId={draggingPanelId}
              onDragStartTab={handleDragStartTab}
              onDragEnd={handleDragEnd}
              onDropOnTabStrip={handleDropOnTabStrip}
              onDropToEmpty={handleDropToEmptyRegion}
              onDropSplit={handleDropSplit}
            />
          </section>
        )}
      </div>

      {layout.inspectorOpen && (
        <InspectorWindow
          snapshot={snapshot}
          onClose={() => setLayout((l) => ({ ...l, inspectorOpen: false }))}
        />
      )}

      <SettingsPanel
        open={layout.settingsOpen}
        onClose={() => setLayout((l) => ({ ...l, settingsOpen: false }))}
        onApplied={handleSessionSwitched}
        mountedScaffolds={scaffolds}
      />

      <ProfilesModal
        open={profilesModalOpen}
        onClose={() => setProfilesModalOpen(false)}
        onApplied={handleSessionSwitched}
        onOpenSettings={() => setLayout((l) => ({ ...l, settingsOpen: true }))}
        refreshKey={sessionsRefreshKey}
      />

      {expandedScaffold && (
        <div className="modal-backdrop" onClick={() => setExpandedId(null)}>
          <div
            className="modal-window"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
          >
            <div className="modal-head">
              <span className="cap">{expandedScaffold.type.replace(/_/g, " ")}</span>
              <div className="modal-head-right">
                <span className="panel-summary">{expandedScaffold.summary}</span>
                <button
                  className="panel-icon-btn"
                  onClick={() => setExpandedId(null)}
                  title="Close (Esc)"
                  aria-label="Close"
                >
                  ✕
                </button>
              </div>
            </div>
            <div className="modal-body">
              <ScaffoldExpanded
                data={expandedScaffold}
                onInvoke={handleScaffoldInvoke}
                onOpenInEditor={handleOpenInEditor}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
