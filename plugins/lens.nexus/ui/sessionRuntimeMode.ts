import { isLivePresence, remoteNodeOf, type NexusRuntime } from "./model";
import type { RuntimeSnapshotState } from "./runtimeSnapshotState";

export type NexusSessionRuntimeMode = "headed" | "headless";

const HEADLESS_TRANSPORTS = new Set(["acp"]);
const HEADED_TRANSPORTS = new Set([
  "pty",
  "tmux",
  "raw",
  "codex-appserver",
  "opencode-plugin",
]);

/** Classify a runtime transport string into a display-only headed/headless mode. */
export function classifyRuntimeTransport(
  transport: string | null | undefined,
): NexusSessionRuntimeMode | undefined {
  if (typeof transport !== "string") return undefined;
  const normalized = transport.trim();
  if (HEADLESS_TRANSPORTS.has(normalized)) return "headless";
  if (HEADED_TRANSPORTS.has(normalized)) return "headed";
  return undefined;
}

/** Resolve headed/headless display mode from exact-bound runtime evidence only. */
export function resolveSessionRuntimeMode(input: {
  connected: boolean;
  binding?: { gatewayUrl: string; agentId: string; sessionId: string; node?: string };
  runtimeSnapshot?: RuntimeSnapshotState;
  authorityValid?: boolean;
  fleetRuntimes?: readonly NexusRuntime[];
  fleetProvenanceValid?: boolean;
}): NexusSessionRuntimeMode | undefined {
  const {
    connected,
    binding,
    runtimeSnapshot,
    authorityValid = true,
    fleetRuntimes,
    fleetProvenanceValid,
  } = input;
  if (
    !connected ||
    !authorityValid ||
    !binding?.gatewayUrl ||
    !binding.agentId ||
    !binding.sessionId
  ) {
    return undefined;
  }

  if (runtimeSnapshot !== undefined) {
    if (runtimeSnapshot.closed || runtimeSnapshot.phase !== "ready") {
      return undefined;
    }
    const snapshotBinding = runtimeSnapshot.report.binding;
    if (
      snapshotBinding.gatewayUrl !== binding.gatewayUrl ||
      snapshotBinding.agentId !== binding.agentId ||
      snapshotBinding.runtimeId !== binding.sessionId
    ) {
      return undefined;
    }
    const runtime = runtimeSnapshot.runtime;
    if (
      !runtime ||
      runtime.agentId !== binding.agentId ||
      runtime.runtimeId !== binding.sessionId ||
      runtime.active !== true ||
      !isLivePresence(runtime.presence) ||
      runtime.stoppedAt != null
    ) {
      return undefined;
    }
    return classifyRuntimeTransport(runtime.transport);
  }

  if (!fleetProvenanceValid || !fleetRuntimes?.length) return undefined;
  const expectedNode = remoteNodeOf(binding);
  const matches = fleetRuntimes.filter((row) => {
    const rowNode = remoteNodeOf(row);
    const rowIsRemote = Boolean(row.remote || rowNode);
    const localityMatches = expectedNode
      ? rowIsRemote && rowNode === expectedNode
      : !row.remote && !rowNode;
    return (
      localityMatches &&
      row.agentId === binding.agentId &&
      row.runtimeId === binding.sessionId &&
      row.active === true &&
      isLivePresence(row.presence) &&
      row.stoppedAt == null
    );
  });
  if (matches.length !== 1) return undefined;
  return classifyRuntimeTransport(matches[0]!.transport);
}
