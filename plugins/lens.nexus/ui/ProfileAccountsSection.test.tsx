// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentAccountStore, setAgentAccountStoreForTest } from "./agentAccountStore";
import { ACCOUNTS_CHANGED, type AccountView } from "./nexusManagerApi";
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

  it("orders signed-in programs first by most agents then name, with signed-out programs last", async () => {
    const accounts: AccountView[] = [
      makeAccount({ id: "oc1", label: "opencode-default", harness: "opencode", status: "pending_signin" }),
      makeAccount({ id: "hm1", label: "hermes-default", harness: "hermes", status: "pending_signin" }),
      makeAccount({
        id: "cx1",
        label: "codex-main",
        harness: "codex",
        status: "active",
        attachedIdentities: [{ agentId: "a_1", name: "builder", presence: "online" }],
      }),
      makeAccount({
        id: "cl1",
        label: "claude-main",
        harness: "claude",
        status: "active",
        attachedIdentities: [
          { agentId: "a_1", name: "builder", presence: "online" },
          { agentId: "a_2", name: "reviewer", presence: "online" },
          { agentId: "a_3", name: "planner", presence: "online" },
        ],
      }),
      makeAccount({
        id: "ag1",
        label: "personal",
        harness: "antigravity",
        status: "active",
        attachedIdentities: [{ agentId: "a_4", name: "tester", presence: "online" }],
      }),
    ];
    const { ui } = createFakeUi(accounts, true);
    render(<ProfileAccountsSection ui={ui} />);

    await screen.findByText("Your accounts");
    fireEvent.click(screen.getByRole("button", { name: "Show all 5 programs" }));
    const headings = [...document.querySelectorAll(".lens-yp-har .lens-yp-fold b")].map((el) => el.textContent);
    // Signed-in first: Claude (3 agents), then Antigravity & Codex (1 agent each, alphabetical), then signed-out (Hermes, OpenCode).
    expect(headings).toEqual(["Claude Code", "Antigravity", "Codex", "Hermes", "OpenCode"]);
  });

  it("orders signed-in accounts first by most agents inside a program", async () => {
    const accounts: AccountView[] = [
      makeAccount({ id: "ag1", label: "idle-account", harness: "antigravity", status: "active" }),
      makeAccount({
        id: "ag2",
        label: "heavy-account",
        harness: "antigravity",
        status: "active",
        attachedIdentities: [
          { agentId: "a_1", name: "builder", presence: "online" },
          { agentId: "a_2", name: "reviewer", presence: "online" },
          { agentId: "a_3", name: "planner", presence: "online" },
        ],
      }),
      makeAccount({
        id: "ag3",
        label: "light-account",
        harness: "antigravity",
        status: "active",
        attachedIdentities: [{ agentId: "a_4", name: "tester", presence: "online" }],
      }),
    ];
    const { ui } = createFakeUi(accounts, true);
    render(<ProfileAccountsSection ui={ui} />);

    await screen.findByText("heavy-account");
    const labels = [...document.querySelectorAll(".lens-yp-har li b")].map((el) => el.textContent);
    expect(labels).toEqual(["heavy-account", "light-account", "idle-account"]);
  });

  it("renders signed-out accounts with no agents as quiet grey Not signed in behind Show all", async () => {
    const accounts: AccountView[] = [
      makeAccount({ id: "ag1", label: "acct-one", harness: "antigravity", status: "active", attachedIdentities: [{ agentId: "a_1", name: "builder", presence: "online" }] }),
      makeAccount({ id: "ag2", label: "acct-two", harness: "antigravity", status: "active" }),
      makeAccount({ id: "ag3", label: "acct-three", harness: "antigravity", status: "active" }),
      makeAccount({ id: "ag4", label: "unused-off", harness: "antigravity", status: "pending_signin" }),
    ];
    const { ui } = createFakeUi(accounts, true);
    render(<ProfileAccountsSection ui={ui} />);

    await screen.findByText("acct-one");
    // Signed-out account with 0 agents lies behind "Show all"
    expect(screen.queryByText("unused-off")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all 4 accounts" }));
    const row = screen.getByText("unused-off").closest("li")!;
    expect(row.className).toContain("lens-yp-off-quiet");
    expect(row.className).not.toContain("lens-yp-off ");
    expect(row.querySelector(".lens-yp-bad")).toBeNull();
    expect(row.textContent).toContain("Not signed in");
  });

  it("keeps signed-out accounts used by agents red after signed-in ones and never hides them behind Show all", async () => {
    const accounts: AccountView[] = [
      makeAccount({ id: "ag1", label: "acct-a", harness: "antigravity", status: "active", attachedIdentities: [{ agentId: "a_1", name: "builder", presence: "online" }, { agentId: "a_2", name: "reviewer", presence: "online" }] }),
      makeAccount({ id: "ag2", label: "acct-b", harness: "antigravity", status: "active", attachedIdentities: [{ agentId: "a_3", name: "planner", presence: "online" }] }),
      makeAccount({ id: "ag3", label: "acct-c", harness: "antigravity", status: "active" }),
      makeAccount({ id: "ag4", label: "acct-d", harness: "antigravity", status: "active" }),
      makeAccount({
        id: "ag5",
        label: "expired-active",
        harness: "antigravity",
        status: "pending_signin",
        attachedIdentities: [
          { agentId: "a_4", name: "worker-1", presence: "online" },
          { agentId: "a_5", name: "worker-2", presence: "online" },
          { agentId: "a_6", name: "worker-3", presence: "online" },
        ],
      }),
    ];
    const { ui } = createFakeUi(accounts, true);
    render(<ProfileAccountsSection ui={ui} />);

    await screen.findByText("acct-a");
    // Visible without expanding "Show all", stands after the 3 signed-in ones, red with exact count copy.
    const labels = [...document.querySelectorAll(".lens-yp-har li b")].map((el) => el.textContent);
    expect(labels).toEqual(["acct-a", "acct-b", "acct-c", "expired-active"]);
    const row = screen.getByText("expired-active").closest("li")!;
    expect(row.className).toContain("lens-yp-off");
    expect(row.querySelector(".lens-yp-bad")?.textContent).toBe("3 agents need a new sign-in");
    expect(screen.getByRole("button", { name: "Show all 5 accounts" })).toBeTruthy();
  });

  it("keeps order frozen while live agent counts change and re-sorts after removal", async () => {
    let liveAccounts: AccountView[] = [
      makeAccount({
        id: "ag1",
        label: "first-acct",
        harness: "antigravity",
        status: "active",
        attachedIdentities: [
          { agentId: "a_1", name: "builder", presence: "online" },
          { agentId: "a_2", name: "reviewer", presence: "online" },
        ],
      }),
      makeAccount({
        id: "ag2",
        label: "second-acct",
        harness: "antigravity",
        status: "active",
        attachedIdentities: [{ agentId: "a_3", name: "planner", presence: "online" }],
      }),
      makeAccount({
        id: "ag3",
        label: "third-acct",
        harness: "antigravity",
        status: "active",
      }),
    ];
    const invalidators = new Set<() => void>();
    const triggerInvalidation = () => {
      for (const fn of invalidators) fn();
    };
    const store = new AgentAccountStore({
      readAccounts: async () => ({ providerAvailable: true, canRemove: true, accounts: liveAccounts }),
      subscribeInvalidation: (fn) => {
        invalidators.add(fn);
        return () => { invalidators.delete(fn); };
      },
    });
    const nexusSnapshot = {
      status: { connected: true, gatewayUrl: "http://127.0.0.1:4100", writeAuthenticated: true },
      members: [],
      runtimes: [],
      threads: [],
      sourceEpoch: 1,
      gatewayOffline: false,
    };
    const ui = {
      store: {
        getSnapshot: () => nexusSnapshot,
        subscribe: () => () => undefined,
      },
      ctx: {
        backend: {
          invoke: vi.fn(async (cmd: string) => {
            if (cmd === "accounts_removal") {
              return { removable: true, revision: 1, onlyCopyInFolder: false, agents: [] };
            }
            if (cmd === "accounts_remove") {
              liveAccounts = liveAccounts.filter((a) => a.id !== "ag1");
              return { outcome: "removed", folderRemoved: true };
            }
            return {};
          }),
        },
      },
    } as unknown as NexusUi;
    setAgentAccountStoreForTest(ui, store);

    render(<ProfileAccountsSection ui={ui} />);
    await screen.findByText("first-acct");
    expect([...document.querySelectorAll(".lens-yp-har li b")].map((el) => el.textContent)).toEqual([
      "first-acct",
      "second-acct",
      "third-acct",
    ]);

    // Live agent activity flips counts so third-acct now has the most agents -> order MUST NOT jump!
    liveAccounts = [
      makeAccount({ id: "ag1", label: "first-acct", harness: "antigravity", status: "active" }),
      makeAccount({
        id: "ag2",
        label: "second-acct",
        harness: "antigravity",
        status: "active",
        attachedIdentities: [{ agentId: "a_1", name: "builder", presence: "online" }],
      }),
      makeAccount({
        id: "ag3",
        label: "third-acct",
        harness: "antigravity",
        status: "active",
        attachedIdentities: [
          { agentId: "a_2", name: "reviewer", presence: "online" },
          { agentId: "a_3", name: "planner", presence: "online" },
          { agentId: "a_4", name: "tester", presence: "online" },
        ],
      }),
    ];
    triggerInvalidation();
    await waitFor(() => expect(screen.getByText("3 agents")).toBeTruthy());
    expect([...document.querySelectorAll(".lens-yp-har li b")].map((el) => el.textContent)).toEqual([
      "first-acct",
      "second-acct",
      "third-acct",
    ]);

    // Removing first-acct triggers a re-sort once the refreshed account list arrives -> third-acct moves above second-acct!
    const onAccountsChanged = () => triggerInvalidation();
    window.addEventListener(ACCOUNTS_CHANGED, onAccountsChanged);
    try {
      const removeButtons = screen.getAllByRole("button", { name: "Remove" });
      fireEvent.click(removeButtons[0]!);
      await screen.findByTestId("nexus-remove-account");
      const dialog = screen.getByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
      await waitFor(() =>
        expect([...document.querySelectorAll(".lens-yp-har li b")].map((el) => el.textContent)).toEqual([
          "third-acct",
          "second-acct",
        ]),
      );
    } finally {
      window.removeEventListener(ACCOUNTS_CHANGED, onAccountsChanged);
    }
  });

  it("starts programs without a signed-in account folded and signed-in programs open", async () => {
    const accounts: AccountView[] = [
      makeAccount({ id: "cl1", label: "claude-main", harness: "claude", status: "active" }),
      makeAccount({ id: "oc1", label: "opencode-idle", harness: "opencode", status: "pending_signin" }),
    ];
    const { ui } = createFakeUi(accounts, true);
    render(<ProfileAccountsSection ui={ui} />);

    await screen.findByText("Claude Code");
    const claudeBtn = document.querySelector<HTMLButtonElement>('[data-provider="claude"] .lens-yp-fold')!;
    const openCodeBtn = document.querySelector<HTMLButtonElement>('[data-provider="opencode"] .lens-yp-fold')!;
    expect(claudeBtn.getAttribute("aria-expanded")).toBe("true");
    expect(openCodeBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("claude-main")).toBeTruthy();
    expect(screen.queryByText("opencode-idle")).toBeNull();

    // Expanding the folded signed-out program reveals its quiet row.
    fireEvent.click(openCodeBtn);
    expect(openCodeBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("opencode-idle")).toBeTruthy();
  });

  it("never hides a program with blocked agents behind Show all programs", async () => {
    const accounts: AccountView[] = [
      makeAccount({
        id: "cl1",
        label: "claude-main",
        harness: "claude",
        status: "active",
        attachedIdentities: [
          { agentId: "a_1", name: "builder", presence: "online" },
          { agentId: "a_2", name: "reviewer", presence: "online" },
        ],
      }),
      makeAccount({
        id: "ag1",
        label: "ag-main",
        harness: "antigravity",
        status: "active",
        attachedIdentities: [{ agentId: "a_3", name: "planner", presence: "online" }],
      }),
      makeAccount({
        id: "cx1",
        label: "codex-main",
        harness: "codex",
        status: "active",
        attachedIdentities: [{ agentId: "a_4", name: "tester", presence: "online" }],
      }),
      makeAccount({
        id: "oc1",
        label: "opencode-blocked",
        harness: "opencode",
        status: "pending_signin",
        attachedIdentities: [{ agentId: "a_5", name: "worker", presence: "online" }],
      }),
      makeAccount({
        id: "hm1",
        label: "hermes-idle",
        harness: "hermes",
        status: "pending_signin",
      }),
    ];
    const { ui } = createFakeUi(accounts, true);
    render(<ProfileAccountsSection ui={ui} />);

    await screen.findByText("Claude Code");
    // OpenCode is the 4th program but has a blocked agent, so it is shown open right away with its red warning.
    expect(screen.getByText("OpenCode")).toBeTruthy();
    expect(screen.getByText("opencode-blocked")).toBeTruthy();
    expect(screen.getAllByText(/1 agent needs a new sign-in/).length).toBeGreaterThan(0);
    // Hermes has no signed-in accounts and no blocked agents, so it remains behind Show all.
    expect(screen.queryByText("Hermes")).toBeNull();
    expect(screen.getByRole("button", { name: "Show all 5 programs" })).toBeTruthy();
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

  it("propagates owner profile capability and shareEmailWithPeers without coupling non-avatar saves to metadata revision", async () => {
    const snap = {
      status: {
        connected: true,
        gatewayUrl: "http://127.0.0.1:4100",
        sourceGeneration: "gen-owner",
        writeAuthenticated: true,
      },
      sourceEpoch: 1,
      gatewayOffline: false,
    };
    const updateCalls: Array<Record<string, unknown>> = [];
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "operator_profile_get") {
        return {
          id: "h_owner01",
          internalName: "Operator",
          displayName: null,
          name: "Operator",
          avatar: null,
          email: "operator@example.com",
          shareEmailWithPeers: false,
          ownerProfileSupported: true,
          ownerProfileUpdatedAtMs: 500,
          revision: 3,
          source: "http://127.0.0.1:4100",
        };
      }
      if (cmd === "operator_profile_update") {
        updateCalls.push({ ...(args ?? {}) });
        return {
          id: "h_owner01",
          internalName: String(args?.name ?? "Operator"),
          displayName: null,
          name: String(args?.name ?? "Operator"),
          avatar: null,
          email: "operator@example.com",
          shareEmailWithPeers: Boolean(args?.shareEmailWithPeers ?? false),
          ownerProfileSupported: true,
          ownerProfileUpdatedAtMs: 510,
          revision: 3,
          source: "http://127.0.0.1:4100",
        };
      }
      return { devices: [] };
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
        expect(store.getSnapshot().profile?.ownerProfileSupported).toBe(true),
      );
      expect(store.getSnapshot().profile?.shareEmailWithPeers).toBe(false);

      const saved = await store.updateProfile({
        name: "Renamed Operator",
        shareEmailWithPeers: true,
      });
      expect(saved.name).toBe("Renamed Operator");
      expect(saved.shareEmailWithPeers).toBe(true);
      expect(updateCalls[0]).toEqual({
        expectedGatewayUrl: "http://127.0.0.1:4100",
        expectedOwnerId: "h_owner01",
        name: "Renamed Operator",
        shareEmailWithPeers: true,
      });
      expect("expectedRevision" in (updateCalls[0] ?? {})).toBe(false);

      // Scope mismatch (source or ownerId) rejects with zero backend writes.
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await expect(
          store.updateProfile(
            { avatar: { kind: "identicon", seed: "stale-seed" } },
            { source: "http://127.0.0.1:4200", ownerId: "h_owner01" },
          ),
        ).rejects.toThrow("That could not be saved. Try again.");
        await expect(
          store.updateProfile(
            { avatar: { kind: "identicon", seed: "stale-seed" } },
            { source: "http://127.0.0.1:4100", ownerId: "h_other" },
          ),
        ).rejects.toThrow("That could not be saved. Try again.");
      } finally {
        warnSpy.mockRestore();
      }
      expect(updateCalls).toHaveLength(1);
    } finally {
      unsub();
      store.dispose();
    }
  });

  it("reads the local operator profile through Me.read over ctx.nexus.connect() when the Gateway is off", async () => {
    const listeners = new Set<() => void>();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const methods: string[] = [];
    let releaseSecondRead: (() => void) | null = null;
    let readCount = 0;

    let snap = {
      status: {
        connected: false,
        gatewayUrl: "",
        sourceGeneration: "gen-local-offline",
        writeAuthenticated: false,
      },
      members: [],
      runtimes: [],
      threads: [],
      sourceEpoch: 1,
      gatewayOffline: true,
    };

    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "operator_profile_get") {
        return {
          id: "h_remote",
          internalName: "remote-owner",
          displayName: "Remote Owner",
          name: "Remote Owner",
          avatar: null,
          email: "remote@example.com",
          revision: 9,
          source: args?.expectedGatewayUrl ?? "https://remote.example.com",
        };
      }
      return { devices: [] };
    });

    const connect = vi.fn(async () => {
      const controller = new AbortController();
      return {
        nodeId: "node-local",
        generation: "grant-1",
        daemonBootId: "boot-local",
        capabilities: [],
        signal: controller.signal,
        current: () => !controller.signal.aborted,
        transport: {
          async write(bytes: Uint8Array) {
            const call = JSON.parse(decoder.decode(bytes)) as {
              mode: string;
              method: string;
              params: Record<string, unknown>;
            };
            methods.push(call.method);
            if (call.method === "owner.profile.get") {
              readCount += 1;
              if (readCount === 2) {
                await new Promise<void>((resolve) => {
                  releaseSecondRead = resolve;
                });
              }
              return encoder.encode(
                JSON.stringify({
                  ownerId: "h_owner_local",
                  name: "operator",
                  email: "private@example.com",
                  shareEmailWithPeers: false,
                  updatedAtMs: 1_797_000_000_000,
                }),
              );
            }
            if (call.method === "metadata.get" && call.params.entity === "agent" && call.params.id === "h_owner_local") {
              return encoder.encode(
                JSON.stringify({
                  entity: "agent",
                  id: "h_owner_local",
                  metadata: {
                    displayName: "Local Owner",
                    email: "stale-public@example.com",
                    avatar: { kind: "identicon", seed: "owner-seed" },
                  },
                  revision: 4,
                  etag: "rev-4",
                }),
              );
            }
            throw new Error(`unexpected local query ${call.method}`);
          },
        },
      };
    });

    const ui = {
      store: {
        getSnapshot: () => snap,
        subscribe: (fn: () => void) => {
          listeners.add(fn);
          return () => void listeners.delete(fn);
        },
      },
      ctx: {
        backend: { invoke },
        nexus: { connect },
      },
    } as unknown as NexusUi;

    const store = new OperatorProfileStore(ui);
    const unsub = store.subscribe(() => undefined);
    try {
      await waitFor(() => expect(store.getSnapshot().status).toBe("ready"));
      const ready = store.getSnapshot();
      expect(ready.connected).toBe(true);
      expect(ready.canEdit).toBe(false);
      expect(ready.profile).toEqual({
        id: "h_owner_local",
        internalName: "operator",
        displayName: "Local Owner",
        name: "Local Owner",
        avatar: { kind: "identicon", seed: "owner-seed" },
        email: "private@example.com",
        shareEmailWithPeers: false,
        ownerProfileSupported: true,
        ownerProfileUpdatedAtMs: 1_797_000_000_000,
        revision: 4,
        source: "bridge://local",
      });
      expect(ready.devicesStatus).toBe("unavailable");
      expect(ready.devicesError).toBeNull();
      expect(methods).toEqual(["owner.profile.get", "metadata.get"]);
      expect(invoke).not.toHaveBeenCalled();

      // Edits are rejected without invoking the Gateway when read-only (Gateway off).
      await expect(store.updateProfile({ displayName: "Edited Offline" })).rejects.toThrow(
        "That could not be saved. Try again.",
      );
      expect(invoke).not.toHaveBeenCalled();

      // Start a second local read, then switch to a remote Gateway before it resolves.
      const pendingLocal = store.refresh();
      await waitFor(() => expect(releaseSecondRead).not.toBeNull());
      snap = {
        ...snap,
        status: {
          connected: true,
          gatewayUrl: "https://remote.example.com",
          sourceGeneration: "gen-remote",
          writeAuthenticated: true,
        },
        sourceEpoch: 2,
        gatewayOffline: false,
      };
      for (const fn of listeners) fn();
      releaseSecondRead!();
      await pendingLocal;

      await waitFor(() => expect(store.getSnapshot().profile?.id).toBe("h_remote"));
      expect(store.getSnapshot().canEdit).toBe(true);
      expect(store.getSnapshot().profile?.name).toBe("Remote Owner");
      expect(store.getSnapshot().profile?.source).toBe("https://remote.example.com");
      expect(invoke).toHaveBeenCalledWith("operator_profile_get", {
        expectedGatewayUrl: "https://remote.example.com",
      });
    } finally {
      unsub();
      store.dispose();
    }
  });

  it("keeps a forwarded Gateway profile remote even while the tunnel is offline", async () => {
    const tunnel = "http://127.0.0.1:14100";
    const status = {
      gatewayUrl: tunnel, offlineGatewayUrl: "", connected: true, configured: true,
      localGatewayUrl: null, nodeId: "n_remote", writeAuthenticated: true,
    };
    const snap = { status, gatewayOffline: false, sourceEpoch: 1, statusRetryPending: false };
    const connect = vi.fn();
    const invoke = vi.fn(async (cmd: string) => cmd === "operator_profile_get"
      ? { id: "h_remote", internalName: "remote", name: "remote", source: tunnel,
          email: "remote@example.com", ownerProfileSupported: true, shareEmailWithPeers: false }
      : { devices: [] });
    const ui = {
      store: { getSnapshot: () => snap, subscribe: () => () => undefined },
      bridgeAgents: { nodeId: () => "n_local" },
      ctx: { backend: { invoke }, nexus: { connect } },
    } as unknown as NexusUi;
    const store = new OperatorProfileStore(ui);
    const off = store.subscribe(() => undefined);
    try {
      await waitFor(() => expect(store.getSnapshot().profile?.id).toBe("h_remote"));
      expect(invoke).toHaveBeenCalledWith("operator_profile_get", { expectedGatewayUrl: tunnel });
      expect(store.getSnapshot().profile?.email).toBe("remote@example.com");
      snap.statusRetryPending = true;
      expect(store.getSnapshot().profile).toBeNull();
      invoke.mockClear();
      await store.refresh();
      expect(invoke).not.toHaveBeenCalledWith("operator_profile_get", expect.anything());
      snap.statusRetryPending = false;
      await store.refresh();
      expect(store.getSnapshot().profile?.id).toBe("h_remote");
      status.connected = false;
      status.gatewayUrl = "";
      status.offlineGatewayUrl = tunnel;
      status.nodeId = "";
      status.configured = false;
      snap.gatewayOffline = true;
      await store.refresh();
      expect(store.getSnapshot().profile).toBeNull();
      expect(store.getSnapshot().canEdit).toBe(false);
      expect(connect).not.toHaveBeenCalled();
    } finally {
      off();
      store.dispose();
    }
  });

  it("drops stale local private email when source switches to remote while unsubscribed", async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let snap = {
      statusRetryPending: false,
      status: {
        connected: false,
        gatewayUrl: "",
        sourceGeneration: "gen-local-detach",
        writeAuthenticated: false,
      },
      members: [],
      runtimes: [],
      threads: [],
      sourceEpoch: 1,
      gatewayOffline: true,
    };
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "operator_profile_get") {
        return {
          id: "h_remote_after_detach",
          internalName: "remote-owner",
          displayName: "Remote Owner",
          name: "Remote Owner",
          avatar: null,
          email: "remote-only@example.com",
          revision: 3,
          source: args?.expectedGatewayUrl ?? "https://remote.example.com",
        };
      }
      return { devices: [] };
    });
    const connect = vi.fn(async () => {
      const controller = new AbortController();
      return {
        nodeId: "node-local",
        generation: "grant-detach",
        daemonBootId: "boot-detach",
        capabilities: [],
        signal: controller.signal,
        current: () => !controller.signal.aborted,
        transport: {
          async write(bytes: Uint8Array) {
            const call = JSON.parse(decoder.decode(bytes)) as { method: string };
            if (call.method === "owner.profile.get") {
              return encoder.encode(
                JSON.stringify({
                  ownerId: "h_local_detach",
                  name: "operator",
                  email: "local-secret@example.com",
                  shareEmailWithPeers: false,
                  updatedAtMs: 1_797_000_000_000,
                }),
              );
            }
            return encoder.encode(
              JSON.stringify({
                entity: "agent",
                id: "h_local_detach",
                metadata: { displayName: "Local Owner" },
                revision: 2,
                etag: "rev-2",
              }),
            );
          },
        },
      };
    });
    const source = { replacingPublishedAuthority: false, getSnapshot: () => snap, subscribe: () => () => undefined };
    const ui = {
      store: source,
      bridgeAgents: { nodeId: () => "node-local" },
      ctx: { backend: { invoke }, nexus: { connect } },
    } as unknown as NexusUi;

    const store = new OperatorProfileStore(ui);
    const unsubFirst = store.subscribe(() => undefined);
    try {
      await waitFor(() => expect(store.getSnapshot().profile?.email).toBe("local-secret@example.com"));
      for (const pending of ["replacement", "retry"]) {
        const calls = connect.mock.calls.length;
        source.replacingPublishedAuthority = pending === "replacement";
        snap.statusRetryPending = pending === "retry";
        expect(store.getSnapshot().profile).toBeNull();
        await store.refresh();
        expect(connect).toHaveBeenCalledTimes(calls);
        expect(store.getSnapshot().profile).toBeNull();
        source.replacingPublishedAuthority = false;
        snap.statusRetryPending = false;
        await store.refresh();
        expect(store.getSnapshot().profile?.id).toBe("h_local_detach");
      }
      const remembered = "http://127.0.0.1:14100";
      const bridgeStatus = {
        ...snap.status, connected: true, recordingMode: "bridge", nodeId: "node-local",
        gatewayUrl: remembered, localGatewayUrl: remembered as string | null,
        writeAuthenticated: true,
      };
      snap = { ...snap, status: bridgeStatus, gatewayOffline: false };
      await store.refresh();
      expect(store.getSnapshot().canEdit).toBe(true);
      bridgeStatus.localGatewayUrl = null;
      expect(store.getSnapshot().canEdit).toBe(false);
      await store.refresh();
      expect(store.getSnapshot().profile?.id).toBe("h_local_detach");
      await expect(store.updateProfile({ name: "changed" }, {
        ownerId: "h_local_detach", source: remembered,
      })).rejects.toThrow();
      expect(invoke).not.toHaveBeenCalledWith("operator_profile_update", expect.anything());
      bridgeStatus.localGatewayUrl = remembered;
      await store.refresh();
      expect(store.getSnapshot().canEdit).toBe(true);
      unsubFirst();

      // Switch to a remote Gateway while detached (no active subscribers).
      snap = {
        ...snap,
        status: {
          connected: true,
          gatewayUrl: "https://remote.example.com",
          sourceGeneration: "gen-remote-after-detach",
          writeAuthenticated: true,
        },
        sourceEpoch: 2,
        gatewayOffline: false,
      };

      // Revalidates authority immediately before reusing the cached snapshot.
      const beforeResub = store.getSnapshot();
      expect(beforeResub.profile).toBeNull();

      const unsubSecond = store.subscribe(() => undefined);
      try {
        await waitFor(() => expect(store.getSnapshot().profile?.id).toBe("h_remote_after_detach"));
        expect(store.getSnapshot().profile?.email).toBe("remote-only@example.com");
        expect(store.getSnapshot().profile?.source).toBe("https://remote.example.com");
        expect(invoke).toHaveBeenCalledWith("operator_profile_get", {
          expectedGatewayUrl: "https://remote.example.com",
        });
      } finally {
        unsubSecond();
      }
    } finally {
      store.dispose();
    }
  });
});
