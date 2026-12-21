// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearCachedRuntimeSnapshot,
  flushNexusStatusCacheNow,
  readCachedFleetStatus,
  readCachedRuntimeSnapshot,
  resetNexusStatusCacheForTest,
  writeCachedFleetStatus,
  writeCachedRuntimeSnapshot,
} from "./nexusStatusCache";
import type { NexusMember } from "./model";

const member = (name: string, presence = "online"): NexusMember => ({
  agentId: `a_${name}`,
  name,
  sessionId: `s_${name}`,
  agent: "claude",
  role: null,
  presence,
  currentWork: "working",
});

describe("nexusStatusCache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    resetNexusStatusCacheForTest();
  });

  afterEach(() => {
    resetNexusStatusCacheForTest();
    window.localStorage.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("loads once from localStorage into memory, isolates gateways/viewers, and debounces writes", () => {
    const getSpy = vi.spyOn(Storage.prototype, "getItem");
    const setSpy = vi.spyOn(Storage.prototype, "setItem");

    writeCachedFleetStatus(
      "http://127.0.0.1:4100/",
      { members: [member("coordinator", "busy")], threads: [{ name: "ops", threadId: "ops-1", members: [], lastAt: 10 }], runtimes: [] },
      "principal\0default",
    );
    // Debounced: not synchronously written on hot path.
    expect(setSpy).not.toHaveBeenCalled();

    // Served from memory with zero extra localStorage reads.
    const hitsBefore = getSpy.mock.calls.length;
    for (let i = 0; i < 20; i += 1) {
      const hit = readCachedFleetStatus("http://127.0.0.1:4100", "principal\0default");
      expect(hit?.members[0]?.presence).toBe("busy");
    }
    expect(getSpy.mock.calls.length).toBe(hitsBefore);

    // Isolated by Gateway and viewer.
    expect(readCachedFleetStatus("http://127.0.0.1:4200", "principal\0default")).toBeNull();
    expect(readCachedFleetStatus("http://127.0.0.1:4100", "implementer\0default")).toBeNull();

    // Flushes once after debounce window.
    vi.advanceTimersByTime(1_600);
    expect(setSpy).toHaveBeenCalledTimes(1);

    // Simulating a full page reload rehydrates from localStorage once.
    resetNexusStatusCacheForTest();
    getSpy.mockClear();
    const reloaded = readCachedFleetStatus("http://127.0.0.1:4100", "principal\0default");
    expect(reloaded?.members.map((m) => [m.name, m.presence])).toEqual([["coordinator", "busy"]]);
    expect(reloaded?.threads[0]?.threadId).toBe("ops-1");
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(readCachedFleetStatus("http://127.0.0.1:4100", "principal\0default")).toBe(reloaded);
    expect(getSpy).toHaveBeenCalledTimes(1);
  });

  it("caches Session Brief runtime snapshots across reload, isolates by gateway and viewerKey, and clears on explicit invalidation", () => {
    const row = {
      runtimeId: "s_coordinator",
      agentId: "a_coordinator",
      harness: "claude",
      presence: "online" as const,
      active: true,
      startedAt: 100,
    };
    const otherRow = {
      ...row,
      harness: "codex",
      startedAt: 200,
    };
    writeCachedRuntimeSnapshot(
      "http://127.0.0.1:4100/",
      "a_coordinator",
      "s_coordinator",
      { runtime: row, runtimes: [row] },
      "principal\0default",
    );
    writeCachedRuntimeSnapshot(
      "http://127.0.0.1:4100/",
      "a_coordinator",
      "s_coordinator",
      { runtime: otherRow, runtimes: [otherRow] },
      "implementer\0default",
    );
    flushNexusStatusCacheNow();

    resetNexusStatusCacheForTest();
    const restoredFirstViewer = readCachedRuntimeSnapshot(
      "http://127.0.0.1:4100",
      "a_coordinator",
      "s_coordinator",
      "principal\0default",
    );
    const restoredSecondViewer = readCachedRuntimeSnapshot(
      "http://127.0.0.1:4100",
      "a_coordinator",
      "s_coordinator",
      "implementer\0default",
    );
    expect(restoredFirstViewer?.runtime?.harness).toBe("claude");
    expect(restoredSecondViewer?.runtime?.harness).toBe("codex");
    expect(
      readCachedRuntimeSnapshot("http://127.0.0.1:4100", "a_coordinator", "s_coordinator", "approver\0default"),
    ).toBeNull();
    expect(
      readCachedRuntimeSnapshot("http://127.0.0.1:4200", "a_coordinator", "s_coordinator", "principal\0default"),
    ).toBeNull();

    // Viewer-scoped clear only clears that viewer's cached runtime.
    clearCachedRuntimeSnapshot("http://127.0.0.1:4100", "a_coordinator", "s_coordinator", "principal\0default");
    expect(
      readCachedRuntimeSnapshot("http://127.0.0.1:4100", "a_coordinator", "s_coordinator", "principal\0default"),
    ).toBeNull();
    expect(
      readCachedRuntimeSnapshot("http://127.0.0.1:4100", "a_coordinator", "s_coordinator", "implementer\0default")?.runtime
        ?.harness,
    ).toBe("codex");

    // Unscoped clear (e.g. agent deleted) clears remaining viewers.
    clearCachedRuntimeSnapshot("http://127.0.0.1:4100", "a_coordinator", "s_coordinator");
    expect(
      readCachedRuntimeSnapshot("http://127.0.0.1:4100", "a_coordinator", "s_coordinator", "implementer\0default"),
    ).toBeNull();
  });
});
