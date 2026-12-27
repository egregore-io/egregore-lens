/**
 * Cross-window and same-window coordination for Change Diff tabs and Viewed state.
 *
 * - Keeps Viewed checkmarks synced across the left rail, the change view, the right-rail
 *   diff tab, and any popped-out OS window holding the diff.
 * - Tracks live diff viewers by instanceId so pressing a file in the left rail routes into
 *   an already-open detached OS window (or existing right-rail diff tab) without opening a
 *   second one; closing the detached window brings the next press back to the right rail.
 * - Event-driven only (BroadcastChannel, storage events, osWindows subscription — zero timers).
 */
import { useSyncExternalStore } from "react";
import {
  currentWindowId,
  focusTabInWindow,
  getOsWindows,
  isPopoutWindowId,
  otherOsWindows,
  subscribeOsWindows,
} from "@/stores/workbench/windows/osWindows";
import type { ChangeFileMeta } from "./changesStore";

export const DIFF_CHANNEL_NAME = "lens.activity:change-diff";
const VIEWED_STORAGE_PREFIX = "lens.activity:viewed:";
const EMPTY_SET: ReadonlySet<string> = new Set();

export type DiffFileTarget = Readonly<{
  projectId: string;
  repoId: string;
  oid: string | null;
  branch: string | null;
  filePath: string;
  changeKey: string;
}>;

export type ActiveDiffViewer = Readonly<{
  instanceId: string;
  changeKey: string;
  windowId: string;
  isPopout: boolean;
  filePath: string;
}>;

export type DiffBridgeChannel = {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  close(): void;
};

type DiffBridgeMessage =
  | { type: "diff:alive"; viewer: ActiveDiffViewer }
  | { type: "diff:closed"; instanceId: string; changeKey: string }
  | { type: "diff:select-file"; target: DiffFileTarget }
  | { type: "diff:viewed"; changeKey: string; paths: string[] }
  | { type: "diff:ping"; changeKey: string };

type LocalViewerEntry = {
  viewer: ActiveDiffViewer;
  onSelectFile: (target: DiffFileTarget) => void;
};

const localViewers = new Map<string, LocalViewerEntry>();
const remoteViewers = new Map<string, ActiveDiffViewer>();
const viewerListeners = new Map<string, Set<() => void>>();
const viewedCache = new Map<string, ReadonlySet<string>>();
const viewedListeners = new Map<string, Set<() => void>>();

let channelFactory: (() => DiffBridgeChannel | null) | null = null;
let sharedChannel: DiffBridgeChannel | null = null;
let initialized = false;
let unsubOsWindows: (() => void) | null = null;
let nextInstanceSeq = 1;

export function createDiffInstanceId(): string {
  const seq = nextInstanceSeq++;
  return `diff-${currentWindowId()}-${seq}-${Math.random().toString(36).slice(2, 8)}`;
}

function defaultChannelFactory(): DiffBridgeChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  try {
    return new BroadcastChannel(DIFF_CHANNEL_NAME);
  } catch {
    return null;
  }
}

function emitViewers(changeKey: string): void {
  const subs = viewerListeners.get(changeKey);
  if (!subs) return;
  for (const listener of [...subs]) listener();
}

function emitViewed(changeKey: string): void {
  const subs = viewedListeners.get(changeKey);
  if (!subs) return;
  for (const listener of [...subs]) listener();
}

function readViewedFromStorage(changeKey: string): ReadonlySet<string> {
  if (typeof window === "undefined") return EMPTY_SET;
  try {
    const raw = window.localStorage.getItem(`${VIEWED_STORAGE_PREFIX}${changeKey}`);
    if (!raw) return EMPTY_SET;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY_SET;
    const items = parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
    return items.length > 0 ? new Set(items) : EMPTY_SET;
  } catch {
    return EMPTY_SET;
  }
}

function writeViewedToStorage(changeKey: string, paths: ReadonlySet<string>): void {
  if (typeof window === "undefined") return;
  try {
    const key = `${VIEWED_STORAGE_PREFIX}${changeKey}`;
    if (paths.size === 0) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify([...paths]));
  } catch {
    // Best-effort persistence only.
  }
}

function post(message: DiffBridgeMessage): void {
  ensureInitialized();
  try {
    sharedChannel?.postMessage(message);
  } catch {
    // Ignore closed-channel errors during unload.
  }
}

function pruneRemoteViewersAgainstOsWindows(): void {
  const liveWindows = getOsWindows();
  if (liveWindows.length === 0) return;
  const liveIds = new Set(liveWindows.map((win) => win.windowId));
  const affected = new Set<string>();
  for (const [instanceId, viewer] of remoteViewers) {
    if (!liveIds.has(viewer.windowId)) {
      remoteViewers.delete(instanceId);
      affected.add(viewer.changeKey);
    }
  }
  for (const changeKey of affected) emitViewers(changeKey);
}

function handleMessage(event: MessageEvent): void {
  const data = event.data as DiffBridgeMessage | null | undefined;
  if (!data || typeof data !== "object" || typeof data.type !== "string") return;

  if (data.type === "diff:alive" && data.viewer && typeof data.viewer.instanceId === "string") {
    if (localViewers.has(data.viewer.instanceId)) return;
    remoteViewers.set(data.viewer.instanceId, data.viewer);
    emitViewers(data.viewer.changeKey);
    return;
  }

  if (data.type === "diff:closed" && typeof data.instanceId === "string") {
    const existing = remoteViewers.get(data.instanceId);
    if (existing) {
      remoteViewers.delete(data.instanceId);
      emitViewers(existing.changeKey);
    }
    return;
  }

  if (data.type === "diff:select-file" && data.target && typeof data.target.changeKey === "string") {
    for (const entry of localViewers.values()) {
      if (entry.viewer.changeKey === data.target.changeKey) {
        entry.viewer = { ...entry.viewer, filePath: data.target.filePath };
        entry.onSelectFile(data.target);
        emitViewers(data.target.changeKey);
      }
    }
    return;
  }

  if (data.type === "diff:viewed" && typeof data.changeKey === "string" && Array.isArray(data.paths)) {
    const next = new Set(data.paths.filter((p): p is string => typeof p === "string" && p.length > 0));
    viewedCache.set(data.changeKey, next);
    emitViewed(data.changeKey);
    return;
  }

  if (data.type === "diff:ping" && typeof data.changeKey === "string") {
    for (const entry of localViewers.values()) {
      if (entry.viewer.changeKey === data.changeKey) {
        post({ type: "diff:alive", viewer: entry.viewer });
      }
    }
  }
}

function handleStorageEvent(event: StorageEvent): void {
  if (!event.key || !event.key.startsWith(VIEWED_STORAGE_PREFIX)) return;
  const changeKey = event.key.slice(VIEWED_STORAGE_PREFIX.length);
  if (!changeKey) return;
  viewedCache.set(changeKey, readViewedFromStorage(changeKey));
  emitViewed(changeKey);
}

function ensureInitialized(): void {
  if (initialized) return;
  initialized = true;
  const factory = channelFactory ?? defaultChannelFactory;
  sharedChannel = factory();
  sharedChannel?.addEventListener("message", handleMessage);
  if (typeof window !== "undefined") {
    window.addEventListener("storage", handleStorageEvent);
  }
  unsubOsWindows = subscribeOsWindows(pruneRemoteViewersAgainstOsWindows);
}

export function getViewedFiles(changeKey: string): ReadonlySet<string> {
  if (!changeKey) return EMPTY_SET;
  ensureInitialized();
  let cached = viewedCache.get(changeKey);
  if (!cached) {
    cached = readViewedFromStorage(changeKey);
    viewedCache.set(changeKey, cached);
  }
  return cached;
}

export function setFileViewed(changeKey: string, filePath: string, viewed: boolean): void {
  if (!changeKey || !filePath) return;
  ensureInitialized();
  const prev = getViewedFiles(changeKey);
  if (prev.has(filePath) === viewed) return;
  const next = new Set(prev);
  if (viewed) next.add(filePath);
  else next.delete(filePath);
  viewedCache.set(changeKey, next);
  writeViewedToStorage(changeKey, next);
  post({ type: "diff:viewed", changeKey, paths: [...next] });
  emitViewed(changeKey);
}

export function toggleFileViewed(changeKey: string, filePath: string): void {
  setFileViewed(changeKey, filePath, !getViewedFiles(changeKey).has(filePath));
}

export function subscribeViewedFiles(changeKey: string, listener: () => void): () => void {
  if (!changeKey) return () => {};
  ensureInitialized();
  let set = viewedListeners.get(changeKey);
  if (!set) {
    set = new Set();
    viewedListeners.set(changeKey, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) viewedListeners.delete(changeKey);
  };
}

export function useViewedFiles(changeKey: string): ReadonlySet<string> {
  return useSyncExternalStore(
    (listener) => subscribeViewedFiles(changeKey, listener),
    () => getViewedFiles(changeKey),
    () => EMPTY_SET,
  );
}

function findOtherWindowDiffSurface(changeKey: string): { windowId: string; surfaceId: string; filePath: string } | null {
  for (const win of otherOsWindows()) {
    for (const surface of win.surfaces) {
      if (
        surface.kind === "extension" &&
        surface.extensionId === "lens.activity" &&
        surface.extensionSurfaceId === "change-diff" &&
        surface.params?.changeKey === changeKey
      ) {
        return {
          windowId: win.windowId,
          surfaceId: surface.id,
          filePath: typeof surface.params.filePath === "string" ? surface.params.filePath : "",
        };
      }
    }
  }
  return null;
}

const viewerSnapshotCache = new Map<string, ActiveDiffViewer | null>();

function computeActiveDiffViewer(changeKey: string): ActiveDiffViewer | null {
  if (!changeKey) return null;
  // Prefer an alive popped-out OS window viewer if present.
  for (const viewer of remoteViewers.values()) {
    if (viewer.changeKey === changeKey && viewer.isPopout) return viewer;
  }
  const otherWin = findOtherWindowDiffSurface(changeKey);
  if (otherWin) {
    return {
      instanceId: `os:${otherWin.windowId}:${otherWin.surfaceId}`,
      changeKey,
      windowId: otherWin.windowId,
      isPopout: isPopoutWindowId(otherWin.windowId),
      filePath: otherWin.filePath,
    };
  }
  for (const entry of localViewers.values()) {
    if (entry.viewer.changeKey === changeKey) return entry.viewer;
  }
  for (const viewer of remoteViewers.values()) {
    if (viewer.changeKey === changeKey) return viewer;
  }
  return null;
}

export function getActiveDiffViewer(changeKey: string): ActiveDiffViewer | null {
  if (!changeKey) return null;
  ensureInitialized();
  const next = computeActiveDiffViewer(changeKey);
  const prev = viewerSnapshotCache.get(changeKey) ?? null;
  if (
    prev &&
    next &&
    prev.instanceId === next.instanceId &&
    prev.filePath === next.filePath &&
    prev.isPopout === next.isPopout &&
    prev.windowId === next.windowId
  ) {
    return prev;
  }
  if (!prev && !next) return null;
  viewerSnapshotCache.set(changeKey, next);
  return next;
}

export function subscribeDiffViewers(changeKey: string, listener: () => void): () => void {
  if (!changeKey) return () => {};
  ensureInitialized();
  let set = viewerListeners.get(changeKey);
  if (!set) {
    set = new Set();
    viewerListeners.set(changeKey, set);
    post({ type: "diff:ping", changeKey });
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) viewerListeners.delete(changeKey);
  };
}

export function useActiveDiffViewer(changeKey: string): ActiveDiffViewer | null {
  return useSyncExternalStore(
    (listener) => subscribeDiffViewers(changeKey, listener),
    () => getActiveDiffViewer(changeKey),
    () => null,
  );
}

export function registerDiffViewer(args: {
  instanceId: string;
  changeKey: string;
  filePath: string;
  isPopout?: boolean;
  windowId?: string;
  onSelectFile: (target: DiffFileTarget) => void;
}): () => void {
  ensureInitialized();
  const windowId = args.windowId ?? currentWindowId();
  const viewer: ActiveDiffViewer = {
    instanceId: args.instanceId,
    changeKey: args.changeKey,
    windowId,
    isPopout: args.isPopout ?? isPopoutWindowId(windowId),
    filePath: args.filePath,
  };
  localViewers.set(args.instanceId, { viewer, onSelectFile: args.onSelectFile });
  post({ type: "diff:alive", viewer });
  emitViewers(args.changeKey);

  const announceClose = () => {
    if (!localViewers.has(args.instanceId)) return;
    localViewers.delete(args.instanceId);
    post({ type: "diff:closed", instanceId: args.instanceId, changeKey: args.changeKey });
    emitViewers(args.changeKey);
  };
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", announceClose);
    window.addEventListener("beforeunload", announceClose);
  }
  return () => {
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", announceClose);
      window.removeEventListener("beforeunload", announceClose);
    }
    announceClose();
  };
}

export function notifyDiffFileChanged(instanceId: string, changeKey: string, filePath: string): void {
  const entry = localViewers.get(instanceId);
  if (!entry || entry.viewer.filePath === filePath) return;
  entry.viewer = { ...entry.viewer, filePath };
  post({ type: "diff:alive", viewer: entry.viewer });
  emitViewers(changeKey);
}

/**
 * Route a file press into an already-open diff viewer (detached OS window or right-rail tab).
 * Returns "open-new" only when no diff viewer is alive for this change anywhere.
 */
export function requestDiffFile(target: DiffFileTarget): "routed-popout" | "routed-local" | "open-new" {
  ensureInitialized();
  // 1. Detached OS window (via BroadcastChannel or Lens main's live osWindows list).
  const otherWin = findOtherWindowDiffSurface(target.changeKey);
  for (const viewer of remoteViewers.values()) {
    if (viewer.changeKey === target.changeKey && viewer.isPopout) {
      remoteViewers.set(viewer.instanceId, { ...viewer, filePath: target.filePath });
      post({ type: "diff:select-file", target });
      if (otherWin) focusTabInWindow(otherWin.windowId, otherWin.surfaceId);
      emitViewers(target.changeKey);
      return "routed-popout";
    }
  }
  if (otherWin) {
    post({ type: "diff:select-file", target });
    focusTabInWindow(otherWin.windowId, otherWin.surfaceId);
    emitViewers(target.changeKey);
    return "routed-popout";
  }

  // 2. Already mounted locally (e.g. right-rail diff tab in this window).
  let routedLocal = false;
  for (const entry of localViewers.values()) {
    if (entry.viewer.changeKey === target.changeKey) {
      entry.viewer = { ...entry.viewer, filePath: target.filePath };
      entry.onSelectFile(target);
      post({ type: "diff:alive", viewer: entry.viewer });
      routedLocal = true;
    }
  }
  if (routedLocal) {
    emitViewers(target.changeKey);
    return "routed-local";
  }

  // 3. Another non-popout remote viewer (defensive).
  for (const viewer of remoteViewers.values()) {
    if (viewer.changeKey === target.changeKey) {
      remoteViewers.set(viewer.instanceId, { ...viewer, filePath: target.filePath });
      post({ type: "diff:select-file", target });
      emitViewers(target.changeKey);
      return "routed-popout";
    }
  }

  return "open-new";
}

export type FileDirGroup = Readonly<{
  directory: string;
  files: readonly ChangeFileMeta[];
}>;

/** Group changed files by folder (sorted cleanly, matching left-rail and prev/next navigation order). */
export function groupFilesByDir(files: readonly ChangeFileMeta[]): readonly FileDirGroup[] {
  const byDir = new Map<string, ChangeFileMeta[]>();
  for (const file of files) {
    const dir = file.directory || "";
    let list = byDir.get(dir);
    if (!list) {
      list = [];
      byDir.set(dir, list);
    }
    list.push(file);
  }
  const dirs = [...byDir.keys()].sort((a, b) => a.localeCompare(b));
  return dirs.map((directory) => ({
    directory,
    files: [...byDir.get(directory)!].sort(
      (a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path),
    ),
  }));
}

export function orderedFilesByDir(files: readonly ChangeFileMeta[]): readonly ChangeFileMeta[] {
  return groupFilesByDir(files).flatMap((group) => group.files);
}

/** Tests only: install a custom BroadcastChannel factory (e.g. in-memory two-window bus). */
export function setDiffBridgeChannelFactoryForTests(
  factory: (() => DiffBridgeChannel | null) | null,
): void {
  resetChangeDiffBridgeForTests();
  channelFactory = factory;
}

/** Tests only: clear all module state and close any open channel. */
export function resetChangeDiffBridgeForTests(): void {
  sharedChannel?.removeEventListener("message", handleMessage);
  sharedChannel?.close();
  sharedChannel = null;
  if (typeof window !== "undefined") {
    window.removeEventListener("storage", handleStorageEvent);
  }
  unsubOsWindows?.();
  unsubOsWindows = null;
  initialized = false;
  localViewers.clear();
  remoteViewers.clear();
  viewerListeners.clear();
  viewerSnapshotCache.clear();
  viewedCache.clear();
  viewedListeners.clear();
  channelFactory = null;
}
