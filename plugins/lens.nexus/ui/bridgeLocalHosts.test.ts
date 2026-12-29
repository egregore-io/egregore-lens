import type { PluginContext } from "./plugin-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { displayHost } from "./devicesApi";
import { isLocalGateway } from "./components/GatewaySettings";
import { NexusUi } from "./runtime";

function makeCtx(invoke: ReturnType<typeof vi.fn>): PluginContext {
  return {
    backend: { invoke },
    storage: { get: (_: string, fallback: unknown) => fallback, set: () => {} },
    events: { on: () => () => {} },
    fail: vi.fn(),
  } as unknown as PluginContext;
}

describe("bridge://local host helpers", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("formats bridge://local as 'this computer' while preserving real hostnames", () => {
    expect(displayHost("bridge://local")).toBe("this computer");
    expect(displayHost("BRIDGE://LOCAL/")).toBe("this computer");
    expect(displayHost("https://node.example.io:4100")).toBe("node.example.io:4100");
    expect(displayHost("http://127.0.0.1:4100/")).toBe("127.0.0.1:4100");
    expect(displayHost("")).toBe("");
    expect(isLocalGateway("bridge://local")).toBe(true);
    expect(isLocalGateway("http://127.0.0.1:4100")).toBe(true);
    expect(isLocalGateway("https://remote.example.io")).toBe(false);
  });

  it("caps offline retry backoff at 2s for bridge://local while letting remote URLs back off past 2s", async () => {
    vi.useFakeTimers();
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "set_local_bridge_mode") return { ok: true };
      if (verb === "status") {
        return { configured: true, connected: false, gatewayUrl: "bridge://local", error: "down" };
      }
      return {};
    });
    const ui = new NexusUi(makeCtx(invoke));
    try {
      const refreshSpy = vi.spyOn(ui.store, "refresh").mockResolvedValue(undefined);
      const getSnapSpy = vi.spyOn(ui.store, "getSnapshot");
      const internal = ui as unknown as {
        offlineRetryDelay: number;
        offlineRetryTimer: ReturnType<typeof setTimeout> | null;
        reconcileOfflineRetry: () => void;
      };

      // Local bridge authority stays capped at 2s.
      getSnapSpy.mockReturnValue({
        ...ui.store.getSnapshot(),
        statusRetryPending: true,
        status: { configured: true, connected: false, gatewayUrl: "bridge://local" },
      });
      internal.offlineRetryDelay = 8_000;
      internal.offlineRetryTimer = null;
      internal.reconcileOfflineRetry();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(refreshSpy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(internal.offlineRetryDelay).toBe(2_000);

      // Remote Gateway still backs off past 2s.
      getSnapSpy.mockReturnValue({
        ...ui.store.getSnapshot(),
        statusRetryPending: true,
        status: { configured: true, connected: false, gatewayUrl: "https://remote.example.io" },
      });
      internal.offlineRetryDelay = 8_000;
      if (internal.offlineRetryTimer) clearTimeout(internal.offlineRetryTimer);
      internal.offlineRetryTimer = null;
      internal.reconcileOfflineRetry();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(refreshSpy).toHaveBeenCalledTimes(2);
      expect(internal.offlineRetryDelay).toBe(16_000);
      // An already-scheduled remote retry (30s backoff) is rescheduled to 2s when switching to bridge://local.
      getSnapSpy.mockReturnValue({
        ...ui.store.getSnapshot(),
        statusRetryPending: true,
        status: { configured: true, connected: false, gatewayUrl: "https://remote.example.io" },
      });
      internal.offlineRetryDelay = 30_000;
      if (internal.offlineRetryTimer) clearTimeout(internal.offlineRetryTimer);
      internal.offlineRetryTimer = null;
      internal.reconcileOfflineRetry();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(refreshSpy).toHaveBeenCalledTimes(2);

      getSnapSpy.mockReturnValue({
        ...ui.store.getSnapshot(),
        statusRetryPending: true,
        status: { configured: true, connected: false, gatewayUrl: "bridge://local" },
      });
      internal.reconcileOfflineRetry();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(refreshSpy).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(refreshSpy).toHaveBeenCalledTimes(3);
      expect(internal.offlineRetryDelay).toBe(2_000);
    } finally {
      ui.dispose();
    }
  });
});
