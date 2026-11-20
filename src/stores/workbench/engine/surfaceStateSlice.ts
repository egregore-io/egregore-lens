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

export type SurfaceStateRecord = {
  definition: SurfaceInstanceStateDefinition | null;
  initial: JsonObject;
  snapshot: JsonObject;
  surfaceKey: string;
};

export type SurfaceStateDefinitionResolver = (
  surface: SurfaceInstance,
) => SurfaceInstanceStateDefinition | null;

export type SurfaceStateStoreState = {
  records: Record<string, SurfaceStateRecord>;
  reconcile(
    layout: WorkbenchLayoutState,
    resolve: SurfaceStateDefinitionResolver,
  ): void;
  patch(surfaceId: string, patch: JsonObject): void;
  reset(surfaceId: string): void;
  /** Adopt a checked native transfer without changing registered reset defaults. */
  hydrate(surfaceId: string, snapshot: JsonObject): void;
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

export function createSurfaceStateStore(): SurfaceStateStore {
  return createStore<SurfaceStateStoreState>((set, get) => ({
    records: {},

    reconcile(layout, resolve) {
      const current = get().records;
      const next = { ...current };
      const provisionalIds: string[] = [];
      let changed = false;

      // Validate every prospective record before disposing or publishing
      // anything. A bad initializer therefore leaves the entire registry
      // unchanged, including records that the same layout would remove.
      try {
        for (const surface of Object.values(layout.surfaces)) {
          if (current[surface.id]) continue;
          const definition = resolve(surface);
          const initial = cloneAndValidateSurfaceState(
            definition?.create({
              surface,
              regionId: surface.regionAffinity,
            }) ?? {},
          );
          next[surface.id] = {
            definition,
            initial,
            snapshot: initial,
            surfaceKey: surfaceDefinitionKey(surface),
          };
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
      for (const surfaceId of removed) {
        const record = current[surfaceId]!;
        disposeRecord(surfaceId, record);
        delete next[surfaceId];
        changed = true;
      }

      if (changed) set({ records: next });
    },

    patch(surfaceId, patch) {
      const current = get().records;
      const record = current[surfaceId];
      if (!record) {
        throw new Error(`Missing reconciled surface state: ${surfaceId}`);
      }
      const checkedPatch = cloneAndValidateSurfaceState(patch);
      const snapshot = cloneAndValidateSurfaceState({
        ...record.snapshot,
        ...checkedPatch,
      });
      set({
        records: {
          ...current,
          [surfaceId]: { ...record, snapshot },
        },
      });
    },

    reset(surfaceId) {
      const current = get().records;
      const record = current[surfaceId];
      if (!record) {
        throw new Error(`Missing reconciled surface state: ${surfaceId}`);
      }
      if (record.snapshot === record.initial) return;
      set({
        records: {
          ...current,
          [surfaceId]: { ...record, snapshot: record.initial },
        },
      });
    },

    hydrate(surfaceId, value) {
      const current = get().records;
      const record = current[surfaceId];
      if (!record) throw new Error(`Missing reconciled surface state: ${surfaceId}`);
      const snapshot = cloneAndValidateSurfaceState(value);
      set({ records: { ...current, [surfaceId]: { ...record, snapshot } } });
    },
  }));
}
