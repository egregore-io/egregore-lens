import type { ProjectIntegrationActivationSnapshot } from "@/ports";

const IDLE: ProjectIntegrationActivationSnapshot = { status: "idle" };
const snapshots = new Map<string, ProjectIntegrationActivationSnapshot>();
const listeners = new Map<string, Set<() => void>>();

export function getPluginActivationSnapshot(
  pluginId: string,
): ProjectIntegrationActivationSnapshot {
  return snapshots.get(pluginId) ?? IDLE;
}

export function publishPluginActivation(
  pluginId: string,
  snapshot: ProjectIntegrationActivationSnapshot,
): void {
  snapshots.set(pluginId, snapshot);
  for (const listener of listeners.get(pluginId) ?? []) listener();
}

export function subscribePluginActivation(
  pluginId: string,
  listener: () => void,
): () => void {
  const pluginListeners = listeners.get(pluginId) ?? new Set();
  pluginListeners.add(listener);
  listeners.set(pluginId, pluginListeners);
  return () => {
    pluginListeners.delete(listener);
    if (pluginListeners.size === 0) listeners.delete(pluginId);
  };
}

export function resetPluginActivationSnapshots(): void {
  snapshots.clear();
  for (const pluginListeners of listeners.values()) {
    for (const listener of pluginListeners) listener();
  }
}
