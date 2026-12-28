// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AgentAccountStore, setAgentAccountStoreForTest } from "./agentAccountStore";
import type { AccountView } from "./nexusManagerApi";
import { OperatorProfileStore } from "./operatorProfileStore";
import { ProfileAccountsSection } from "./ProfileAccountsSection";
import type { NexusUi } from "./runtime";

afterEach(() => {
  cleanup();
});

function makeAccount(
  overrides: Partial<AccountView> & Pick<AccountView, "id" | "label" | "harness">,
): AccountView {
  return {
    profileMode: "isolated",
    expectedHandle: null,
    status: "active",
    signinHint: null,
    configVersion: 1,
    configDrifted: false,
    authRevision: 1,
    lastVerifiedAt: null,
    attachedIdentities: [],
    usage: { windows: [], stale: false },
    ...overrides,
  };
}

function createFakeUi(accounts: readonly AccountView[], providerAvailable: boolean) {
  const members = [
    { agentId: "a_1", name: "builder", kind: "agent", presence: "online", agent: "antigravity" },
    { agentId: "a_2", name: "reviewer", kind: "agent", presence: "online", agent: "antigravity" },
  ];
  const listeners = new Set<() => void>();
  const storeSnapshot = {
    status: { connected: true, gatewayUrl: "http://127.0.0.1:4100", writeAuthenticated: true },
    members,
    runtimes: [],
    threads: [],
    sourceEpoch: 1,
    gatewayOffline: false,
  };
  const ui = {
    store: {
      getSnapshot: () => storeSnapshot,
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => void listeners.delete(fn);
      },
    },
    ctx: {
      backend: {
        invoke: vi.fn(async (cmd: string) => {
          if (cmd === "accounts_removal") {
            return {
              removable: true,
              revision: 1,
              onlyCopyInFolder: false,
              agents: [{ agentId: "a_1", name: "builder", running: false }],
            };
          }
          return {};
        }),
      },
    },
  } as unknown as NexusUi;

  const store = new AgentAccountStore({
    readAccounts: async () => ({
      providerAvailable,
      canRemove: true,
      accounts,
    }),
    subscribeInvalidation: () => () => undefined,
  });
  setAgentAccountStoreForTest(ui, store);
  return { ui, store };
}

describe("ProfileAccountsSection", () => {
  it("disappears completely when the accounts provider is unavailable", async () => {
    const { ui } = createFakeUi([], false);
    const { container } = render(<ProfileAccountsSection ui={ui} />);
    await new Promise((r) => setTimeout(r, 10));
    expect(container.querySelector('[data-testid="profile-accounts-section"]')).toBeNull();
  });

  it("sorts programs and accounts needing sign-in first and caps both at 3 with Show all", async () => {
    const accounts: AccountView[] = [
      makeAccount({
        id: "ag1",
        label: "personal",
        harness: "antigravity",
        status: "active",
        expectedHandle: "owner@example.com",
        attachedIdentities: [
          { agentId: "a_1", name: "builder", presence: "online" },
          { agentId: "a_2", name: "reviewer", presence: "online" },
        ],
      }),
      makeAccount({
        id: "ag2",
        label: "work",
        harness: "antigravity",
        status: "active",
        expectedHandle: "work@example.com",
      }),
      makeAccount({
        id: "ag3",
        label: "studio",
        harness: "antigravity",
        status: "active",
        expectedHandle: "studio@example.com",
      }),
      makeAccount({
        id: "ag4",
        label: "expired-laptop",
        harness: "antigravity",
        status: "pending_signin",
      }),
      makeAccount({
        id: "cl1",
        label: "claude-main",
        harness: "claude",
        status: "active",
        expectedHandle: "owner@example.com",
      }),
      makeAccount({
        id: "cx1",
        label: "codex-default",
        harness: "codex",
        status: "active",
      }),
      makeAccount({
        id: "oc1",
        label: "opencode-default",
        harness: "opencode",
        status: "active",
      }),
    ];
    const { ui } = createFakeUi(accounts, true);
    render(<ProfileAccountsSection ui={ui} />);

    await screen.findByText("Your accounts");
    // Needs sign-in account is never hidden behind the 3-account cap
    expect(screen.getByText("expired-laptop")).toBeTruthy();
    expect(screen.getByText("Signed out")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show all 4 accounts" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show all 4 programs" })).toBeTruthy();

    // Expanding shows the 4th program and 4th account
    fireEvent.click(screen.getByRole("button", { name: "Show all 4 programs" }));
    expect(screen.getByText("OpenCode")).toBeTruthy();
  });

  it("replaces profile state across Gateway switches even when identity ID matches and revision is lower", async () => {
    const listeners = new Set<() => void>();
    let snap = {
      status: {
        connected: true,
        gatewayUrl: "http://127.0.0.1:4100",
        sourceGeneration: "gen-a",
        writeAuthenticated: true,
      },
      members: [],
      runtimes: [],
      threads: [],
      sourceEpoch: 1,
      gatewayOffline: false,
    };
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "operator_profile_get") {
        if (args?.expectedGatewayUrl === "http://127.0.0.1:4100") {
          return {
            id: "h_shared",
            internalName: "owner-a",
            displayName: "Gateway A",
            name: "Gateway A",
            avatar: null,
            email: "a@example.com",
            revision: 5,
            source: "http://127.0.0.1:4100",
          };
        }
        return {
          id: "h_shared",
          internalName: "owner-b",
          displayName: "Gateway B",
          name: "Gateway B",
          avatar: null,
          email: "b@example.com",
          revision: 2,
          source: "http://127.0.0.1:4200",
        };
      }
      return { devices: [] };
    });
    const ui = {
      store: {
        getSnapshot: () => snap,
        subscribe: (fn: () => void) => {
          listeners.add(fn);
          return () => void listeners.delete(fn);
        },
      },
      ctx: { backend: { invoke } },
    } as unknown as NexusUi;

    const store = new OperatorProfileStore(ui);
    const unsub = store.subscribe(() => undefined);
    try {
      await waitFor(() => expect(store.getSnapshot().profile?.name).toBe("Gateway A"));
      expect(store.getSnapshot().profile?.revision).toBe(5);

      snap = {
        ...snap,
        status: {
          connected: true,
          gatewayUrl: "http://127.0.0.1:4200",
          sourceGeneration: "gen-b",
          writeAuthenticated: true,
        },
        sourceEpoch: 2,
      };
      for (const fn of listeners) fn();

      await waitFor(() => expect(store.getSnapshot().profile?.name).toBe("Gateway B"));
      expect(store.getSnapshot().profile?.source).toBe("http://127.0.0.1:4200");
      expect(store.getSnapshot().profile?.revision).toBe(2);
    } finally {
      unsub();
      store.dispose();
    }
  });

  it("never leaks raw backend errors into profile snapshots or save rejections and scrubs PII from logs", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const snap = {
      status: {
        connected: true,
        gatewayUrl: "http://127.0.0.1:4100",
        sourceGeneration: "gen-err",
        writeAuthenticated: true,
        localOperatorName: "Q",
      },
      sourceEpoch: 1,
      gatewayOffline: false,
    };
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === "operator_profile_get") {
        throw new Error(
          "nexus gateway 404 on /api/v1/identities/resolve for Q privateprefix'owner@example.com privateprefix?owner@example.com privateprefix{owner@example.com privateprefix.owner@example.com: {\"owner\":\"Q\",\"email\":\"privateprefix'owner@example.com\"}",
        );
      }
      if (cmd === "operator_profile_update") {
        throw new Error(
          "nexus gateway 500 on http://127.0.0.1:4100/api/v1/agents/h_1/metadata for privateprefix'owner@example.com privateprefix?owner@example.com privateprefix{owner@example.com privateprefix.owner@example.com Q Owner",
        );
      }
      throw new Error("Gateway link scope changed before dispatch");
    });
    const ui = {
      store: {
        getSnapshot: () => snap,
        subscribe: () => () => undefined,
      },
      ctx: { backend: { invoke } },
    } as unknown as NexusUi;

    const store = new OperatorProfileStore(ui);
    const unsub = store.subscribe(() => undefined);
    try {
      await waitFor(() =>
        expect(store.getSnapshot().error).toBe("Your profile can't be read right now."),
      );
      expect(store.getSnapshot().error).not.toMatch(/gateway|404|resolve/i);

      await waitFor(() =>
        expect(store.getSnapshot().devicesError).toBe("Your devices can't be read right now."),
      );
      expect(store.getSnapshot().devicesError).not.toMatch(/gateway|dispatch/i);

      await expect(
        store.updateProfile({ email: "privateprefix'owner@example.com", displayName: "Q" }),
      ).rejects.toThrow("That could not be saved. Try again.");

      const logged = warnSpy.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(logged).toContain("/api/v1/identities/resolve");
      expect(logged).not.toContain("privateprefix");
      expect(logged).not.toContain("owner@example.com");
      expect(logged).not.toContain("@example.com");
      expect(logged).not.toMatch(/(?<![A-Za-z0-9])Q(?![A-Za-z0-9])/);
      expect(logged).not.toContain('"owner"');

      // Initial load with overlapping localOperatorName="Owner" and no cached email must not split email redaction.
      warnSpy.mockClear();
      const overlapUi = {
        store: {
          getSnapshot: () => ({
            ...snap,
            status: { ...snap.status, localOperatorName: "Owner" },
          }),
          subscribe: () => () => undefined,
        },
        ctx: {
          backend: {
            invoke: vi.fn(async (cmd: string) => {
              if (cmd === "operator_profile_get") {
                throw new Error(
                  "nexus gateway 500 on /api/v1/identities/resolve for privateprefix.owner@example.com",
                );
              }
              return { devices: [] };
            }),
          },
        },
      } as unknown as NexusUi;
      const overlapStore = new OperatorProfileStore(overlapUi);
      const unsubOverlap = overlapStore.subscribe(() => undefined);
      try {
        await waitFor(() =>
          expect(overlapStore.getSnapshot().error).toBe("Your profile can't be read right now."),
        );
        const overlapLog = warnSpy.mock.calls.map((args) => args.join(" ")).join("\n");
        expect(overlapLog).toContain("/api/v1/identities/resolve");
        expect(overlapLog).not.toContain("privateprefix");
        expect(overlapLog).not.toContain("@example.com");
      } finally {
        unsubOverlap();
        overlapStore.dispose();
      }
    } finally {
      unsub();
      store.dispose();
      warnSpy.mockRestore();
    }
  });
});
