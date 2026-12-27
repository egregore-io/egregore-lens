// Per-kind switches for local Nexus bridge takeover (off by default).
// Each kind (agents, history, send) is independently switchable so today's
// Gateway path remains untouched until enabled.

export type BridgeFeatureKind = "agents" | "history" | "send";

export const BRIDGE_SWITCH_KEYS: Readonly<Record<BridgeFeatureKind, string>> = {
  agents: "lens.bridge.agents",
  history: "lens.bridge.history",
  send: "lens.bridge.send",
};

function defaultStorage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function isBridgeFeatureEnabled(
  kind: BridgeFeatureKind,
  storage: Storage | null = defaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    const raw = storage.getItem(BRIDGE_SWITCH_KEYS[kind]);
    return raw === "1" || raw === "true";
  } catch {
    return false;
  }
}

export function setBridgeFeatureEnabled(
  kind: BridgeFeatureKind,
  enabled: boolean,
  storage: Storage | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    if (enabled) storage.setItem(BRIDGE_SWITCH_KEYS[kind], "1");
    else storage.removeItem(BRIDGE_SWITCH_KEYS[kind]);
  } catch {
    // Ignore storage quota / privacy-mode errors.
  }
}

export function anyBridgeKindEnabled(storage: Storage | null = defaultStorage()): boolean {
  return (
    isBridgeFeatureEnabled("agents", storage) ||
    isBridgeFeatureEnabled("history", storage) ||
    isBridgeFeatureEnabled("send", storage)
  );
}
