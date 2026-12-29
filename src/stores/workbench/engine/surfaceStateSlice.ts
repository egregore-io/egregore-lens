import { createStore, type StoreApi } from "zustand/vanilla";

import {
  cloneAndValidateSurfaceState,
  type JsonObject,
  type SurfaceInstanceStateDefinition,
} from "@/ui/workbench/contracts/surfaceInstanceState";
import {
  surfaceDefinitionKey,
  type SurfaceInstance,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import { setSurfaceActiveFilePath } from "@/ui/workbench/wholeScreen/eligibility";

function syncFilesActivePath(
  surfaceId: string,
  surfaceKey: string,
  snapshot: JsonObject | null,
): void {
  if (surfaceKey !== "native:files") return;
  const activePath =
    snapshot && typeof snapshot.activePath === "string" ? snapshot.activePath : null;
  setSurfaceActiveFilePath(surfaceId, activePath);
}

function syncCurrentFilesActivePath(
  records: Record<string, SurfaceStateRecord>,
  surfaceId: string,
  fallbackSurfaceKey: string,
): void {
  const live = records[surfaceId];
  if (live) {
    syncFilesActivePath(surfaceId, live.surfaceKey, live.snapshot);
  } else {
    syncFilesActivePath(surfaceId, fallbackSurfaceKey, null);
  }
}

export const SURFACE_STATE_STORAGE_KEY = "egregore-lens.surface-instance-state.v1";

/** Singleton right-drawer surface definition keys whose state persists across
 * remounts, tab closes/reopens, and Lens restarts. */
export const PERSISTED_SINGLETON_SURFACE_KEYS: ReadonlySet<string> = new Set([
  "native:browser",
  "native:files",
  "native:mockups",
]);

/** Multi-instance surface definition keys whose state persists per open pane
 * (`byId` only, never `byKey`) across Lens restarts without leaking to newly
 * opened sibling panes. */
export const PERSISTED_INSTANCE_SURFACE_KEYS: ReadonlySet<string> = new Set([
  "extension:lens.projects:projects-dashboard",
  "extension:lens.projects:project-document",
]);

export type SurfaceStateRecord = {
  definition: SurfaceInstanceStateDefinition | null;
  initial: JsonObject;
  snapshot: JsonObject;
  surfaceKey: string;
};

export type SurfaceStateDefinitionResolver = (
  surface: SurfaceInstance,
) => SurfaceInstanceStateDefinition | null;

type PersistedSurfaceStateEnvelope = {
  schemaVersion: 1;
  byId: Record<string, JsonObject>;
  byKey: Record<string, JsonObject>;
};

export type SurfaceStateStoreState = {
  layout: WorkbenchLayoutState | null;
  records: Record<string, SurfaceStateRecord>;
  /** Last-known snapshots for persisted singleton surfaces (keyed by surfaceKey). */
  retainedByKey: Record<string, JsonObject>;
  /** Pending persisted snapshots loaded from storage before initial reconcile. */
  hydratedById: Record<string, JsonObject>;
  reconcile(
    layout: WorkbenchLayoutState,
    resolve: SurfaceStateDefinitionResolver,
  ): void;
  patch(surfaceId: string, patch: JsonObject): void;
  reset(surfaceId: string): void;
  /** Adopt a checked native transfer without changing registered reset defaults. */
  hydrate(surfaceId: string, snapshot: JsonObject): void;
  /** Load persisted snapshots from JSON (e.g. localStorage on boot). */
  loadPersistedSnapshots(raw: string | null): void;
  /** Serialize current persisted snapshots for storage. */
  serializePersistedSnapshots(): string;
};

export type SurfaceStateStore = StoreApi<SurfaceStateStoreState>;

function disposeRecord(surfaceId: string, record: SurfaceStateRecord): void {
  try {
    record.definition?.dispose?.(record.snapshot);
  } catch (error) {
    console.error(
      `[lens:surface-state] surface state dispose failed for ${surfaceId}`,
      error,
    );
  }
}

const SENSITIVE_URL_PARAM_EXACT = new Set([
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "auth",
  "authorization",
  "key",
  "api_key",
  "apikey",
  "secret",
  "password",
  "passwd",
  "pwd",
  "code",
  "sig",
  "signature",
  "session",
  "session_id",
  "jwt",
  "bearer",
  "cookie",
  "credential",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
]);

function isSensitiveUrlParamName(name: string): boolean {
  const lower = name.toLowerCase();
  if (SENSITIVE_URL_PARAM_EXACT.has(lower)) return true;
  return (
    lower.endsWith("_token") ||
    lower.endsWith("_key") ||
    lower.endsWith("_secret") ||
    lower.endsWith("_sig") ||
    lower.endsWith("_signature")
  );
}

/** Strip URL userinfo and sensitive query/hash parameters before persisting to localStorage. */
export function sanitizePersistedBrowserUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return rawUrl;
    parsed.username = "";
    parsed.password = "";
    const keysToDelete: string[] = [];
    for (const [key] of parsed.searchParams) {
      if (isSensitiveUrlParamName(key)) keysToDelete.push(key);
    }
    for (const key of keysToDelete) {
      parsed.searchParams.delete(key);
    }
    if (parsed.hash && parsed.hash.length > 1) {
      const rawHash = parsed.hash.slice(1);
      const hashParams = new URLSearchParams(rawHash);
      let hasSensitiveHash = false;
      for (const [key] of hashParams) {
        if (isSensitiveUrlParamName(key)) {
          hasSensitiveHash = true;
          break;
        }
      }
      if (hasSensitiveHash) {
        for (const [key] of [...hashParams.entries()]) {
          if (isSensitiveUrlParamName(key)) hashParams.delete(key);
        }
        const remaining = hashParams.toString();
        parsed.hash = remaining ? `#${remaining}` : "";
      }
    }
    return parsed.href;
  } catch {
    return rawUrl;
  }
}

function sanitizeBrowserSnapshotForPersistence(snapshot: JsonObject): JsonObject {
  if (!Array.isArray(snapshot.tabs)) return snapshot;
  const idRemap = new Map<string, string>();
  const sanitizedTabs = snapshot.tabs.map((rawTab) => {
    if (!rawTab || typeof rawTab !== "object" || Array.isArray(rawTab)) return rawTab;
    const tab = rawTab as Record<string, unknown>;
    const source = tab.source;
    if (!source || typeof source !== "object" || Array.isArray(source)) return rawTab;
    const srcObj = source as Record<string, unknown>;
    if (srcObj.kind !== "url" || typeof srcObj.url !== "string") return rawTab;
    const cleanUrl = sanitizePersistedBrowserUrl(srcObj.url);
    if (cleanUrl === srcObj.url) return rawTab;
    let nextId = tab.id;
    if (typeof tab.id === "string" && tab.id.startsWith("url:")) {
      const suffixMatch = /(#\d+)$/.exec(tab.id);
      const suffix = suffixMatch ? suffixMatch[1] : "";
      const candidateId = `url:${cleanUrl}${suffix}`;
      idRemap.set(tab.id, candidateId);
      nextId = candidateId;
    }
    return {
      ...tab,
      id: nextId,
      source: { ...srcObj, url: cleanUrl },
    };
  });
  const nextActiveTabId =
    typeof snapshot.activeTabId === "string"
      ? (idRemap.get(snapshot.activeTabId) ?? snapshot.activeTabId)
      : snapshot.activeTabId;
  let nextScrollByTabId = snapshot.scrollByTabId;
  if (
    nextScrollByTabId &&
    typeof nextScrollByTabId === "object" &&
    !Array.isArray(nextScrollByTabId) &&
    idRemap.size > 0
  ) {
    const remapped: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(nextScrollByTabId as Record<string, unknown>)) {
      remapped[idRemap.get(k) ?? k] = v;
    }
    nextScrollByTabId = remapped as JsonObject;
  }
  return {
    ...snapshot,
    tabs: sanitizedTabs,
    activeTabId: nextActiveTabId,
    ...(nextScrollByTabId !== undefined ? { scrollByTabId: nextScrollByTabId } : {}),
  } as JsonObject;
}

function sanitizeSnapshotForPersistence(surfaceKey: string, snapshot: JsonObject): JsonObject {
  if (surfaceKey === "native:browser") {
    return sanitizeBrowserSnapshotForPersistence(snapshot);
  }
  return snapshot;
}

function safeCloneJsonObject(value: unknown): JsonObject | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  try {
    return cloneAndValidateSurfaceState(value as JsonObject);
  } catch {
    return null;
  }
}

export function createSurfaceStateStore(): SurfaceStateStore {
  return createStore<SurfaceStateStoreState>((set, get) => ({
    layout: null,
    records: {},
    retainedByKey: {},
    hydratedById: {},

    reconcile(layout, resolve) {
      const state = get();
      const current = state.records;
      const next = { ...current };
      const nextRetainedByKey = { ...state.retainedByKey };
      const nextHydratedById = { ...state.hydratedById };
      const provisionalIds: string[] = [];
      const pendingFilesSync: Array<[string, string]> = [];
      let changed = false;

      // Validate every prospective record before disposing or publishing
      // anything. A bad initializer therefore leaves the entire registry
      // unchanged, including records that the same layout would remove.
      try {
        for (const surface of Object.values(layout.surfaces)) {
          if (current[surface.id]) continue;
          const definition = resolve(surface);
          const surfaceKey = surfaceDefinitionKey(surface);
          const initial = cloneAndValidateSurfaceState(
            definition?.create({
              surface,
              regionId: surface.regionAffinity,
            }) ?? {},
          );
          let snapshot = initial;
          const hasExistingOfSameKey = Object.values(next).some(
            (record) => record.surfaceKey === surfaceKey,
          );
          const persisted =
            nextHydratedById[surface.id] ??
            (PERSISTED_SINGLETON_SURFACE_KEYS.has(surfaceKey) && !hasExistingOfSameKey
              ? nextRetainedByKey[surfaceKey]
              : undefined);
          if (persisted) {
            const merged = safeCloneJsonObject({ ...initial, ...persisted });
            if (merged) snapshot = merged;
            delete nextHydratedById[surface.id];
          }
          next[surface.id] = {
            definition,
            initial,
            snapshot,
            surfaceKey,
          };
          pendingFilesSync.push([surface.id, surfaceKey]);
          if (PERSISTED_SINGLETON_SURFACE_KEYS.has(surfaceKey) && !hasExistingOfSameKey) {
            nextRetainedByKey[surfaceKey] = snapshot;
          }
          provisionalIds.push(surface.id);
          changed = true;
        }
      } catch (error) {
        for (const surfaceId of provisionalIds) {
          disposeRecord(surfaceId, next[surfaceId]!);
        }
        throw error;
      }

      const removed = Object.keys(current).filter(
        (surfaceId) => layout.surfaces[surfaceId] === undefined,
      );
      const removedRecords: Array<[string, SurfaceStateRecord]> = [];
      for (const surfaceId of removed) {
        const record = current[surfaceId]!;
        if (PERSISTED_SINGLETON_SURFACE_KEYS.has(record.surfaceKey)) {
          nextRetainedByKey[record.surfaceKey] = record.snapshot;
        }
        removedRecords.push([surfaceId, record]);
        pendingFilesSync.push([surfaceId, record.surfaceKey]);
        delete next[surfaceId];
        changed = true;
      }

      // Publish the reconciled layout and records atomically BEFORE running
      // disposal callbacks or notifying external-store listeners (such as
      // active file-path eligibility), so no subscriber can ever observe a
      // half-reconciled store or overwrite a re-entrant reconcile.
      if (changed || state.layout !== layout) {
        set({
          layout,
          records: changed ? next : current,
          retainedByKey: nextRetainedByKey,
          hydratedById: nextHydratedById,
        });
      }

      for (const [surfaceId, record] of removedRecords) {
        disposeRecord(surfaceId, record);
      }
      // Read get().records per entry so a file-path listener triggered for one
      // surface that re-entrantly patches or removes a later surface is never
      // overwritten by a stale records reference captured before the loop.
      for (const [surfaceId, surfaceKey] of pendingFilesSync) {
        syncCurrentFilesActivePath(get().records, surfaceId, surfaceKey);
      }
    },

    patch(surfaceId, patch) {
      const state = get();
      const current = state.records;
      const record = current[surfaceId];
      if (!record) {
        throw new Error(`Missing reconciled surface state: ${surfaceId}`);
      }
      const checkedPatch = cloneAndValidateSurfaceState(patch);
      const snapshot = cloneAndValidateSurfaceState({
        ...record.snapshot,
        ...checkedPatch,
      });
      const nextRetainedByKey = PERSISTED_SINGLETON_SURFACE_KEYS.has(record.surfaceKey)
        ? { ...state.retainedByKey, [record.surfaceKey]: snapshot }
        : state.retainedByKey;
      set({
        records: {
          ...current,
          [surfaceId]: { ...record, snapshot },
        },
        retainedByKey: nextRetainedByKey,
      });
      syncCurrentFilesActivePath(get().records, surfaceId, record.surfaceKey);
    },

    reset(surfaceId) {
      const state = get();
      const current = state.records;
      const record = current[surfaceId];
      if (!record) {
        throw new Error(`Missing reconciled surface state: ${surfaceId}`);
      }
      if (record.snapshot === record.initial) return;
      const nextRetainedByKey = PERSISTED_SINGLETON_SURFACE_KEYS.has(record.surfaceKey)
        ? { ...state.retainedByKey, [record.surfaceKey]: record.initial }
        : state.retainedByKey;
      set({
        records: {
          ...current,
          [surfaceId]: { ...record, snapshot: record.initial },
        },
        retainedByKey: nextRetainedByKey,
      });
      syncCurrentFilesActivePath(get().records, surfaceId, record.surfaceKey);
    },

    hydrate(surfaceId, value) {
      const state = get();
      const current = state.records;
      const record = current[surfaceId];
      if (!record) throw new Error(`Missing reconciled surface state: ${surfaceId}`);
      const snapshot = cloneAndValidateSurfaceState(value);
      const nextRetainedByKey = PERSISTED_SINGLETON_SURFACE_KEYS.has(record.surfaceKey)
        ? { ...state.retainedByKey, [record.surfaceKey]: snapshot }
        : state.retainedByKey;
      set({
        records: { ...current, [surfaceId]: { ...record, snapshot } },
        retainedByKey: nextRetainedByKey,
      });
      syncCurrentFilesActivePath(get().records, surfaceId, record.surfaceKey);
    },

    loadPersistedSnapshots(raw) {
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw) as Partial<PersistedSurfaceStateEnvelope>;
        if (!parsed || typeof parsed !== "object" || parsed.schemaVersion !== 1) return;
        const byId: Record<string, JsonObject> = {};
        if (parsed.byId && typeof parsed.byId === "object") {
          for (const [id, value] of Object.entries(parsed.byId)) {
            const checked = safeCloneJsonObject(value);
            if (checked) byId[id] = checked;
          }
        }
        const byKey: Record<string, JsonObject> = {};
        if (parsed.byKey && typeof parsed.byKey === "object") {
          for (const [key, value] of Object.entries(parsed.byKey)) {
            if (!PERSISTED_SINGLETON_SURFACE_KEYS.has(key)) continue;
            const checked = safeCloneJsonObject(value);
            if (checked) byKey[key] = checked;
          }
        }
        const state = get();
        const nextRecords = { ...state.records };
        let recordsChanged = false;
        for (const [surfaceId, record] of Object.entries(state.records)) {
          const persisted =
            byId[surfaceId] ??
            (PERSISTED_SINGLETON_SURFACE_KEYS.has(record.surfaceKey)
              ? byKey[record.surfaceKey]
              : undefined);
          if (!persisted) continue;
          const merged = safeCloneJsonObject({ ...record.initial, ...persisted });
          if (merged) {
            nextRecords[surfaceId] = { ...record, snapshot: merged };
            recordsChanged = true;
          }
        }
        set({
          records: recordsChanged ? nextRecords : state.records,
          hydratedById: { ...state.hydratedById, ...byId },
          retainedByKey: { ...state.retainedByKey, ...byKey },
        });
      } catch {
        // Ignore corrupt persisted surface state.
      }
    },

    serializePersistedSnapshots() {
      const state = get();
      const byId: Record<string, JsonObject> = {};
      const byKey: Record<string, JsonObject> = {};
      for (const [key, snap] of Object.entries(state.retainedByKey)) {
        if (!PERSISTED_SINGLETON_SURFACE_KEYS.has(key)) continue;
        byKey[key] = sanitizeSnapshotForPersistence(key, snap);
      }
      for (const [surfaceId, record] of Object.entries(state.records)) {
        const isSingleton = PERSISTED_SINGLETON_SURFACE_KEYS.has(record.surfaceKey);
        const isInstance = PERSISTED_INSTANCE_SURFACE_KEYS.has(record.surfaceKey);
        if (!isSingleton && !isInstance) continue;
        const clean = sanitizeSnapshotForPersistence(record.surfaceKey, record.snapshot);
        byId[surfaceId] = clean;
        if (isSingleton) {
          byKey[record.surfaceKey] = clean;
        }
      }
      const envelope: PersistedSurfaceStateEnvelope = {
        schemaVersion: 1,
        byId,
        byKey,
      };
      return JSON.stringify(envelope);
    },
  }));
}
