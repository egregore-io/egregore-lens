import { useSyncExternalStore } from "react";
import type { ComponentDTO } from "@/runtime/agui/types";

// Live ComponentDTOs (`lens.component` CUSTOM events) keyed by `pact_id`, which equals the id of
// the message that emitted them. PACT-committed messages do NOT carry components, so the AG-UI
// reader stashes them here and the turn renderer looks them up by message id. pact_ids are
// globally unique (hex node ids), so a flat map is collision-free across sessions.
const components = new Map<string, ComponentDTO>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function addAguiComponent(dto: ComponentDTO | null | undefined): void {
  if (!dto || typeof dto.pact_id !== "string" || !dto.pact_id) return;
  components.set(dto.pact_id, dto);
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
