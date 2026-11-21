// Test-only fake of the Lens backend behind `window.lensElectron`, for the
// action-item commands. It mirrors lens/domains/projects/action_items.py: a
// write commits, then emit_change sends `action_items_changed` as an AG-UI
// CUSTOM frame on the global `agui` channel, then the command returns. Like
// the backend, an update stamps its own `updatedAt` (and `completedAt` when
// the status becomes done), so an echo of a client save never equals what the
// client sent byte for byte. Reads can be held to stage stale or late results.
import type { LensActionItemsRuntime } from "../../LensRuntimeContract";
import * as domain from "../../implementations/tauriDomains";
import type { PersistedActionItem } from "../../implementations/tauriDomains";

type Handler = (payload: unknown) => void;

/**
 * The real `actionItems` runtime bindings (every verb, tracks included), so a
 * test runtime routes through the real domain functions to the fake backend
 * behind `window.lensElectron`.
 */
export function domainActionItemsRuntime(): LensActionItemsRuntime {
  return {
    list: domain.listActionItems,
    create: domain.createActionItem,
    update: domain.updateActionItem,
    delete: domain.deleteActionItem,
    listTracks: domain.listActionTracks,
    createTrack: domain.createActionTrack,
    updateTrack: domain.updateActionTrack,
    reorderTracks: domain.reorderActionTracks,
    deleteTrack: domain.deleteActionTrack,
  };
}

export type FakeActionItemsBackend = ReturnType<typeof createFakeActionItemsBackend>;

export function createFakeActionItemsBackend() {
  const channels = new Map<string, Set<Handler>>();
  const table = new Map<string, PersistedActionItem>();
  const state = {
    listCalls: 0,
    updateCalls: [] as Array<{ id: string; patch: Record<string, unknown> }>,
    hold: false,
    held: [] as Array<() => void>,
    clock: 1_000_000,
    /** When set, projects.action_items_list rejects with it (backend offline). */
    failList: null as Error | null,
  };

  function clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }

  function emitFrame(name: string, value: Record<string, unknown>) {
    const frame = `data: ${JSON.stringify({ type: "CUSTOM", name, value })}\n\n`;
    for (const handler of channels.get("agui") ?? []) handler(frame);
  }

  async function invoke(command: string, args: Record<string, unknown>) {
    switch (command) {
      case "projects.action_items_list": {
        state.listCalls += 1;
        if (state.failList) throw state.failList;
        const items = [...table.values()]
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map(clone);
        if (state.hold) await new Promise<void>((resolve) => state.held.push(resolve));
        return { items };
      }
      case "projects.action_item_create": {
        const item = clone(args.item as PersistedActionItem);
        table.set(item.id, item);
        emitFrame("action_items_changed", { id: item.id, created: true });
        return clone(item);
      }
      case "projects.action_item_update": {
        const id = String(args.id);
        const previous = table.get(id);
        if (!previous) throw new Error(`action item not found: ${id}`);
        const patch = { ...(args.patch as Record<string, unknown>) };
        state.updateCalls.push({ id, patch: clone(patch) });
        state.clock += 1000;
        patch.updatedAt = state.clock;
        if (patch.status === "done" && !patch.completedAt) patch.completedAt = state.clock;
        const item = { ...previous, ...patch, id } as PersistedActionItem;
        table.set(id, item);
        emitFrame("action_items_changed", { id, updated: true });
        return clone(item);
      }
      case "projects.action_item_delete": {
        const id = String(args.id);
        table.delete(id);
        emitFrame("action_items_changed", { id, deleted: true });
        return true;
      }
      default:
        throw new Error(`unexpected command ${command}`);
    }
  }

  return {
    channels,
    table,
    state,
    emitFrame,
    install() {
      window.lensElectron = {
        invoke: (command: string, args?: Record<string, unknown>) =>
          invoke(command, args ?? {}),
        on: (event: string, handler: Handler) => {
          const set = channels.get(event) ?? new Set<Handler>();
          set.add(handler);
          channels.set(event, set);
          return () => set.delete(handler);
        },
      } as unknown as NonNullable<Window["lensElectron"]>;
    },
    releaseHeld(count = Number.POSITIVE_INFINITY) {
      for (const resolve of state.held.splice(0, count)) resolve();
    },
    reset() {
      channels.clear();
      table.clear();
      state.listCalls = 0;
      state.updateCalls = [];
      state.hold = false;
      state.held = [];
      state.clock = 1_000_000;
      state.failList = null;
    },
  };
}
