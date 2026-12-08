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

describe("nexusStatusCache (T-1154 + T-1159)", () => {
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
      { members: [member("trisha", "busy")], threads: [{ name: "ops", members: [], lastAt: 10 }], runtimes: [] },
      "earl\0default",
    );
    // Debounced: not synchronously written on hot path.
    expect(setSpy).not.toHaveBeenCalled();

    // Served from memory with zero extra localStorage reads.
    const hitsBefore = getSpy.mock.calls.length;
    for (let i = 0; i < 20; i += 1) {
      const hit = readCachedFleetStatus("http://127.0.0.1:4100", "earl\0default");
      expect(hit?.members[0]?.presence).toBe("busy");
    }
    expect(getSpy.mock.calls.length).toBe(hitsBefore);

    // Isolated by Gateway and viewer.
    expect(readCachedFleetStatus("http://127.0.0.1:4200", "earl\0default")).toBeNull();
    expect(readCachedFleetStatus("http://127.0.0.1:4100", "bob\0default")).toBeNull();

    // Flushes once after debounce window.
    vi.advanceTimersByTime(1_600);
    expect(setSpy).toHaveBeenCalledTimes(1);

    // Simulating a full page reload rehydrates from localStorage once.
    resetNexusStatusCacheForTest();
    getSpy.mockClear();
    const reloaded = readCachedFleetStatus("http://127.0.0.1:4100", "earl\0default");
    expect(reloaded?.members.map((m) => [m.name, m.presence])).toEqual([["trisha", "busy"]]);
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(readCachedFleetStatus("http://127.0.0.1:4100", "earl\0default")).toBe(reloaded);
    expect(getSpy).toHaveBeenCalledTimes(1);
  });

  it("caches Session Brief runtime snapshots across reload, isolates by gateway and viewerKey, and clears on explicit invalidation", () => {
    const row = {
      runtimeId: "s_trisha",
      agentId: "a_trisha",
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
      "a_trisha",
      "s_trisha",
      { runtime: row, runtimes: [row] },
      "earl\0default",
    );
    writeCachedRuntimeSnapshot(
      "http://127.0.0.1:4100/",
      "a_trisha",
      "s_trisha",
      { runtime: otherRow, runtimes: [otherRow] },
      "bob\0default",
    );
    flushNexusStatusCacheNow();

    resetNexusStatusCacheForTest();
    const restoredEarl = readCachedRuntimeSnapshot(
      "http://127.0.0.1:4100",
      "a_trisha",
      "s_trisha",
      "earl\0default",
    );
    const restoredBob = readCachedRuntimeSnapshot(
      "http://127.0.0.1:4100",
      "a_trisha",
      "s_trisha",
      "bob\0default",
    );
    expect(restoredEarl?.runtime?.harness).toBe("claude");
    expect(restoredBob?.runtime?.harness).toBe("codex");
    expect(
      readCachedRuntimeSnapshot("http://127.0.0.1:4100", "a_trisha", "s_trisha", "alice\0default"),
    ).toBeNull();
    expect(
      readCachedRuntimeSnapshot("http://127.0.0.1:4200", "a_trisha", "s_trisha", "earl\0default"),
    ).toBeNull();

    // Viewer-scoped clear only clears that viewer's cached runtime.
    clearCachedRuntimeSnapshot("http://127.0.0.1:4100", "a_trisha", "s_trisha", "earl\0default");
    expect(
      readCachedRuntimeSnapshot("http://127.0.0.1:4100", "a_trisha", "s_trisha", "earl\0default"),
    ).toBeNull();
    expect(
      readCachedRuntimeSnapshot("http://127.0.0.1:4100", "a_trisha", "s_trisha", "bob\0default")?.runtime
        ?.harness,
    ).toBe("codex");

    // Unscoped clear (e.g. agent deleted) clears remaining viewers.
    clearCachedRuntimeSnapshot("http://127.0.0.1:4100", "a_trisha", "s_trisha");
    expect(
      readCachedRuntimeSnapshot("http://127.0.0.1:4100", "a_trisha", "s_trisha", "bob\0default"),
    ).toBeNull();
  });
});
