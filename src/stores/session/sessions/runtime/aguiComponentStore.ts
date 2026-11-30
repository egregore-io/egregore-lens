import { useCallback, useSyncExternalStore } from "react";
import type { ComponentDTO } from "@/runtime/agui/types";

export const MAX_AGUI_COMPONENTS = 500;

// Live ComponentDTOs (`lens.component` CUSTOM events) keyed by `pact_id`, which equals the id of
// the message that emitted them. PACT-committed messages do NOT carry components, so the AG-UI
// reader stashes them here and the turn renderer looks them up by message id. pact_ids are
// globally unique (hex node ids), so a flat map is collision-free across sessions.
const components = new Map<string, ComponentDTO>();
const sessionByPactId = new Map<string, string>();
const mountedRefs = new Map<string, number>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function isMounted(pactId: string): boolean {
  return (mountedRefs.get(pactId) ?? 0) > 0;
}

function pruneUnmountedComponents(): void {
  if (components.size <= MAX_AGUI_COMPONENTS) return;
  for (const pactId of components.keys()) {
    if (components.size <= MAX_AGUI_COMPONENTS) break;
    if (isMounted(pactId)) continue;
    components.delete(pactId);
    sessionByPactId.delete(pactId);
  }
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
  pruneUnmountedComponents();
  emit();
}

export function clearAguiComponentsForSession(sessionId: string): void {
  if (!sessionId) return;
  let removed = false;
  for (const [pactId, owner] of sessionByPactId.entries()) {
    if (owner !== sessionId) continue;
    if (isMounted(pactId)) continue;
    sessionByPactId.delete(pactId);
    if (components.delete(pactId)) removed = true;
  }
  if (removed) emit();
}

export function resetAguiComponentsForTests(): void {
  components.clear();
  sessionByPactId.clear();
  mountedRefs.clear();
  emit();
}

export function getAguiComponent(messageId: string): ComponentDTO | undefined {
  return components.get(messageId);
}

// Subscribe a turn row to the live component (if any) for its message id.
// Active subscribers pin their messageId against LRU/session eviction so
// background traffic from another session never deletes a displayed card.
export function useAguiComponent(messageId: string): ComponentDTO | undefined {
  const subscribeForMessage = useCallback(
    (callback: () => void) => {
      listeners.add(callback);
      if (messageId) {
        mountedRefs.set(messageId, (mountedRefs.get(messageId) ?? 0) + 1);
      }
      return () => {
        listeners.delete(callback);
        if (messageId) {
          const next = (mountedRefs.get(messageId) ?? 0) - 1;
          if (next <= 0) {
            mountedRefs.delete(messageId);
            pruneUnmountedComponents();
          } else {
            mountedRefs.set(messageId, next);
          }
        }
      };
    },
    [messageId],
  );
  const read = () => components.get(messageId);
  return useSyncExternalStore(subscribeForMessage, read, read);
}
