import { useSyncExternalStore } from "react";
import type { ComponentDTO } from "@/runtime/agui/types";

export const MAX_AGUI_COMPONENTS = 500;

// Live ComponentDTOs (`lens.component` CUSTOM events) keyed by `pact_id`, which equals the id of
// the message that emitted them. PACT-committed messages do NOT carry components, so the AG-UI
// reader stashes them here and the turn renderer looks them up by message id. pact_ids are
// globally unique (hex node ids), so a flat map is collision-free across sessions.
const components = new Map<string, ComponentDTO>();
const sessionByPactId = new Map<string, string>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function addAguiComponent(
  dto: ComponentDTO | null | undefined,
  sessionId?: string | null,
): void {
  if (!dto || typeof dto.pact_id !== "string" || !dto.pact_id) return;
  const pactId = dto.pact_id;
  // Refresh LRU insertion order.
  components.delete(pactId);
  components.set(pactId, dto);
  if (sessionId) {
    sessionByPactId.set(pactId, sessionId);
  }
  while (components.size > MAX_AGUI_COMPONENTS) {
    const oldest = components.keys().next().value;
    if (oldest === undefined) break;
    components.delete(oldest);
    sessionByPactId.delete(oldest);
  }
  emit();
}

export function clearAguiComponentsForSession(sessionId: string): void {
  if (!sessionId) return;
  let removed = false;
  for (const [pactId, owner] of sessionByPactId.entries()) {
    if (owner !== sessionId) continue;
    sessionByPactId.delete(pactId);
    if (components.delete(pactId)) removed = true;
  }
  if (removed) emit();
}

export function resetAguiComponentsForTests(): void {
  components.clear();
  sessionByPactId.clear();
  emit();
}

export function getAguiComponent(messageId: string): ComponentDTO | undefined {
  return components.get(messageId);
}

function subscribe(callback: () => void): () => void {
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}

// Subscribe a turn row to the live component (if any) for its message id.
export function useAguiComponent(messageId: string): ComponentDTO | undefined {
  const read = () => components.get(messageId);
  return useSyncExternalStore(subscribe, read, read);
}
