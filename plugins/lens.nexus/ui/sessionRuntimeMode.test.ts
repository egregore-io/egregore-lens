import { describe, expect, it } from "vitest";
import { classifyRuntimeTransport, resolveSessionRuntimeMode } from "./sessionRuntimeMode";
import type { NexusRuntime } from "./model";
import type { RuntimeSnapshotRow } from "./runtimeSnapshot";
import { createRuntimeSnapshotState, reduceRuntimeSnapshotState } from "./runtimeSnapshotState";

const binding = { gatewayUrl: "http://gateway", agentId: "a_agent", sessionId: "s_agent" };
const envelope = {
  gatewayUrl: binding.gatewayUrl,
  agentId: binding.agentId,
  connectionGeneration: 1,
  subscriptionId: "watch",
};

function runtimeRow(over: Partial<RuntimeSnapshotRow> = {}): RuntimeSnapshotRow {
  return {
    agentId: binding.agentId,
    runtimeId: binding.sessionId,
    harness: "claude",
    transport: "pty",
    presence: "online",
    active: true,
    startedAt: 1,
    ...over,
  };
}

function readySnapshot(runtimes: RuntimeSnapshotRow[]) {
  const connecting = reduceRuntimeSnapshotState(
    createRuntimeSnapshotState({ gatewayUrl: binding.gatewayUrl, agentId: binding.agentId, runtimeId: binding.sessionId }),
    { ...envelope, kind: "connecting" },
  );
  return reduceRuntimeSnapshotState(connecting, {
    ...envelope,
    kind: "frame",
    frame: {
      t: "runtime.snapshot",
      subscriptionId: envelope.subscriptionId,
      agentId: binding.agentId,
      sequence: 1,
      runtimes,
    },
  });
}

describe("sessionRuntimeMode", () => {
  it.each(["pty", "tmux", "raw", "codex-appserver", "opencode-plugin"])(
    "classifies %s as headed",
    (transport) => {
      expect(classifyRuntimeTransport(transport)).toBe("headed");
      expect(
        resolveSessionRuntimeMode({
          connected: true,
          binding,
          runtimeSnapshot: readySnapshot([runtimeRow({ transport })]),
        }),
      ).toBe("headed");
    },
  );

  it("classifies acp as headless", () => {
    expect(classifyRuntimeTransport("acp")).toBe("headless");
    expect(
      resolveSessionRuntimeMode({
        connected: true,
        binding,
        runtimeSnapshot: readySnapshot([runtimeRow({ transport: "acp" })]),
      }),
    ).toBe("headless");
  });

  it("supports busy live runtimes", () => {
    expect(
      resolveSessionRuntimeMode({
        connected: true,
        binding,
        runtimeSnapshot: readySnapshot([runtimeRow({ transport: "acp", presence: "busy" })]),
      }),
    ).toBe("headless");
  });

  it.each([undefined, null, "", "  ", "ws", "headless", "headed", "unknown"])(
    "omits unknown or missing transport (%j) without guessing from harness",
    (transport) => {
      expect(classifyRuntimeTransport(transport)).toBeUndefined();
      expect(
        resolveSessionRuntimeMode({
          connected: true,
          binding,
          runtimeSnapshot: readySnapshot([runtimeRow({ harness: "codex", transport: transport as string | undefined })]),
        }),
      ).toBeUndefined();
    },
  );

  it("omits mode when disconnected, awaitingSnapshot, unavailable, closed, retired, offline, or mismatched", () => {
    const ready = readySnapshot([runtimeRow({ transport: "pty" })]);
    const fleetFallback: NexusRuntime[] = [{ agentId: binding.agentId, runtimeId: binding.sessionId, harness: "claude", transport: "pty", presence: "online", active: true }];

    expect(resolveSessionRuntimeMode({ connected: false, binding, runtimeSnapshot: ready })).toBeUndefined();
    expect(resolveSessionRuntimeMode({ connected: true, binding, runtimeSnapshot: ready, authorityValid: false, fleetRuntimes: fleetFallback, fleetProvenanceValid: true })).toBeUndefined();
    expect(resolveSessionRuntimeMode({ connected: true, binding: undefined, runtimeSnapshot: ready })).toBeUndefined();
    for (const phase of ["disconnected", "unavailable", "awaitingSnapshot"] as const) {
      expect(
        resolveSessionRuntimeMode({
          connected: true,
          binding,
          runtimeSnapshot: { ...ready, phase },
          fleetRuntimes: fleetFallback,
          fleetProvenanceValid: true,
        }),
      ).toBeUndefined();
    }
    expect(
      resolveSessionRuntimeMode({
        connected: true,
        binding,
        runtimeSnapshot: { ...ready, closed: true },
        fleetRuntimes: fleetFallback,
        fleetProvenanceValid: true,
      }),
    ).toBeUndefined();
    expect(
      resolveSessionRuntimeMode({
        connected: true,
        binding,
        runtimeSnapshot: readySnapshot([runtimeRow({ active: false })]),
      }),
    ).toBeUndefined();
    expect(
      resolveSessionRuntimeMode({
        connected: true,
        binding,
        runtimeSnapshot: readySnapshot([runtimeRow({ presence: "offline" })]),
      }),
    ).toBeUndefined();
    expect(
      resolveSessionRuntimeMode({
        connected: true,
        binding,
        runtimeSnapshot: readySnapshot([runtimeRow({ stoppedAt: 100 })]),
      }),
    ).toBeUndefined();
    expect(
      resolveSessionRuntimeMode({
        connected: true,
        binding,
        runtimeSnapshot: readySnapshot([runtimeRow({ runtimeId: "s_other" })]),
      }),
    ).toBeUndefined();
    expect(
      resolveSessionRuntimeMode({
        connected: true,
        binding: { ...binding, gatewayUrl: "http://other-gateway" },
        runtimeSnapshot: ready,
      }),
    ).toBeUndefined();
  });

  it("falls back to provenance-checked fleet runtime only when runtime-snapshot stream is absent", () => {
    const fleet: NexusRuntime[] = [
      { agentId: binding.agentId, runtimeId: binding.sessionId, harness: "claude", transport: "acp", presence: "online", active: true },
    ];
    expect(
      resolveSessionRuntimeMode({
        connected: true,
        binding,
        fleetRuntimes: fleet,
        fleetProvenanceValid: true,
      }),
    ).toBe("headless");
    expect(
      resolveSessionRuntimeMode({
        connected: true,
        binding,
        fleetRuntimes: fleet,
        fleetProvenanceValid: false,
      }),
    ).toBeUndefined();
    expect(
      resolveSessionRuntimeMode({
        connected: true,
        binding,
        fleetRuntimes: [{ ...fleet[0]!, active: false }],
        fleetProvenanceValid: true,
      }),
    ).toBeUndefined();
    expect(
      resolveSessionRuntimeMode({
        connected: true,
        binding,
        fleetRuntimes: [{ ...fleet[0]!, stoppedAt: 100 }],
        fleetProvenanceValid: true,
      }),
    ).toBeUndefined();
  });
});
