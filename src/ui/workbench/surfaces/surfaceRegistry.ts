import type { SurfaceKind } from "@/ui/workbench/protocol";
import type { SurfaceContribution } from "./types";

// Process-wide registry of surface contributions, keyed by surface kind. Mirrors
// the workbench view registry pattern. Extensions register through the same API.
const registry = new Map<SurfaceKind, SurfaceContribution>();

export function registerSurface(contribution: SurfaceContribution): void {
  registry.set(contribution.kind, contribution);
}

export function unregisterSurface(kind: SurfaceKind): void {
  registry.delete(kind);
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
