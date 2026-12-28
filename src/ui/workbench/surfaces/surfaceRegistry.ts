import type { SurfaceKind } from "@/ui/workbench/protocol";
import type { SurfaceContribution } from "./types";

// Process-wide registry of surface contributions, keyed by surface kind. Mirrors
// the workbench view registry pattern. Extensions register through the same API.
const registry = new Map<SurfaceKind, SurfaceContribution>();
const listenersByKind = new Map<SurfaceKind, Set<() => void>>();
const anyListeners = new Set<() => void>();

function notifyKind(kind: SurfaceKind): void {
  const listeners = listenersByKind.get(kind);
  if (listeners) {
    for (const listener of [...listeners]) {
      listener();
    }
  }
  for (const listener of [...anyListeners]) {
    listener();
  }
}

export function registerSurface(contribution: SurfaceContribution): void {
  if (registry.get(contribution.kind) === contribution) return;
  registry.set(contribution.kind, contribution);
  notifyKind(contribution.kind);
}

export function unregisterSurface(kind: SurfaceKind): void {
  if (!registry.delete(kind)) return;
  notifyKind(kind);
}

export function subscribeSurfaceContribution(
  kind: SurfaceKind,
  listener: () => void,
): () => void {
  let set = listenersByKind.get(kind);
  if (!set) {
    set = new Set();
    listenersByKind.set(kind, set);
  }
  set.add(listener);
  return () => {
    const current = listenersByKind.get(kind);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersByKind.delete(kind);
    }
  };
}

export function subscribeSurfaceRegistry(listener: () => void): () => void {
  anyListeners.add(listener);
  return () => {
    anyListeners.delete(listener);
  };
}

export function getSurfaceContribution(
  kind: SurfaceKind,
): SurfaceContribution | null {
  return registry.get(kind) ?? null;
}

export function listSurfaceContributions(): SurfaceContribution[] {
  return Array.from(registry.values());
}

export function hasSurfaceContribution(kind: SurfaceKind): boolean {
  return registry.has(kind);
}
