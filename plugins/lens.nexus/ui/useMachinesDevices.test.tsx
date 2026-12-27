// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from "vitest";
import { act, render, cleanup } from "@testing-library/react";
import { useMachinesDevices } from "./useMachinesDevices";
import {
  DevicesStore,
  setDevicesStoreForTest,
  type DevicesAdapter,
} from "./devicesStore";
import {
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
});
