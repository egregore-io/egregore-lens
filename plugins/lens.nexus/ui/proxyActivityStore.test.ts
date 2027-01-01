import { describe, expect, it, vi } from "vitest";
import { canReadProxyActivity, createLegacyProxyActivityAdapter } from "./proxyActivityStore";
import type { NexusUi } from "./runtime";

const ACTIVITY = { available: true, requestsTotal: 12, points: [], routes: [] };

function uiWith(status: Record<string, unknown>, gatewayOffline = false) {
  const snap = { gatewayOffline, status: { connected: true, ...status }, sourceEpoch: 1 };
  const listeners = new Set<() => void>();
  const invoke = vi.fn(async (command: string) =>
    command === "admin_proxy_activity" ? ACTIVITY : null,
  );
  const ui = {
    store: {
      getSnapshot: () => snap,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    ctx: { backend: { invoke } },
  } as unknown as NexusUi;
  return { ui, snap, invoke, changed: () => listeners.forEach((listener) => listener()) };
}

describe("requests that passed the proxy", () => {
  it("reads them while chats run over the bridge if Nexus reports a local Gateway address", async () => {
    const { ui, invoke } = uiWith({
      recordingMode: "bridge",
      gatewayUrl: "bridge://local",
      localGatewayUrl: "http://127.0.0.1:4100",
    });
    expect((await createLegacyProxyActivityAdapter(ui).readProxyActivity()).activity?.requestsTotal).toBe(12);
    expect(invoke).toHaveBeenCalledWith("admin_proxy_activity", { windowHours: 24, bucket: "30m" });
  });

  it.each([
    ["Nexus has no local address", { recordingMode: "bridge", gatewayUrl: "bridge://local" }, false],
    ["the bridge names only itself", { recordingMode: "bridge", localGatewayUrl: "bridge://local" }, false],
    ["Nexus is not connected", { connected: false }, false],
    ["the Gateway is offline", { recordingMode: "gateway" }, true],
  ])("asks nobody when %s", async (_why, status, offline) => {
    const { ui, invoke } = uiWith(status, offline);
    expect(await createLegacyProxyActivityAdapter(ui).readProxyActivity()).toEqual({
      activity: null,
      policy: null,
      readFailed: false,
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("follows a Gateway appearing, disappearing and returning while a view is open", () => {
    expect(canReadProxyActivity({ status: { connected: true, recordingMode: "bridge", localGatewayUrl: null } })).toBe(false);
    expect(canReadProxyActivity({ status: { connected: true, recordingMode: "bridge", localGatewayUrl: "http://127.0.0.1:4100" } })).toBe(true);
    const { ui, snap, changed } = uiWith({ recordingMode: "bridge" });
    const heard = vi.fn();
    const stop = createLegacyProxyActivityAdapter(ui).subscribeInvalidation(heard);
    changed();
    expect(heard).not.toHaveBeenCalled();
    Object.assign(snap.status, { localGatewayUrl: "http://127.0.0.1:4100" });
    changed();
    expect(heard).toHaveBeenCalledTimes(1);
    Object.assign(snap.status, { localGatewayUrl: null });
    changed();
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
  });
});
