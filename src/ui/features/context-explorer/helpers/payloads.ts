import type { ContextSnapshot } from "@/lib/types";
import type { WireRequestSnapshot } from "./types";

export function escapeJsonString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

export function normalizeWireRequest(
  value: unknown,
): WireRequestSnapshot | null {
  if (!value || typeof value !== "object") return null;
  return value as WireRequestSnapshot;
}

export function buildTraditionalSnapshotPayload(
  snapshot: ContextSnapshot | null,
): unknown {
  if (!snapshot) return null;
  return {
    episode: snapshot.episode,
    provider: snapshot.provider ?? null,
    usage: snapshot.usage ?? null,
    messages: snapshot.messages ?? [],
    active: snapshot.active ?? null,
    history: snapshot.history ?? [],
    scaffolds: snapshot.scaffolds ?? [],
  };
}
