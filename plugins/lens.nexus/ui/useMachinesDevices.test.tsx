// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from "vitest";
import { act, render, cleanup } from "@testing-library/react";
import { useMachinesDevices } from "./useMachinesDevices";
import {
  createLegacyDevicesAdapter,
  DevicesStore,
  setDevicesStoreForTest,
  type DevicesAdapter,
} from "./devicesStore";
import {
  createLegacyPeerLinksAdapter,
  PeerLinksStore,
  setPeerLinksStoreForTest,
  type PeerLinksAdapter,
} from "./peerLinksStore";
import type { NexusUi } from "./runtime";
import type { NexusSnapshot } from "./store";

function makeMockUi() {
  const snap = {
    loading: false,
    gatewayOffline: false,
    status: {
      connected: true,
      gatewayUrl: "http://127.0.0.1:4100",
      writeAuthenticated: true,
    } as NexusSnapshot["status"],
    members: [],
    runtimes: [],
    threads: [],
    sourceEpoch: 1,
  } as unknown as NexusSnapshot;
  const invoke = vi.fn(async () => ({}));
  const ui = {
    store: {
      getSnapshot: () => snap,
      subscribe: () => () => {},
      refresh: vi.fn(async () => {}),
    },
    ctx: {
      backend: { invoke },
      nav: { openSurface: vi.fn() },
    },
  } as unknown as NexusUi;
  return { ui, invoke };
}

describe("useMachinesDevices architecture and shared stores", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    cleanup();
    while (cleanups.length) cleanups.pop()?.();
  });

  it("shares one DevicesStore read and one PeerLinksStore read across two mounted viewers", async () => {
    const { ui } = makeMockUi();
    let invalidatePeers: (() => void) | null = null;
    const readDevices = vi.fn(async () => ({
      overview: {
        nodeId: "n_1",
        keyEpoch: 1,
        signingFingerprint: "fp_1",
        publicKeySpkiB64: "pk",
        remoteAccess: {
          enabled: false,
          carrierMode: "direct" as const,
          publicUrl: null,
          relayUrl: null,
          policyRevision: 1,
          updatedAt: 1,
        },
        devices: [],
        enrollments: [],
      },
      ownerAuth: null,
    }));
    const readLinksAndInvites = vi.fn(async () => ({
      localNode: "workstation",
      ownerName: "Operator",
      fingerprint: "fp_1",
      localNexusVersion: "0.3.3",
      links: [],
      invites: [],
    }));
    const readLinkDetail = vi.fn(async () => null);

    const devicesAdapter: DevicesAdapter = {
      readDevices,
      subscribeInvalidation: () => () => {},
    };
    const peerLinksAdapter: PeerLinksAdapter = {
      readLinksAndInvites,
      readLinkDetail,
      subscribeInvalidation: (listener) => {
        invalidatePeers = listener;
        return () => {
          invalidatePeers = null;
        };
      },
    };

    setDevicesStoreForTest(ui, new DevicesStore(devicesAdapter));
    setPeerLinksStoreForTest(ui, new PeerLinksStore(peerLinksAdapter));
    cleanups.push(() => {
      setDevicesStoreForTest(ui, null);
      setPeerLinksStoreForTest(ui, null);
    });

    let hookA: ReturnType<typeof useMachinesDevices> | null = null;
    let hookB: ReturnType<typeof useMachinesDevices> | null = null;

    function ViewerA() {
      hookA = useMachinesDevices(ui);
      return <div>{hookA.state.model.thisComputer.name}</div>;
    }
    function ViewerB() {
      hookB = useMachinesDevices(ui);
      return <div>{hookB.state.model.connectedCount}</div>;
    }

    await act(async () => {
      render(
        <>
          <ViewerA />
          <ViewerB />
        </>,
      );
      await Promise.resolve();
    });

    expect(readDevices).toHaveBeenCalledTimes(1);
    expect(readLinksAndInvites).toHaveBeenCalledTimes(1);
    expect(hookA!.state.model.thisComputer.name).toBe("workstation");
    expect(hookB!.state.model.connectedCount).toBe(0);

    // Event-driven renewal on peer-links.changed invalidation
    await act(async () => {
      invalidatePeers?.();
      await Promise.resolve();
    });
    expect(readLinksAndInvites).toHaveBeenCalledTimes(2);

    // Data snapshot contains zero functions.
    for (const value of Object.values(hookA!.state.model)) {
      expect(typeof value).not.toBe("function");
    }
  });

  it("makes zero Gateway calls in local bridge mode and clears stale Gateway devices/links on switch", async () => {
    let snap = {
      loading: false,
      gatewayOffline: false,
      status: {
        connected: true,
        gatewayUrl: "bridge://local",
        recordingMode: "bridge",
        writeAuthenticated: true,
      } as NexusSnapshot["status"],
      members: [],
      runtimes: [],
      threads: [],
      sourceEpoch: 1,
    } as unknown as NexusSnapshot;
    const listeners = new Set<() => void>();
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === "devices_overview") {
        return {
          nodeId: "n_gw",
          keyEpoch: 1,
          signingFingerprint: "fp_gw",
          publicKeySpkiB64: "pk",
          remoteAccess: {
            enabled: false,
            carrierMode: "direct",
            publicUrl: null,
            relayUrl: null,
            policyRevision: 1,
            updatedAt: 1,
          },
          devices: [
            {
              deviceId: "dev_1",
              label: "Phone",
              deviceKind: "phone",
              role: "device",
              status: "active",
              scopes: ["agents:read"],
              createdAt: 1,
              approvedAt: 1,
              lastSeenAt: 1,
            },
          ],
          enrollments: [],
        };
      }
      if (cmd === "owner_auth_state") {
        return { nodeId: "n_gw", keyEpoch: 1, ownerEnrolled: false, remoteAccessEnabled: false };
      }
      if (cmd === "links_list") {
        return {
          node: "desk",
          ownerName: "Operator",
          fingerprint: "fp_gw",
          localNexusVersion: "0.3.9",
          links: [
            {
              node: "peer-1",
              mode: "owner",
              status: "connected",
              connected: true,
              remoteAgentCount: 1,
            },
          ],
        };
      }
      if (cmd === "link_invites_list") {
        return { invites: [] };
      }
      return {};
    });
    const ui = {
      store: {
        getSnapshot: () => snap,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        refresh: vi.fn(async () => {}),
      },
      ctx: {
        backend: { invoke },
        nav: { openSurface: vi.fn() },
      },
    } as unknown as NexusUi;

    const devicesStore = new DevicesStore(createLegacyDevicesAdapter(ui));
    const peerLinksStore = new PeerLinksStore(createLegacyPeerLinksAdapter(ui));
    setDevicesStoreForTest(ui, devicesStore);
    setPeerLinksStoreForTest(ui, peerLinksStore);
    cleanups.push(() => {
      setDevicesStoreForTest(ui, null);
      setPeerLinksStoreForTest(ui, null);
    });

    const unsubD = devicesStore.subscribe(() => {});
    const unsubP = peerLinksStore.subscribe(() => {});
    cleanups.push(unsubD, unsubP);

    await act(async () => {
      devicesStore.ensureLoaded();
      peerLinksStore.ensureLoaded();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(devicesStore.getSnapshot().status).toBe("unavailable");
    expect(peerLinksStore.getSnapshot().status).toBe("unavailable");

    // Turn Gateway on -> loads devices & links once.
    await act(async () => {
      snap = {
        ...snap,
        sourceEpoch: 2,
        status: {
          connected: true,
          gatewayUrl: "http://127.0.0.1:4100",
          recordingMode: "gateway",
          writeAuthenticated: true,
        } as NexusSnapshot["status"],
      } as unknown as NexusSnapshot;
      for (const listener of [...listeners]) listener();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(devicesStore.getSnapshot().overview?.devices).toHaveLength(1);
    expect(peerLinksStore.getSnapshot().links).toHaveLength(1);
    invoke.mockClear();

    // Turn Gateway off (back to bridge://local) -> clears stale devices & links with zero calls.
    await act(async () => {
      snap = {
        ...snap,
        sourceEpoch: 3,
        status: {
          connected: true,
          gatewayUrl: "bridge://local",
          recordingMode: "bridge",
          writeAuthenticated: true,
        } as NexusSnapshot["status"],
      } as unknown as NexusSnapshot;
      for (const listener of [...listeners]) listener();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(devicesStore.getSnapshot().overview).toBeNull();
    expect(peerLinksStore.getSnapshot().links).toEqual([]);
  });
});
