import { describe, expect, it } from "vitest";
import {
  buildProviderManagementViewModel,
  canonicalProviderKey,
  providerDisplayLabel,
} from "./providerManagementModel";
import {
  DEFAULT_NEXUS_MANAGER_PREFS,
  type AccountView,
} from "./nexusManagerApi";
import type { NexusMember, NexusRuntime } from "./model";
import type { ProxyActivityStoreSnapshot } from "./proxyActivityStore";

const IDLE_PROXY: ProxyActivityStoreSnapshot = {
  status: "idle",
  activity: null,
  policy: null,
  observedAt: null,
  revision: 0,
};

function makeAccount(overrides: Partial<AccountView> & { id: string }): AccountView {
  return {
    harness: "claude",
    label: "Personal",
    profileMode: "isolated",
    expectedHandle: "person@example.com",
    status: "active",
    configVersion: 1,
    configDrifted: false,
    authRevision: 1,
    attachedIdentities: [],
    usage: { windows: [], stale: false },
    ...overrides,
  };
}

describe("providerManagementModel", () => {
  it("normalizes provider keys and display labels", () => {
    expect(canonicalProviderKey("agy")).toBe("antigravity");
    expect(canonicalProviderKey("claude-code")).toBe("claude");
    expect(canonicalProviderKey("codex")).toBe("codex");
    expect(providerDisplayLabel("claude")).toBe("Claude Code");
    expect(providerDisplayLabel("antigravity")).toBe("Antigravity");
    expect(providerDisplayLabel("codex")).toBe("Codex");
  });

  it("projects hero tight account, relief targets, needs-you, filled-next, and pending running-account mismatch", () => {
    const now = Date.UTC(2026, 11, 26, 10, 0, 0);
    const accounts: AccountView[] = [
      makeAccount({
        id: "acc-codex-low",
        harness: "codex",
        label: "Personal",
        expectedHandle: "me@example.com",
        attachedIdentities: [{ agentId: "ag-1", name: "Reviewer" }],
        usage: {
          stale: false,
          windows: [
            {
              label: "Week",
              weekly: true,
              percentLeft: 6,
              resetsAt: new Date(now + 48 * 3_600_000).toISOString(),
            },
            {
              label: "5 hours",
              weekly: false,
              percentLeft: 38,
              resetsAt: new Date(now + 120 * 60_000).toISOString(),
            },
          ],
        },
      }),
      makeAccount({
        id: "acc-codex-spare",
        harness: "codex",
        label: "Studio",
        expectedHandle: "studio@example.com",
        usage: {
          stale: false,
          windows: [
            {
              label: "Week",
              weekly: true,
              percentLeft: 84,
              resetsAt: new Date(now + 72 * 3_600_000).toISOString(),
            },
          ],
        },
      }),
      makeAccount({
        id: "acc-claude-ok",
        harness: "claude",
        label: "Work",
        expectedHandle: "work@example.com",
        attachedIdentities: [{ agentId: "ag-2", name: "Builder" }],
        usage: {
          stale: false,
          windows: [
            {
              label: "Week",
              weekly: true,
              percentLeft: 62,
              resetsAt: new Date(now + 40 * 3_600_000).toISOString(),
            },
          ],
        },
      }),
      makeAccount({
        id: "acc-agy-sign",
        harness: "agy",
        label: "Expired",
        status: "pending_signin",
        attachedIdentities: [{ agentId: "ag-3", name: "Tester" }],
      }),
    ];

    const members: NexusMember[] = [
      {
        name: "Reviewer",
        kind: "agent",
        agent: "codex",
        agentId: "ag-1",
        sessionId: "s-1",
        role: null,
        presence: "busy",
        currentWork: "Reviewing changes",
      },
      {
        name: "Builder",
        kind: "agent",
        agent: "claude",
        agentId: "ag-2",
        sessionId: "s-2",
        role: null,
        currentWork: null,
        presence: "busy",
      },
    ];
    const runtimes: NexusRuntime[] = [
      {
        agentId: "ag-2",
        sessionId: "s-2",
        agent: "claude",
        harness: "claude",
        presence: "busy",
        state: "running",
        accountLoginName: "old@example.com",
      } as unknown as NexusRuntime,
    ];

    const model = buildProviderManagementViewModel({
      accounts,
      canRemove: true,
      members,
      runtimes,
      prefs: DEFAULT_NEXUS_MANAGER_PREFS,
      proxyActivity: IDLE_PROXY,
      search: "",
      now,
    });

    expect(model.totalCount).toBe(4);
    expect(model.hero.kind).toBe("tight");
    if (model.hero.kind === "tight") {
      expect(model.hero.account.id).toBe("acc-codex-low");
      expect(model.hero.headline).toBe("Codex is at 6%");
      expect(model.hero.reliefTargets.map((r) => r.id)).toEqual(["acc-codex-spare"]);
    }
    expect(model.needsYou.map((a) => a.id)).toEqual([
      "acc-codex-low",
      "acc-agy-sign",
    ]);
    expect(model.filledNext[0]?.account.id).toBe("acc-codex-low");
    const claudeGroup = model.groups.find((g) => g.providerKey === "claude");
    const builderRow = claudeGroup?.accounts[0]?.agents[0];
    expect(builderRow?.pendingRunningAccount).toBe("old@example.com");
    expect(builderRow?.subtitle).toContain("Still on old@example.com until it starts again");
  });

  it("returns empty hero honestly when no account reports allowance windows", () => {
    const model = buildProviderManagementViewModel({
      accounts: [
        makeAccount({ id: "acc-free", harness: "opencode", label: "Free models" }),
      ],
      canRemove: false,
      members: [],
      runtimes: [],
      prefs: DEFAULT_NEXUS_MANAGER_PREFS,
      proxyActivity: IDLE_PROXY,
      search: "",
    });
    expect(model.hero.kind).toBe("empty");
    expect(model.groups[0]?.hasMeasuredAllowance).toBe(false);
  });

  it("filters accounts by agent name, label, handle, or provider name", () => {
    const accounts = [
      makeAccount({
        id: "a1",
        harness: "claude",
        label: "Studio",
        attachedIdentities: [{ agentId: "ag-1", name: "Planner" }],
      }),
      makeAccount({
        id: "a2",
        harness: "codex",
        label: "Personal",
        attachedIdentities: [{ agentId: "ag-2", name: "Checker" }],
      }),
    ];
    const model = buildProviderManagementViewModel({
      accounts,
      canRemove: false,
      members: [],
      runtimes: [],
      prefs: DEFAULT_NEXUS_MANAGER_PREFS,
      proxyActivity: IDLE_PROXY,
      search: "planner",
    });
    expect(model.filteredAccounts.map((a) => a.id)).toEqual(["a1"]);
  });
});
