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
const pinnedSessions = new Map<string, number>();
const pendingDeletes = new Set<string>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function isMounted(pactId: string): boolean {
  return (mountedRefs.get(pactId) ?? 0) > 0;
}

function isProtectedFromPressure(pactId: string): boolean {
  if (isMounted(pactId)) return true;
  const owner = sessionByPactId.get(pactId);
  return owner !== undefined && (pinnedSessions.get(owner) ?? 0) > 0;
}

function pruneUnmountedComponents(): void {
  if (components.size <= MAX_AGUI_COMPONENTS) return;
  for (const pactId of components.keys()) {
    if (components.size <= MAX_AGUI_COMPONENTS) break;
    if (isProtectedFromPressure(pactId)) continue;
    components.delete(pactId);
    sessionByPactId.delete(pactId);
    pendingDeletes.delete(pactId);
  }
}

export function pinAguiSession(sessionId: string | null | undefined): () => void {
  if (!sessionId) return () => {};
  pinnedSessions.set(sessionId, (pinnedSessions.get(sessionId) ?? 0) + 1);
  return () => {
    const next = (pinnedSessions.get(sessionId) ?? 0) - 1;
    if (next <= 0) {
      pinnedSessions.delete(sessionId);
      let removed = false;
      for (const pactId of [...pendingDeletes]) {
        if (sessionByPactId.get(pactId) === sessionId && !isMounted(pactId)) {
          pendingDeletes.delete(pactId);
          sessionByPactId.delete(pactId);
          if (components.delete(pactId)) removed = true;
        }
      }
      pruneUnmountedComponents();
      if (removed) emit();
    } else {
      pinnedSessions.set(sessionId, next);
    }
  };
}

export function addAguiComponent(
  dto: ComponentDTO | null | undefined,
  sessionId?: string | null,
): void {
  if (!dto || typeof dto.pact_id !== "string" || !dto.pact_id) return;
  const pactId = dto.pact_id;
  // A confirmed deletion is already pending unmount for this card; ignore late
  // unversioned replays so they cannot cancel the deferred cleanup.
  if (pendingDeletes.has(pactId)) return;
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
  for (const [pactId, owner] of [...sessionByPactId.entries()]) {
    if (owner !== sessionId) continue;
    if (isMounted(pactId)) {
      // Confirmed deletion while mounted: defer final removal until last
      // subscriber releases so the live render does not tear mid-frame, then
      // delete unconditionally on unmount regardless of store size.
      pendingDeletes.add(pactId);
      continue;
    }
    pendingDeletes.delete(pactId);
    sessionByPactId.delete(pactId);
    if (components.delete(pactId)) removed = true;
  }
  if (removed) emit();
}

export function resetAguiComponentsForTests(): void {
  components.clear();
  sessionByPactId.clear();
  mountedRefs.clear();
  pinnedSessions.clear();
  pendingDeletes.clear();
  emit();
}

export function getAguiComponent(messageId: string): ComponentDTO | undefined {
  return components.get(messageId);
}

// Subscribe a turn row to the live component (if any) for its message id.
// Active subscribers pin their messageId against LRU pressure eviction; a
// confirmed session deletion deferred during mount completes on last release.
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
            if (pendingDeletes.delete(messageId)) {
              sessionByPactId.delete(messageId);
              if (components.delete(messageId)) emit();
            } else {
              pruneUnmountedComponents();
            }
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
