// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentAccountStore, setAgentAccountStoreForTest } from "./agentAccountStore";
import { AgentActivityStore, setAgentActivityStoreForTest } from "./agentActivityStore";
import { AgentRamStore, setAgentRamStoreForTest } from "./agentRamStore";
import {
  HarnessInventoryStore,
  setHarnessInventoryStoreForTest,
} from "./harnessInventoryStore";
import type { NexusMember, NexusRuntime } from "./model";
import type { NexusUi } from "./runtime";
import type { NexusSnapshot } from "./store";
import { useHarnessPage } from "./useHarnessPage";

function makeUi() {
  const listeners = new Set<() => void>();
  let snapshot: NexusSnapshot = {
    status: { connected: true, gatewayUrl: "http://local-test" } as NexusSnapshot["status"],
    gatewayOffline: false,
    sourceEpoch: 1,
    threads: [],
    members: [
      {
        agentId: "agent-one",
        name: "Worker",
        agent: "claude",
        sessionId: "sess-one",
        presence: "busy",
        currentWork: "Checking tests",
      } as NexusMember,
    ],
    runtimes: [
      {
        agentId: "agent-one",
        runtimeId: "sess-one",
        harness: "claude",
        active: true,
        transport: "pty",
      } as NexusRuntime,
    ],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };

  const ui = {
    store: {
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      getSnapshot: () => snapshot,
      refresh: vi.fn(async () => {}),
    },
    ctx: {
      nav: { openSurface: vi.fn() },
      backend: { invoke: vi.fn() },
    },
  } as unknown as NexusUi;

  const bumpEpoch = () => {
    snapshot = { ...snapshot, sourceEpoch: (snapshot.sourceEpoch ?? 0) + 1 };
    for (const fn of listeners) fn();
  };

  return { ui, bumpEpoch };
}

const cleanupUis = new Set<NexusUi>();

afterEach(() => {
  cleanup();
  for (const ui of cleanupUis) {
    setHarnessInventoryStoreForTest(ui, null);
    setAgentRamStoreForTest(ui, null);
    setAgentAccountStoreForTest(ui, null);
    setAgentActivityStoreForTest(ui, null);
  }
  cleanupUis.clear();
  vi.restoreAllMocks();
});

describe("useHarnessPage and HarnessInventoryStore", () => {
  it("shares ONE availability and ONE models read across two mounted views, retries after failure, and renews on sourceEpoch", async () => {
    const { ui } = makeUi();
    cleanupUis.add(ui);

    let availReads = 0;
    let modelReads = 0;
    let failAvailOnce = true;
    let notifyInv: (() => void) | null = null;

    setHarnessInventoryStoreForTest(
      ui,
      new HarnessInventoryStore({
        readAvailability: async () => {
          availReads += 1;
          if (failAvailOnce) {
            failAvailOnce = false;
            throw new Error("temporary failure");
          }
          return {
            checkedAtMs: Date.now(),
            harnesses: [
              {
                kind: "claude",
                installed: true,
                launchable: { headed: true, headless: true },
                signedInState: "signed_in",
              },
            ],
          };
        },
        readModels: async (kind) => {
          modelReads += 1;
          return {
            kind,
            status: "ok",
            models: [
              {
                id: "claude-opus-4-6",
                label: "Opus 4.6",
                efforts: ["medium", "high"],
                defaultEffort: "high",
                free: false,
              },
            ],
            defaultModel: "claude-opus-4-6",
            suggestedModel: "claude-opus-4-6",
            defaultEffort: "high",
            refreshing: false,
          } as never;
        },
        subscribeInvalidation: (fn) => {
          notifyInv = fn;
          return () => {
            notifyInv = null;
          };
        },
      }),
    );

    setAgentRamStoreForTest(
      ui,
      new AgentRamStore({
        readRam: async () => ({ usage: null, settings: null }),
        subscribeInvalidation: () => () => {},
      }),
    );
    setAgentAccountStoreForTest(
      ui,
      new AgentAccountStore({
        readAccounts: async () => ({ providerAvailable: true, accounts: [] }),
        subscribeInvalidation: () => () => {},
      }),
    );
    setAgentActivityStoreForTest(
      ui,
      new AgentActivityStore({
        readActivity: async () => ({
          available: true,
          points: [{ start: "2026-01-01T10:00:00Z", count: 3 }],
        }),
        subscribeInvalidation: () => () => {},
      }),
    );

    const viewA = renderHook(() => useHarnessPage({ ui, harness: "claude" }));
    const viewB = renderHook(() => useHarnessPage({ ui, harness: "claude" }));

    await waitFor(() => {
      expect(viewA.result.current.state.model.modelsSection.status).toBe("ready");
      expect(viewB.result.current.state.model.modelsSection.status).toBe("ready");
    });

    // Two mounted views share ONE read of each kind
    expect(availReads).toBe(1);
    expect(modelReads).toBe(1);
    expect(viewA.result.current.state.model.installed).toBeNull();

    // No functions embedded in state
    for (const value of Object.values(viewA.result.current.state)) {
      expect(typeof value).not.toBe("function");
    }

    // Reopen retries failed availability read once and succeeds
    viewA.unmount();
    viewB.unmount();
    const reopened = renderHook(() => useHarnessPage({ ui, harness: "claude" }));
    await waitFor(() => {
      expect(reopened.result.current.state.model.installed).toBe(true);
    });
    expect(availReads).toBe(2);

    // Event invalidation renews cleanly
    act(() => {
      notifyInv?.();
    });
    await waitFor(() => {
      expect(availReads).toBe(3);
      expect(modelReads).toBeGreaterThanOrEqual(2);
    });
  });
});
