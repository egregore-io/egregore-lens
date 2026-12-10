import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginManifest } from "@lens/plugin";

vi.mock("@/runtime/transports/nativeBackend", () => ({
  invokeBackend: vi.fn(),
}));

import { invokeBackend } from "@/runtime/transports/nativeBackend";
import { createPluginBackendInvoke } from "../backendInvoke";

const nexusManifest: PluginManifest = {
  id: "lens.nexus",
  name: "Nexus",
  version: "0.1.0",
  contributes: {},
  capabilities: [],
};

describe("plugin backend invoke ctx", () => {
  const fail = vi.fn();

  beforeEach(() => {
    fail.mockReset();
    vi.mocked(invokeBackend).mockReset();
  });

  it("auto-prefixes a bare backend verb with the plugin namespace", async () => {
    vi.mocked(invokeBackend).mockResolvedValueOnce([{ id: "thread-1" }]);

    const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });

    await expect(backend.invoke("threads", { limit: 10 })).resolves.toEqual([
      { id: "thread-1" },
    ]);
    expect(invokeBackend).toHaveBeenCalledTimes(1);
    expect(invokeBackend).toHaveBeenCalledWith("nexus.threads", { limit: 10 });
    expect(fail).not.toHaveBeenCalled();
  });

  it("rejects a foreign namespace before transport", async () => {
    const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });

    await expect(
      backend.invoke("sessions.list_sessions", {}),
    ).rejects.toThrow(/bare backend method name/);

    expect(invokeBackend).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledTimes(1);
    expect(fail.mock.calls[0]?.[0]).toBe("backend.invoke");
  });

  it("rejects a dotted own wire before transport", async () => {
    const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });

    await expect(backend.invoke("nexus.threads", {})).rejects.toThrow(
      /bare backend method name/,
    );

    expect(invokeBackend).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledTimes(1);
    expect(fail.mock.calls[0]?.[0]).toBe("backend.invoke");
  });

  it("surfaces backend rejections loudly and rethrows the original error", async () => {
    const error = new Error("nexus.threads: gateway unavailable");
    vi.mocked(invokeBackend).mockRejectedValueOnce(error);

    const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });

    await expect(backend.invoke("threads", { limit: 1 })).rejects.toBe(error);
    expect(invokeBackend).toHaveBeenCalledWith("nexus.threads", { limit: 1 });
    expect(fail).toHaveBeenCalledTimes(1);
    expect(fail).toHaveBeenCalledWith("backend.threads", error);
  });

  it("normalizes omitted args to an empty object", async () => {
    vi.mocked(invokeBackend).mockResolvedValueOnce({ ok: true });

    const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });

    await expect(backend.invoke("status")).resolves.toEqual({ ok: true });
    expect(invokeBackend).toHaveBeenCalledWith("nexus.status", {});
  });
});

// T-910 story 2 r2 (Owner's live build, 19:13:38: "Python bridge is busy
// (pending invoke capacity 96 exceeded)"): one plugin must never be able to
// fill the shared bridge. A plugin keeps at most PLUGIN_BACKEND_MAX_IN_FLIGHT
// invokes at the bridge; the rest wait their turn, in order, and all settle.
// (r2.1: the share bounds READS, marked `read: true`; controls are exempt.)
describe("plugin backend invoke budget", () => {
  const fail = vi.fn();
  beforeEach(() => {
    fail.mockReset();
    vi.mocked(invokeBackend).mockReset();
  });

  it("keeps a plugin's invokes in flight at the bridge within its budget, well under the bridge's 96", async () => {
    const { PLUGIN_BACKEND_MAX_IN_FLIGHT } = await import("../backendInvoke");
    expect(PLUGIN_BACKEND_MAX_IN_FLIGHT).toBeLessThanOrEqual(32);
    const answers: Array<() => void> = [];
    let inFlight = 0;
    let peak = 0;
    vi.mocked(invokeBackend).mockImplementation(
      (() =>
        new Promise((resolve) => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          answers.push(() => {
            inFlight -= 1;
            resolve("ok");
          });
        })) as never,
    );
    const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });
    const calls = Array.from({ length: 140 }, (_, index) => backend.invoke(`verb_${index}`, {}, { read: true }));
    await Promise.resolve();
    expect(inFlight).toBe(PLUGIN_BACKEND_MAX_IN_FLIGHT);
    // Answer in waves; queued invokes go out in order as slots free.
    const sent: string[] = [];
    while (answers.length > 0) {
      answers.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(inFlight).toBeLessThanOrEqual(PLUGIN_BACKEND_MAX_IN_FLIGHT);
    }
    for (const call of vi.mocked(invokeBackend).mock.calls) sent.push(String(call[0]));
    await expect(Promise.all(calls)).resolves.toHaveLength(140);
    expect(peak).toBe(PLUGIN_BACKEND_MAX_IN_FLIGHT);
    expect(sent).toEqual(Array.from({ length: 140 }, (_, index) => `nexus.verb_${index}`));
  });

  it("a failed invoke frees its slot for the next one", async () => {
    const { PLUGIN_BACKEND_MAX_IN_FLIGHT } = await import("../backendInvoke");
    vi.mocked(invokeBackend).mockRejectedValue(new Error("Gateway down"));
    const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });
    const results = await Promise.allSettled(
      Array.from({ length: PLUGIN_BACKEND_MAX_IN_FLIGHT * 2 }, (_, index) => backend.invoke(`verb_${index}`, {}, { read: true })),
    );
    expect(results.every((result) => result.status === "rejected")).toBe(true);
    expect(invokeBackend).toHaveBeenCalledTimes(PLUGIN_BACKEND_MAX_IN_FLIGHT * 2);
  });
});

// T-910 r2.1 (Timber's source review, finding 2; Owner: Stop first): the budget
// bounds READS only. A control or cleanup call (interrupt/Stop, status,
// runtime_unwatch, observe_stop/park, sends) is admitted at once even while
// the plugin's reads fill their share, and a waiting read is not left waiting
// forever.
describe("plugin backend read budget never holds controls", () => {
  const fail = vi.fn();
  beforeEach(() => {
    fail.mockReset();
    vi.mocked(invokeBackend).mockReset();
  });

  function holdAll() {
    const pending = new Map<string, Array<() => void>>();
    vi.mocked(invokeBackend).mockImplementation((wire: string) => new Promise((resolve) => {
      const list = pending.get(wire) ?? [];
      list.push(() => resolve({ ok: wire } as never));
      pending.set(wire, list);
    }));
    return pending;
  }

  it("Stop dispatches immediately while the plugin's reads hold their whole share", async () => {
    const { PLUGIN_BACKEND_MAX_IN_FLIGHT } = await import("../backendInvoke");
    holdAll();
    const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });
    const reads = Array.from({ length: PLUGIN_BACKEND_MAX_IN_FLIGHT * 3 }, (_, index) =>
      backend.invoke(`read_${index}`, {}, { read: true }));
    await Promise.resolve();
    expect(invokeBackend).toHaveBeenCalledTimes(PLUGIN_BACKEND_MAX_IN_FLIGHT);
    void backend.invoke("interrupt", { sessionId: "s" });
    await Promise.resolve();
    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toContain("nexus.interrupt");
    void reads;
  });

  it("an unwatch, a status read and an observe_stop during a read wave are not starved", async () => {
    const { PLUGIN_BACKEND_MAX_IN_FLIGHT } = await import("../backendInvoke");
    holdAll();
    const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });
    for (let index = 0; index < PLUGIN_BACKEND_MAX_IN_FLIGHT * 2; index += 1) {
      void backend.invoke(`read_${index}`, {}, { read: true });
    }
    void backend.invoke("runtime_unwatch", { watchId: "w" });
    void backend.invoke("status");
    void backend.invoke("observe_stop", { observerId: "o" });
    await Promise.resolve();
    const sent = vi.mocked(invokeBackend).mock.calls.map((call) => call[0]);
    expect(sent).toEqual(expect.arrayContaining(["nexus.runtime_unwatch", "nexus.status", "nexus.observe_stop"]));
    expect(sent.filter((wire) => String(wire).startsWith("nexus.read_"))).toHaveLength(PLUGIN_BACKEND_MAX_IN_FLIGHT);
  });

  it("a read that waits too long for a share is refused, not left waiting forever", async () => {
    vi.useFakeTimers();
    try {
      const { PLUGIN_BACKEND_MAX_IN_FLIGHT, PLUGIN_BACKEND_READ_WAIT_MS } = await import("../backendInvoke");
      holdAll();
      const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });
      for (let index = 0; index < PLUGIN_BACKEND_MAX_IN_FLIGHT; index += 1) {
        void backend.invoke(`read_${index}`, {}, { read: true });
      }
      const late = backend.invoke("late_read", {}, { read: true });
      const outcome = late.then(() => "resolved", (error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(PLUGIN_BACKEND_READ_WAIT_MS + 1);
      expect(await outcome).toMatch(/waited/i);
      expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).not.toContain("nexus.late_read");
    } finally {
      vi.useRealTimers();
    }
  });
});

// T-910 r2.2 (Timber): cleanup has its own bounded lane and Stop always has
// room. Held invokes, 24 reads, then a park/stop storm of 80 tab switches:
// cleanup stays within its lane (16), pending cleanup coalesces to one per
// lane, and an interrupt is still admitted and dispatched at once, with the
// plugin's reads and cleanup together far below the bridge's 96.
describe("cleanup has a bounded, coalescing lane; Stop always has room", () => {
  const fail = vi.fn();
  beforeEach(() => {
    fail.mockReset();
    vi.mocked(invokeBackend).mockReset();
  });

  it("24 reads plus a park/stop storm of 80 tab switches leave room for an interrupt", async () => {
    const { PLUGIN_BACKEND_MAX_IN_FLIGHT, PLUGIN_BACKEND_MAX_CLEANUP } = await import("../backendInvoke");
    const held: Array<() => void> = [];
    vi.mocked(invokeBackend).mockImplementation(() => new Promise((resolve) => { held.push(() => resolve({} as never)); }));
    const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });
    for (let index = 0; index < PLUGIN_BACKEND_MAX_IN_FLIGHT; index += 1) {
      void backend.invoke(`read_${index}`, {}, { read: true });
    }
    const lanes = 12;
    for (let tabSwitch = 0; tabSwitch < 80; tabSwitch += 1) {
      const lane = `lane-${tabSwitch % lanes}`;
      void backend.invoke("observe_park", { lane, tabSwitch }, { cleanup: lane });
      void backend.invoke("observe_stop", { lane: `lru-${tabSwitch}` }, { cleanup: `lru-${tabSwitch % lanes}` });
    }
    await Promise.resolve();
    const sent = () => vi.mocked(invokeBackend).mock.calls.map((call) => String(call[0]));
    const cleanupSent = () => sent().filter((wire) => wire === "nexus.observe_park" || wire === "nexus.observe_stop").length;
    expect(PLUGIN_BACKEND_MAX_IN_FLIGHT + PLUGIN_BACKEND_MAX_CLEANUP).toBeLessThanOrEqual(48);
    expect(cleanupSent()).toBe(PLUGIN_BACKEND_MAX_CLEANUP);
    void backend.invoke("interrupt", { sessionId: "s" });
    await Promise.resolve();
    expect(sent()).toContain("nexus.interrupt");
    expect(sent().length).toBeLessThanOrEqual(PLUGIN_BACKEND_MAX_IN_FLIGHT + PLUGIN_BACKEND_MAX_CLEANUP + 1);
    // Let everything settle: coalescing leaves at most one pending call per
    // cleanup key, so the storm's 160 calls send far fewer.
    while (held.length > 0) {
      held.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(cleanupSent()).toBeLessThanOrEqual(PLUGIN_BACKEND_MAX_CLEANUP + 2 * lanes);
  });

  it("a superseded pending cleanup settles without being sent", async () => {
    const { PLUGIN_BACKEND_MAX_CLEANUP } = await import("../backendInvoke");
    const held: Array<() => void> = [];
    vi.mocked(invokeBackend).mockImplementation(() => new Promise((resolve) => { held.push(() => resolve({} as never)); }));
    const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });
    for (let index = 0; index < PLUGIN_BACKEND_MAX_CLEANUP; index += 1) {
      void backend.invoke("observe_stop", { index }, { cleanup: `busy-${index}` });
    }
    const older = backend.invoke("observe_park", { epoch: 1 }, { cleanup: "lane-x" });
    const newer = backend.invoke("observe_stop", { epoch: 2 }, { cleanup: "lane-x" });
    await expect(older).resolves.toBeUndefined();
    while (held.length > 0) {
      held.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await newer;
    const laneCalls = vi.mocked(invokeBackend).mock.calls.filter((call) => (call[1] as { epoch?: number })?.epoch !== undefined);
    expect(laneCalls.map((call) => [call[0], (call[1] as { epoch: number }).epoch])).toEqual([["nexus.observe_stop", 2]]);
  });
});


// T-910 r2.3 (Timber, review of cfd6b9d76, finding 3): a cleanup obligation
// (an unwatch, a park, a stop) is never dropped before it is sent. Waiting
// cleanup is not refused after 35 s (reads keep that refusal); a failed or
// refused cleanup stays owed under its key and is retried; owed cleanup
// coalesces to one entry per key and drains as slots free; Stop is still
// dispatched at once during the storm.
describe("an owed cleanup is never forgotten", () => {
  const fail = vi.fn();
  beforeEach(() => {
    fail.mockReset();
    vi.mocked(invokeBackend).mockReset();
  });
  const settle = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); };

  it("16 held cleanups plus 40 unique queued unwatches: none expires; every unwatch is sent exactly once; Stop goes out at once", async () => {
    vi.useFakeTimers();
    try {
      const { PLUGIN_BACKEND_MAX_CLEANUP, PLUGIN_BACKEND_READ_WAIT_MS } = await import("../backendInvoke");
      const held: Array<() => void> = [];
      vi.mocked(invokeBackend).mockImplementation((wire: string) => wire === "nexus.interrupt"
        ? Promise.resolve({} as never)
        : new Promise((resolve) => { held.push(() => resolve({} as never)); }));
      const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });
      for (let index = 0; index < PLUGIN_BACKEND_MAX_CLEANUP; index += 1) {
        void backend.invoke("observe_stop", { index }, { cleanup: `held-${index}` });
      }
      const unwatches = Array.from({ length: 40 }, (_, index) =>
        backend.invoke("runtime_unwatch", { watchId: `w${index}` }, { cleanup: `runtime_unwatch:w${index}` }));
      const outcomes = unwatches.map((call) => call.then(() => "sent", (error: Error) => `refused: ${error.message}`));
      await settle();
      // Waves of the storm wait well past the read refusal.
      await vi.advanceTimersByTimeAsync(PLUGIN_BACKEND_READ_WAIT_MS * 3);
      void backend.invoke("interrupt", { sessionId: "s" });
      await settle();
      expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toContain("nexus.interrupt");
      // Drain: answer one held call at a time.
      while (held.length > 0) {
        held.shift()!();
        await vi.advanceTimersByTimeAsync(0);
        const cleanupInFlight = held.length;
        expect(cleanupInFlight).toBeLessThanOrEqual(PLUGIN_BACKEND_MAX_CLEANUP);
      }
      expect(await Promise.all(outcomes)).toEqual(Array(40).fill("sent"));
      const sentIds = vi.mocked(invokeBackend).mock.calls
        .filter((call) => call[0] === "nexus.runtime_unwatch")
        .map((call) => (call[1] as { watchId: string }).watchId);
      expect([...sentIds].sort()).toEqual(Array.from({ length: 40 }, (_, index) => `w${index}`).sort());
    } finally { vi.useRealTimers(); }
  });

  it("a cleanup the bridge refuses (busy) is retried, not forgotten", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(invokeBackend)
        .mockRejectedValueOnce(new Error("Python bridge is busy (pending invoke capacity 96 exceeded)"))
        .mockResolvedValue({ ok: true } as never);
      const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });
      const call = backend.invoke("runtime_unwatch", { watchId: "w" }, { cleanup: "runtime_unwatch:w" });
      const outcome = call.then(() => "sent", (error: Error) => `forgotten: ${error.message}`);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await outcome).toBe("sent");
      expect(vi.mocked(invokeBackend).mock.calls.filter((c) => c[0] === "nexus.runtime_unwatch")).toHaveLength(2);
      expect(fail).toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("a cleanup that fails at the backend (a timeout) is retried until one send succeeds", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(invokeBackend)
        .mockRejectedValueOnce(new Error("nexus.observe_stop timed out after 35000ms"))
        .mockRejectedValueOnce(new Error("Lens backend bridge is not available"))
        .mockResolvedValue({ ok: true } as never);
      const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });
      const outcome = backend.invoke("observe_stop", { name: "n" }, { cleanup: "observer:n" })
        .then(() => "sent", (error: Error) => `forgotten: ${error.message}`);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await outcome).toBe("sent");
      expect(vi.mocked(invokeBackend).mock.calls.filter((c) => c[0] === "nexus.observe_stop")).toHaveLength(3);
    } finally { vi.useRealTimers(); }
  });

  it("a newer cleanup of the same key supersedes an owed retry: only the newer one is sent again", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(invokeBackend)
        .mockRejectedValueOnce(new Error("Python bridge is busy (pending invoke capacity 96 exceeded)"))
        .mockResolvedValue({ ok: true } as never);
      const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });
      const older = backend.invoke("observe_park", { epoch: 1 }, { cleanup: "lane-x" });
      await vi.advanceTimersByTimeAsync(0);
      const newer = backend.invoke("observe_stop", { epoch: 2 }, { cleanup: "lane-x" });
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(older).resolves.toBeUndefined();
      await newer;
      const calls = vi.mocked(invokeBackend).mock.calls.map((call) => [call[0], (call[1] as { epoch: number }).epoch]);
      expect(calls).toEqual([["nexus.observe_park", 1], ["nexus.observe_stop", 2]]);
    } finally { vi.useRealTimers(); }
  });

  it("reads keep their 35 s wait refusal", async () => {
    vi.useFakeTimers();
    try {
      const { PLUGIN_BACKEND_MAX_IN_FLIGHT, PLUGIN_BACKEND_READ_WAIT_MS } = await import("../backendInvoke");
      vi.mocked(invokeBackend).mockImplementation(() => new Promise(() => {}));
      const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });
      for (let index = 0; index < PLUGIN_BACKEND_MAX_IN_FLIGHT; index += 1) void backend.invoke(`read_${index}`, {}, { read: true });
      const outcome = backend.invoke("late_read", {}, { read: true }).then(() => "resolved", (error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(PLUGIN_BACKEND_READ_WAIT_MS + 1);
      expect(await outcome).toMatch(/waited/i);
    } finally { vi.useRealTimers(); }
  });
});
