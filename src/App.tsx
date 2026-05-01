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
import { Region } from "./components/Region";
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
  index: number;
  // Built-in panels (e.g. sessions) use this to opt out of rendering.
  // Scaffold panels are visible iff mounted (presence in snapshot drives it);
  // the flag is here for parity / future use.
  hidden?: boolean;
}

// Panel id namespace: scaffold types ("file_manager", "shell", …) and
// built-in ids ("sessions"). Stable strings, single registry — that's
// what lets placement persist across snapshots.
const DEFAULT_PLACEMENT: Record<string, PanelPlacement> = {
  file_manager: { region: "left", index: 0 },
  internal_notes: { region: "right", index: 0 },
  task_list: { region: "right", index: 1 },
  shell: { region: "bottom", index: 0 },
  // Sessions defaults to hidden so first-launch behavior matches today.
  // User clicks the activity-bar Sessions icon to reveal it.
  sessions: { region: "left", index: 1, hidden: true },
};

interface BuiltinPanel {
  id: string;
}

const BUILTIN_PANELS: BuiltinPanel[] = [{ id: "sessions" }];

type RegionPanelEntry =
  | { kind: "scaffold"; panelId: string; data: ScaffoldPanelData; index: number }
  | { kind: "builtin"; panelId: string; index: number };

// ============================================================
// Layout state — region visibility + sizes + placement map, persisted.
// Bumped to schema 2 when sessionsOpen/sessionsWidth retired and
// placement was lifted into state (Sessions docks into a region now).
// ============================================================
const LAYOUT_SCHEMA = 2;

interface LayoutState {
  schema: number;
  leftOpen: boolean;
  rightOpen: boolean;
  bottomOpen: boolean;
  logsOpen: boolean;
  inspectorOpen: boolean;
  settingsOpen: boolean;
  instructionsOpen: boolean;
  leftWidth: number;
  rightWidth: number;
  bottomHeight: number;
  placement: Record<string, PanelPlacement>;
}

const DEFAULT_LAYOUT: LayoutState = {
  schema: LAYOUT_SCHEMA,
  leftOpen: true,
  rightOpen: true,
  bottomOpen: true,
  logsOpen: false,
  inspectorOpen: false,
  settingsOpen: false,
  instructionsOpen: false,
  leftWidth: 280,
  rightWidth: 340,
  bottomHeight: 220,
  placement: { ...DEFAULT_PLACEMENT },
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
    // Schema 1 → 2: sessionsOpen/sessionsWidth retired. Translate
    // sessionsOpen into placement.sessions.hidden so users keep their
    // last-known visibility for the Sessions panel.
    if ((parsed.schema ?? 1) < 2 && parsed.sessionsOpen !== undefined) {
      layout.placement = {
        ...layout.placement,
        sessions: {
          ...(layout.placement.sessions ?? DEFAULT_PLACEMENT.sessions),
          hidden: !parsed.sessionsOpen,
        },
      };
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
  // Walks snapshot scaffolds + built-in panels through the placement map.
  // Each panel lands in its placed region, sorted by index. Hidden built-ins
  // are excluded; scaffolds are excluded automatically when not mounted
  // (their state simply isn't in the snapshot).
  const panelsByRegion = useMemo(() => {
    const out: Record<RegionId, RegionPanelEntry[]> = { left: [], right: [], bottom: [] };
    const placement = layout.placement;

    for (const s of snapshot?.scaffolds ?? []) {
      const place = placement[s.type] ?? DEFAULT_PLACEMENT[s.type] ?? { region: "right" as RegionId, index: 999 };
      if (place.hidden) continue;
      out[place.region].push({
        kind: "scaffold",
        panelId: s.type,
        data: s,
        index: place.index,
      });
    }
    for (const b of BUILTIN_PANELS) {
      const place = placement[b.id] ?? DEFAULT_PLACEMENT[b.id];
      if (!place || place.hidden) continue;
      out[place.region].push({
        kind: "builtin",
        panelId: b.id,
        index: place.index,
      });
    }
    for (const r of ["left", "right", "bottom"] as RegionId[]) {
      out[r].sort((a, b) => a.index - b.index);
    }
    return out;
  }, [snapshot, layout.placement]);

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

  // CSS variables drive grid track sizes; markup stays static.
  const gridStyle = {
    "--left-w": layout.leftOpen ? `${layout.leftWidth}px` : "0px",
    "--right-w": layout.rightOpen ? `${layout.rightWidth}px` : "0px",
    "--bottom-h": layout.bottomOpen ? `${layout.bottomHeight}px` : "0px",
    "--rw": "5px",
  } as React.CSSProperties;

  // Render every panel placed in `region`, dispatching by panel kind.
  // Scaffolds use the existing ScaffoldPanel chrome; built-ins (today
  // just Sessions) render their dedicated component inline.
  const renderRegionPanels = (region: RegionId) =>
    panelsByRegion[region].map((p) => {
      if (p.kind === "scaffold") {
        return (
          <ScaffoldPanel
            key={p.data.id}
            data={p.data}
            onExpand={() => setExpandedId(p.data.id)}
            onInvoke={handleScaffoldInvoke}
            onOpenInEditor={handleOpenInEditor}
          />
        );
      }
      if (p.panelId === "sessions") {
        return (
          <SessionsPanel
            key="sessions"
            provider={provider}
            scaffolds={scaffolds}
            onSessionSwitched={handleSessionSwitched}
            refreshKey={sessionsRefreshKey}
          />
        );
      }
      return null;
    });

  // Toggle a built-in panel's visibility. If we're showing it, ensure the
  // containing region is open too (otherwise the user clicks the icon and
  // nothing visible happens). Hiding it leaves the region alone — other
  // panels may live there.
  const toggleBuiltinPanel = useCallback((panelId: string) => {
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
        const regionKey = `${cur.region}Open` as
          | "leftOpen" | "rightOpen" | "bottomOpen";
        next[regionKey] = true;
      }
      return next;
    });
  }, []);

  const sessionsPlacement = layout.placement.sessions ?? DEFAULT_PLACEMENT.sessions;
  const sessionsVisible = !sessionsPlacement.hidden;

  // ----- activity bar items -----
  const activityItems: ActivityItem[] = [
    {
      id: "sessions",
      label: "Sessions",
      icon: Icons.Sessions,
      active: sessionsVisible,
      onToggle: () => toggleBuiltinPanel("sessions"),
    },
    {
      id: "left",
      label: "Project (left panel)",
      icon: Icons.Files,
      active: layout.leftOpen,
      onToggle: togglePane("leftOpen"),
    },
    {
      id: "right",
      label: "Side panel",
      icon: Icons.Side,
      active: layout.rightOpen,
      onToggle: togglePane("rightOpen"),
    },
    {
      id: "bottom",
      label: "Terminal (bottom panel)",
      icon: Icons.Terminal,
      active: layout.bottomOpen,
      onToggle: togglePane("bottomOpen"),
    },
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
          {layout.leftOpen && (
            <div className="ide-area ide-left">
              <Region
                id="left"
                label="Workspace"
                count={panelsByRegion.left.length}
                isEmpty={panelsByRegion.left.length === 0}
                emptyHint="Mount File Manager (or any tree-shaped scaffold) to populate this region."
              >
                {renderRegionPanels("left")}
              </Region>
            </div>
          )}
          {layout.leftOpen && (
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

          {layout.rightOpen && (
            <Resizer
              direction="vertical"
              className="resizer-pos-right"
              onResize={onRightResize}
              onResizeEnd={endDrag}
            />
          )}
          {layout.rightOpen && (
            <div className="ide-area ide-right">
              <Region
                id="right"
                label="Side"
                count={panelsByRegion.right.length}
                isEmpty={panelsByRegion.right.length === 0}
                emptyHint="Mount Internal Notes or Task List to populate this region."
              >
                {renderRegionPanels("right")}
              </Region>
            </div>
          )}

          {layout.bottomOpen && (
            <Resizer
              direction="horizontal"
              className="resizer-pos-bottom"
              onResize={onBottomResize}
              onResizeEnd={endDrag}
            />
          )}
          {layout.bottomOpen && (
            <div className="ide-area ide-bottom">
              <Region
                id="bottom"
                label="Terminal"
                count={panelsByRegion.bottom.length}
                isEmpty={panelsByRegion.bottom.length === 0}
                emptyHint="Mount Shell to populate this region."
              >
                {renderRegionPanels("bottom")}
              </Region>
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
