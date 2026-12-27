// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentAccountStore,
  setAgentAccountStoreForTest,
} from "./agentAccountStore";
import { ACCOUNTS_CHANGED } from "./nexusManagerApi";
import {
  moveAgentToAccountCommand,
  moveAllAgentsToAccountCommand,
  refreshAllAccountsUsageCommand,
} from "./providerManagementCommands";
import type { NexusUi } from "./runtime";

function makeMockUi(
  invoke: (cmd: string, payload?: Record<string, unknown>) => Promise<unknown> = vi.fn(
    async () => ({}),
  ),
) {
  return {
    store: {
      getSnapshot: () => ({ sourceEpoch: 1 }),
      subscribe: () => () => {},
    },
    ctx: {
      backend: { invoke },
      nav: { openSurface: vi.fn() },
    },
  } as unknown as NexusUi;
}

describe("providerManagementCommands", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  it("moves one agent through the shared AgentAccountStore.attachAccount", async () => {
    const ui = makeMockUi();
    const attachAccount = vi.fn(async () => {});
    const store = new AgentAccountStore({
      readAccounts: async () => ({ providerAvailable: true, accounts: [] }),
      attachAccount,
      subscribeInvalidation: () => () => {},
    });
    setAgentAccountStoreForTest(ui, store);
    cleanups.push(() => setAgentAccountStoreForTest(ui, null));

    await moveAgentToAccountCommand(ui, "agent-1", "acc-target");

    expect(attachAccount).toHaveBeenCalledTimes(1);
    expect(attachAccount).toHaveBeenCalledWith("agent-1", "acc-target");
  });

  it("continues moving remaining agents after a failure, notifies ACCOUNTS_CHANGED, and reports both outcomes", async () => {
    const ui = makeMockUi();
    const attachAccount = vi.fn(async (agentId: string) => {
      if (agentId === "agent-2") {
        throw new Error("Bearer secret_token_xyz gateway rejected");
      }
    });
    const store = new AgentAccountStore({
      readAccounts: async () => ({ providerAvailable: true, accounts: [] }),
      attachAccount,
      subscribeInvalidation: () => () => {},
    });
    setAgentAccountStoreForTest(ui, store);
    cleanups.push(() => setAgentAccountStoreForTest(ui, null));

    const notified = vi.fn();
    window.addEventListener(ACCOUNTS_CHANGED, notified);
    cleanups.push(() => window.removeEventListener(ACCOUNTS_CHANGED, notified));

    const result = await moveAllAgentsToAccountCommand(
      ui,
      ["agent-1", "agent-2", "agent-3"],
      "acc-target",
    );

    expect(attachAccount).toHaveBeenCalledTimes(3);
    expect(result.succeeded).toEqual(["agent-1", "agent-3"]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.agentId).toBe("agent-2");
    expect(result.failed[0]!.reason).not.toContain("secret_token_xyz");
    expect(notified).toHaveBeenCalled();
  });

  it("reports which accounts failed during refreshAllAccountsUsageCommand and still notifies ACCOUNTS_CHANGED", async () => {
    const invoke = vi.fn(async (_cmd: string, payload?: Record<string, unknown>) => {
      if (payload?.id === "acc-bad" || payload?.accountId === "acc-bad") {
        throw new Error("provider timed out");
      }
      return { ok: true };
    });
    const ui = makeMockUi(invoke);

    const notified = vi.fn();
    window.addEventListener(ACCOUNTS_CHANGED, notified);
    cleanups.push(() => window.removeEventListener(ACCOUNTS_CHANGED, notified));

    const result = await refreshAllAccountsUsageCommand(ui, [
      "acc-ok",
      "acc-bad",
      "acc-ok-2",
    ]);

    expect(result.succeeded).toEqual(["acc-ok", "acc-ok-2"]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.accountId).toBe("acc-bad");
    expect(result.failed[0]!.reason.length).toBeGreaterThan(0);
    expect(notified).toHaveBeenCalledTimes(1);
  });
});
