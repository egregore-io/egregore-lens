// Lens — IDE-shaped agent workspace (Zed-style chrome).
//
// Layout:
//
//   ┌──┬─────────────────────────────────────────────────┐
//   │  │  ┌────┬─────┬────┬─────┬────────┐              │
//   │  │  │left│ rsz │ctr │ rsz │ right  │              │
//   │AB│  │    │     │chat│     │        │              │
//   │  │  ├────┴─────┴────┴─────┴────────┤              │
//   │  │  │  bottom (terminal)            │              │
//   │  │  ├──────────────────────────────┤              │
//   │  │  │  logs drawer (optional)       │              │
//   ├──┴──────────────────────────────────────────────────┤
//   │  status bar                                         │
//   └─────────────────────────────────────────────────────┘
//
// `AB` = ActivityBar (icon strip on the left edge, hosts panel toggles).
// Status bar at the bottom hosts provider/api-mode/scaffolds/usage/status.
// Inspector is a floating overlay, toggled from the activity bar.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getContext,
  getMessages,
  initAgent,
  invokeScaffold,
  listProviders,
  listScaffolds,
  sendMessage,
  onToken,
  onToolEvent,
  onSnapshot,
  type ToolEvent,
  type SendMode,
} from "./lib/ipc";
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
} from "./lib/types";
import { ChatPane } from "./components/ChatPane";
import { InspectorWindow } from "./components/InspectorWindow";
import { LogsPanel } from "./components/LogsPanel";
import { ApiModeSelect } from "./components/ApiModeSelect";
import { ProviderSelect } from "./components/ProviderSelect";
import { ScaffoldPicker } from "./components/ScaffoldPicker";
import { UsageMeter } from "./components/UsageMeter";
import {
  Region,
  type RegionPanel,
  type RegionRenderGroup,
} from "./components/Region";
import { Resizer } from "./components/Resizer";
import { ActivityBar, Icons, type ActivityItem } from "./components/ActivityBar";
import { StatusBar, StatusItem } from "./components/StatusBar";
import { EditorTabs } from "./components/EditorTabs";
import { FileViewer } from "./components/FileViewer";
import { SessionsPanel } from "./components/SessionsPanel";
import { SettingsPanel } from "./components/SettingsPanel";
import { InstructionsPanel } from "./components/InstructionsPanel";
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
  file_manager: { region: "left", group: 0, index: 0 },
  internal_notes: { region: "right", group: 0, index: 0 },
  task_list: { region: "right", group: 0, index: 1 },
  shell: { region: "bottom", group: 0, index: 0 },
  // Sessions defaults to hidden so first-launch behavior matches today.
  sessions: { region: "left", group: 0, index: 1, hidden: true },
};

interface BuiltinPanel {
  id: string;
}

const BUILTIN_PANELS: BuiltinPanel[] = [{ id: "sessions" }];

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
  shell: "Terminal",
  internal_notes: "Notes",
  task_list: "Tasks",
  sessions: "Sessions",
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
// ============================================================
const LAYOUT_SCHEMA = 3;

interface LayoutState {
  schema: number;
  // Region open/close flags retired: regions auto-collapse when no
  // visible panels live there. Toggle individual panels via the
  // activity bar instead.
  logsOpen: boolean;
  inspectorOpen: boolean;
  settingsOpen: boolean;
  instructionsOpen: boolean;
  leftWidth: number;
  rightWidth: number;
  bottomHeight: number;
  placement: Record<string, PanelPlacement>;
  // Keyed by `${region}:${group}` (see activeTabKey). One active panel
  // per group, persisted.
  activeTab: Record<string, string | null>;
}

const DEFAULT_LAYOUT: LayoutState = {
  schema: LAYOUT_SCHEMA,
  logsOpen: false,
  inspectorOpen: false,
  settingsOpen: false,
  instructionsOpen: false,
  leftWidth: 280,
  rightWidth: 340,
  bottomHeight: 220,
  placement: { ...DEFAULT_PLACEMENT },
  activeTab: {},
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

function shortenPath(path: string): string {
  const home = "/home/";
  if (!path.startsWith(home)) return path;
  const rest = path.slice(home.length);
  const slash = rest.indexOf("/");
  if (slash === -1) return `~`;
  return `~/${rest.slice(slash + 1)}`;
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
  const [groups, setGroups] = useState<ProviderGroup[]>([]);
  const [provider, setProvider] = useState<string | null>(null);
  const [availableScaffolds, setAvailableScaffolds] = useState<ScaffoldInfo[]>([]);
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
  const [busy, setBusy] = useState(false);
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
  // Transient — the panel id being dragged. Drives drop-target highlights.
  // Not persisted; resets on dragend or successful drop.
  const [draggingPanelId, setDraggingPanelId] = useState<string | null>(null);
  const streamingRef = useRef("");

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
        const [provList, scaffoldList] = await Promise.all([
          listProviders(),
          listScaffolds(),
        ]);
        if (cancelled) return;
        setGroups(provList.groups);
        setAvailableScaffolds(scaffoldList.scaffolds);
        const initial = pickInitialProvider(provList.groups);
        if (initial) setProvider(initial);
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
      });
      if (cancelled) { snapFn(); return; }
      unlistenSnapshot = snapFn;
    })();
    return () => {
      cancelled = true;
      unlistenToken?.();
      unlistenTool?.();
      unlistenSnapshot?.();
    };
  }, []);

  useEffect(() => {
    if (!provider) return;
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

  const handleProviderChange = (id: string) => {
    if (id === provider) return;
    setItems([]);
    setSnapshot(null);
    streamingRef.current = "";
    setStreaming("");
    setProvider(id);
  };

  const handleScaffoldsChange = (next: string[]) => {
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
  }, []);

  const send = async (content: string) => {
    if (!ready || busy || !provider) return;
    setBusy(true);
    streamingRef.current = "";
    setStreaming("");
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
    try {
      const result = await sendMessage(content, apiMode);
      setItems((prev) => [...prev, { ...result.message, kind: "message" }]);
      setSnapshot(result.snapshot);
      // Tell the sessions sidebar a save just happened (Python auto-saves
      // at end of every send_message). Cheap nudge, refetches the list.
      setSessionsRefreshKey((k) => k + 1);
    } catch (e) {
      console.error("send_message failed", e);
    } finally {
      streamingRef.current = "";
      setStreaming("");
      setBusy(false);
    }
  };

  // Called after SessionsPanel kicks off load_session or new_session.
  // The running agent on the Python side has been swapped; we need to
  // (1) repopulate the chat from the restored ProviderThread (the agent
  // owns the canonical message thread; React `items` is just a view
  // over it), and (2) pull a fresh snapshot so scaffold panels reflect
  // the restored state.
  const handleSessionSwitched = useCallback(async () => {
    streamingRef.current = "";
    setStreaming("");
    try {
      const [snap, msgs] = await Promise.all([getContext(), getMessages()]);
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
      setSessionsRefreshKey((k) => k + 1);
    } catch (e) {
      console.error("post-switch refresh failed", e);
    }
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

  // Tabs are user-controlled; never auto-add. The only sync this effect
  // does is drop tabs whose underlying file is no longer in agent context
  // (closed via side-panel × or by an agent close). New entries in
  // openFiles (e.g. from an LLM read) do NOT auto-tab — the user opens
  // them manually from the side panel if they want to view them.
  useEffect(() => {
    const openSet = new Set(openFiles.map((f) => f.path));
    setTabbedPaths((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const p of prev) {
        if (openSet.has(p)) next.add(p);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [openFiles]);

  const tabbedFiles = useMemo(
    () => openFiles.filter((f) => tabbedPaths.has(f.path)),
    [openFiles, tabbedPaths],
  );

  // Keep activeTabPath valid against the *visible tabs* (not all open files).
  useEffect(() => {
    setActiveTabPath((cur) => {
      if (tabbedFiles.length === 0) return null;
      if (cur && tabbedFiles.some((f) => f.path === cur)) return cur;
      return tabbedFiles[0].path;
    });
  }, [tabbedFiles]);

  const activeFile = tabbedFiles.find((f) => f.path === activeTabPath) ?? null;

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
  const dragInProgress = draggingPanelId !== null;
  const EMPTY_STRIP = 36; // px

  const gridStyle = {
    "--left-w": regionVisible.left
      ? `${layout.leftWidth}px`
      : dragInProgress ? `${EMPTY_STRIP}px` : "0px",
    "--right-w": regionVisible.right
      ? `${layout.rightWidth}px`
      : dragInProgress ? `${EMPTY_STRIP}px` : "0px",
    "--bottom-h": regionVisible.bottom
      ? `${layout.bottomHeight}px`
      : dragInProgress ? `${EMPTY_STRIP}px` : "0px",
    "--rw": "5px",
  } as React.CSSProperties;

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
        if (p.panelId === "sessions") {
          return {
            id: "sessions",
            label: panelLabel("sessions"),
            body: (
              <SessionsPanel
                provider={provider}
                scaffolds={scaffolds}
                onSessionSwitched={handleSessionSwitched}
                refreshKey={sessionsRefreshKey}
              />
            ),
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
  const togglePanelVisibility = useCallback((panelId: string) => {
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

  // ----- activity bar items -----
  // Primary group = one icon per *dockable panel* currently in play
  // (mounted scaffolds + built-ins). Click toggles that panel's
  // visibility. No region-level toggles — regions auto-collapse when
  // empty. Footer group = overlays (Inspector, Logs, Instructions,
  // Settings) which aren't dockable.
  const PANEL_ICON_MAP: Record<string, typeof Icons.Files> = {
    file_manager: Icons.Files,
    shell: Icons.Terminal,
    internal_notes: Icons.Notes,
    task_list: Icons.Tasks,
    sessions: Icons.Sessions,
  };
  const PANEL_ORDER: Record<string, number> = {
    file_manager: 1,
    shell: 2,
    internal_notes: 3,
    task_list: 4,
    sessions: 10,
  };

  const dockablePanelIds = useMemo(() => {
    const ids = new Set<string>();
    for (const s of snapshot?.scaffolds ?? []) ids.add(s.type);
    for (const b of BUILTIN_PANELS) ids.add(b.id);
    return [...ids].sort(
      (a, b) => (PANEL_ORDER[a] ?? 999) - (PANEL_ORDER[b] ?? 999),
    );
  }, [snapshot]);

  const panelActivityItems: ActivityItem[] = dockablePanelIds.map((id) => {
    const place = layout.placement[id] ?? DEFAULT_PLACEMENT[id];
    const visible = !!place && !place.hidden;
    return {
      id,
      label: panelLabel(id),
      icon: PANEL_ICON_MAP[id] ?? Icons.Side,
      active: visible,
      onToggle: () => togglePanelVisibility(id),
    };
  });

  const activityItems: ActivityItem[] = [
    ...panelActivityItems,
    {
      id: "inspector",
      label: "Inspector",
      icon: Icons.Inspector,
      active: layout.inspectorOpen,
      onToggle: togglePane("inspectorOpen"),
      group: "footer",
    },
    {
      id: "logs",
      label: "Logs",
      icon: Icons.Logs,
      active: layout.logsOpen,
      onToggle: togglePane("logsOpen"),
      group: "footer",
    },
    {
      id: "instructions",
      label: "Instructions",
      icon: Icons.Instructions,
      active: layout.instructionsOpen,
      onToggle: togglePane("instructionsOpen"),
      group: "footer",
    },
    {
      id: "settings",
      label: "Settings",
      icon: Icons.Settings,
      active: layout.settingsOpen,
      onToggle: togglePane("settingsOpen"),
      group: "footer",
    },
  ];

  // ----- status bar content -----
  const cwd = deriveCwd(snapshot);
  const statusLabel = bootError
    ? "Error"
    : ready
    ? "Ready"
    : provider
    ? "Booting…"
    : "Choose a model";
  const statusAccent: "ok" | "warn" | "error" | "muted" = bootError
    ? "error"
    : ready
    ? "ok"
    : "muted";

  const statusLeft = (
    <>
      <StatusItem accent={statusAccent} title={bootError ?? statusLabel}>
        <span className="status-dot" data-accent={statusAccent} />
        {statusLabel}
      </StatusItem>
      {cwd && (
        <StatusItem title={cwd} accent="muted">
          {shortenPath(cwd)}
        </StatusItem>
      )}
      {snapshot && (
        <StatusItem accent="muted" title={`Cycle ${snapshot.episode}`}>
          cycle {snapshot.episode}
        </StatusItem>
      )}
    </>
  );

  const statusRight = (
    <>
      {provider && (
        <ProviderSelect
          groups={groups}
          value={provider}
          onChange={handleProviderChange}
          disabled={busy}
        />
      )}
      <ScaffoldPicker
        available={availableScaffolds}
        selected={scaffolds}
        onChange={handleScaffoldsChange}
        disabled={busy}
      />
      <ApiModeSelect value={apiMode} onChange={setApiMode} disabled={busy} />
      <UsageMeter usage={snapshot?.usage} />
    </>
  );

  return (
    <div className="app">
      <div className="workspace">
        <ActivityBar items={activityItems} brandSrc="/egregore-logo.png" />

        <main className="ide" style={gridStyle}>
          {(regionVisible.left || dragInProgress) && (
            <div className="ide-area ide-left">
              <Region
                id="left"
                groups={groupsForRegion("left")}
                activeTab={layout.activeTab}
                onActivate={setActiveTab}
                onCloseTab={handleCloseRegionTab}
                emptyLabel="Workspace"
                emptyHint="Mount File Manager (or drag a panel here) to populate this region."
                draggingId={draggingPanelId}
                onDragStartTab={handleDragStartTab}
                onDragEnd={handleDragEnd}
                onDropOnTabStrip={handleDropOnTabStrip}
                onDropToEmpty={handleDropToEmptyRegion}
                onDropSplit={handleDropSplit}
              />
            </div>
          )}
          {(regionVisible.left || dragInProgress) && (
            <Resizer
              direction="vertical"
              className="resizer-pos-left"
              onResize={onLeftResize}
              onResizeEnd={endDrag}
            />
          )}

          <div className="ide-area ide-center">
            {tabbedFiles.length > 0 && (
              <section className="editor-area" aria-label="Open files">
                <EditorTabs
                  files={tabbedFiles}
                  activePath={activeTabPath}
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
              </section>
            )}
            <ChatPane
              items={items}
              streaming={streaming}
              onSend={send}
              connected={ready && !busy}
            />
          </div>

          {(regionVisible.right || dragInProgress) && (
            <Resizer
              direction="vertical"
              className="resizer-pos-right"
              onResize={onRightResize}
              onResizeEnd={endDrag}
            />
          )}
          {(regionVisible.right || dragInProgress) && (
            <div className="ide-area ide-right">
              <Region
                id="right"
                groups={groupsForRegion("right")}
                activeTab={layout.activeTab}
                onActivate={setActiveTab}
                onCloseTab={handleCloseRegionTab}
                emptyLabel="Side"
                emptyHint="Drag a panel here, or mount Notes / Tasks."
                draggingId={draggingPanelId}
                onDragStartTab={handleDragStartTab}
                onDragEnd={handleDragEnd}
                onDropOnTabStrip={handleDropOnTabStrip}
                onDropToEmpty={handleDropToEmptyRegion}
                onDropSplit={handleDropSplit}
              />
            </div>
          )}

          {(regionVisible.bottom || dragInProgress) && (
            <Resizer
              direction="horizontal"
              className="resizer-pos-bottom"
              onResize={onBottomResize}
              onResizeEnd={endDrag}
            />
          )}
          {(regionVisible.bottom || dragInProgress) && (
            <div className="ide-area ide-bottom">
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
            </div>
          )}
        </main>
      </div>

      {layout.logsOpen && (
        <section className="layout-logs">
          <LogsPanel />
        </section>
      )}

      <StatusBar left={statusLeft} right={statusRight} />

      {layout.inspectorOpen && (
        <InspectorWindow
          snapshot={snapshot}
          onClose={() => setLayout((l) => ({ ...l, inspectorOpen: false }))}
        />
      )}

      <SettingsPanel
        open={layout.settingsOpen}
        onClose={() => setLayout((l) => ({ ...l, settingsOpen: false }))}
        mountedScaffolds={scaffolds}
        onApplied={handleSessionSwitched}
      />

      <InstructionsPanel
        open={layout.instructionsOpen}
        onClose={() => setLayout((l) => ({ ...l, instructionsOpen: false }))}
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
