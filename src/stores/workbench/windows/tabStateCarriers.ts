/**
 * (shared window handling, d70175f57): "moving a tab moves its state",
 * across OS windows too.
 *
 * Inside one window a tab keeps its surface id when it moves, so everything keyed by that
 * id (drafts, queues, scroll, surface state) simply comes along. Another OS window is
 * another renderer: the tab arrives there as data. Each piece of per-tab state that lives
 * in renderer memory registers a carrier here; when a tab leaves, every carrier exports
 * its part as plain JSON, the destination imports it, and once the destination has taken
 * the tab the source releases its copy (so the state lives in exactly one window).
 *
 * This module depends on nothing but types, so the state's owners (the draft registry,
 * the session runtime, the layout store, plugins) can register without import cycles.
 */
import type { SurfaceInstance } from "@/ui/workbench/protocol/tiling";

export type TabStateImportOptions = {
  /** True when the transferred tab landed on an already-existing surface in the destination window. */
  merge?: boolean;
};

export type TabStateCarrier = {
  /** Stable id; the key of this carrier's part in a transfer. */
  readonly id: string;
  /** This tab's state as plain JSON, or undefined when there is none. */
  export(surface: SurfaceInstance): unknown;
  /** Take a part exported by the same carrier in another window. */
  import(surface: SurfaceInstance, value: unknown, options?: TabStateImportOptions): void;
  /** The tab has left this window: drop this window's copy. */
  release(surface: SurfaceInstance): void;
};

const carriers = new Map<string, TabStateCarrier>();

// a new pop-out takes its first tabs as soon as its renderer boots, before a
// plugin's carrier (the Nexus drafts) has registered. Parts with no carrier yet wait
// here, bounded in time and size, and go to the carrier when it registers.
const PENDING_TTL_MS = 60_000;
const MAX_PENDING = 64;
type PendingPart = {
  surface: SurfaceInstance;
  value: unknown;
  options?: TabStateImportOptions;
  at: number;
};
const pending = new Map<string, PendingPart[]>();

function takePending(id: string): PendingPart[] {
  const parts = pending.get(id) ?? [];
  pending.delete(id);
  const now = Date.now();
  return parts.filter((part) => now - part.at <= PENDING_TTL_MS);
}

/** Register a carrier; the returned function unregisters exactly this one. */
export function registerTabStateCarrier(carrier: TabStateCarrier): () => void {
  carriers.set(carrier.id, carrier);
  for (const part of takePending(carrier.id)) {
    try {
      if (part.options) carrier.import(part.surface, part.value, part.options);
      else carrier.import(part.surface, part.value);
    } catch {
      // An unreadable part is dropped; the tab itself has arrived.
    }
  }
  return () => {
    if (carriers.get(carrier.id) === carrier) carriers.delete(carrier.id);
  };
}

function plainJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    const text = JSON.stringify(value);
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Every carrier's part for `surface`, as plain JSON. A carrier that throws carries nothing. */
export function exportTabState(surface: SurfaceInstance): Record<string, unknown> {
  const state: Record<string, unknown> = {};
  for (const carrier of carriers.values()) {
    try {
      const value = plainJson(carrier.export(surface));
      if (value !== undefined && value !== null) state[carrier.id] = value;
    } catch {
      // This part stays behind; the tab still moves.
    }
  }
  return state;
}

/** Give each carrier its own part of an arriving tab's state. */
export function importTabState(
  surface: SurfaceInstance,
  state: Record<string, unknown> | undefined,
  options?: TabStateImportOptions,
): void {
  if (!state) return;
  for (const [id, value] of Object.entries(state)) {
    const carrier = carriers.get(id);
    if (!carrier) {
      const parts = pending.get(id) ?? [];
      if (parts.length < MAX_PENDING) {
        pending.set(id, [...parts, { surface, value, options, at: Date.now() }]);
      }
      continue;
    }
    try {
      if (options) carrier.import(surface, value, options);
      else carrier.import(surface, value);
    } catch {
      // An unreadable part is dropped; the tab itself has arrived.
    }
  }
}

/** The tab now lives in another window: every carrier drops this window's copy. */
export function releaseTabState(surface: SurfaceInstance): void {
  for (const carrier of carriers.values()) {
    try {
      carrier.release(surface);
    } catch {
      // Best effort.
    }
  }
}

/** Tests only. */
export function resetPendingTabStateForTests(): void {
  pending.clear();
}

/** Tests only. */
export function registeredTabStateCarrierIds(): string[] {
  return [...carriers.keys()];
}
