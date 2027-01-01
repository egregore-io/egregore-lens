// @vitest-environment jsdom
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerRoleAgentDriver,
  resetRoleAgentDriverForTest,
  type RoleAgentDriver,
} from "@/stores/roles";
import {
  AgentAccountStore,
  createLegacyAgentAccountAdapter,
  setAgentAccountStoreForTest,
  useAgentAccountFact,
  type AgentAccountsReadResult,
} from "./agentAccountStore";
import { openBriefConversation, openBriefMemory, openBriefProfile, stopBriefStep } from "./agentBriefCommands";
import {
  AgentGrantsStore,
  createLegacyAgentGrantsAdapter,
  setAgentGrantsStoreForTest,
  useAgentGrantsFact,
  type AgentGrantsReadResult,
} from "./agentGrantsStore";
import type { AgentChatTarget } from "./agentSessionFacts";
import { inputInWords, selectChatTimelineEvents, selectConversationFiles, selectCurrentStep } from "./agentSessionSelectors";
import { openAgentPage, openProfile } from "./components/NexusDirectory";
import { TASK } from "./harnessNoticeFixtures";
import type { LaneHookRequest } from "./hookRequests";
import { notifyMcpHubChanged, type McpGrantEffectiveResponse } from "./mcpGrantsApi";
import type { NexusMember, NexusRuntime } from "./model";
import { ACCOUNTS_CHANGED, type AccountView } from "./nexusManagerApi";
import type { NexusUi } from "./runtime";
import { NexusSessionStreamStore, type NexusStreamRow } from "./sessionStreamStore";
import type { NexusSnapshot } from "./store";
import { useAgentBrief } from "./useAgentBrief";
import { invalidateAgentGrantsCache } from "./warmUiCache";

vi.mock("./components/NexusDirectory", () => ({
  openProfile: vi.fn(),
  openAgentPage: vi.fn(),
}));

function assertSerializableData(value: unknown, path = "root"): void {
  if (typeof value === "function") {
    throw new Error(`Unexpected function inside serializable fact at ${path}`);
  }
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSerializableData(item, `${path}[${index}]`));
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    assertSerializableData(nested, `${path}.${key}`);
  }
}

const LANE_KEY = JSON.stringify(["local", "agent-harbor", "sess-harbor", "local"]);

function makeTarget(over: Partial<AgentChatTarget> = {}): AgentChatTarget {
  return {
    laneKey: LANE_KEY,
    agentId: "agent-harbor",
    sessionId: "sess-harbor",
    name: "Harbor",
    gatewayUrl: "http://local-test",
    ...over,
  };
}

function makeAccount(percentLeft = 74): AccountView {
  return {
    id: "acc-1",
    harness: "codex",
    label: "Work",
    profileMode: "isolated",
    status: "active",
    configVersion: 1,
    configDrifted: false,
    authRevision: 1,
    attachedIdentities: [{ agentId: "agent-harbor", name: "Harbor" }],
    usage: {
      windows: [{ label: "Week", weekly: true, percentLeft, resetsAt: null }],
      observedAt: null,
      stale: false,
    },
  };
}

function makeGrantsReadResult(allowedTools = 2): AgentGrantsReadResult {
  const tools = Array.from({ length: allowedTools }, (_, index) => ({
    toolId: `tool-${index + 1}`,
    wireName: `hub__tool_${index + 1}`,
    allowed: true,
    effect: "allow" as const,
    reason: "grant",
    isOverride: true,
    globalEnabled: true,
  }));
  const hubEffective: McpGrantEffectiveResponse = {
    revision: 1,
    agentId: "agent-harbor",
    origin: "local",
    defaultPolicy: "deny",
    overrides: [],
    providers: [
      {
        providerId: "github",
        displayName: "GitHub",
        online: true,
        allowed: true,
        effect: "allow",
        reason: "grant",
        isOverride: true,
        globalEnabled: true,
        tools,
      },
    ],
  };
  return {
    library: {
      skills: [
        {
          name: "review",
          description: "Code review",
          source: "user",
          locked: false,
          allowedTools: [],
          requiredMcpServers: [],
        },
      ],
      hubProviders: [],
      customMcpServers: [],
    },
    config: null,
    hubEffective,
    toolRequirements: null,
    readOnly: false,
    hubReadOnly: false,
  };
}

function makeHarness(options?: {
  members?: NexusMember[];
  runtimes?: NexusRuntime[];
  hookRequests?: LaneHookRequest[];
  backendInvoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
}) {
  const storeListeners = new Set<() => void>();
  const hookListeners = new Set<() => void>();
  let hooks: readonly LaneHookRequest[] = options?.hookRequests ?? [];
  const stream = new NexusSessionStreamStore();
  let snapshot: NexusSnapshot = {
    status: {
      connected: true,
      gatewayUrl: "http://local-test",
    } as NexusSnapshot["status"],
    gatewayOffline: false,
    sourceEpoch: 1,
    threads: [],
    members: options?.members ?? [
      {
        agentId: "agent-harbor",
        name: "Harbor",
        agent: "codex",
        sessionId: "sess-harbor",
        role: "Builder",
        presence: "busy",
        currentWork: "Wiring the right rail",
        subagents: [
          {
            id: "sub-1",
            who: "Atlas",
            task: "Checking selectors",
            model: "flash",
            startedAt: 1_000,
            live: true,
          },
        ],
      },
    ],
    runtimes: options?.runtimes ?? [
      {
        agentId: "agent-harbor",
        runtimeId: "sess-harbor",
        harness: "codex",
        active: true,
        presence: "busy",
        transport: "pty",
        cwd: "/work/lens",
        startedAt: 50_000,
        lastHeartbeat: 60_000,
        model: "gpt-5",
      } as NexusRuntime,
    ],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };

  const openAgentSession = vi.fn();
  const ui = {
    store: {
      subscribe: (fn: () => void) => {
        storeListeners.add(fn);
        return () => storeListeners.delete(fn);
      },
      getSnapshot: () => snapshot,
    },
    sessionStream: stream,
    hookRequests: {
      watchLane: vi.fn(() => () => {}),
      subscribe: (fn: () => void) => {
        hookListeners.add(fn);
        return () => hookListeners.delete(fn);
      },
      forLane: () => hooks,
    },
    openAgentSession,
    ctx: {
      nav: { openSurface: vi.fn() },
      ...(options?.backendInvoke
        ? { backend: { invoke: options.backendInvoke } }
        : {}),
    },
  } as unknown as NexusUi;

  return {
    ui,
    stream,
    openAgentSession,
    bumpSourceEpoch() {
      snapshot = {
        ...snapshot,
        sourceEpoch: (snapshot.sourceEpoch ?? 0) + 1,
      };
      for (const fn of [...storeListeners]) fn();
    },
    setRuntime(next: Partial<NexusRuntime>) {
      snapshot = {
        ...snapshot,
        runtimes: snapshot.runtimes.map((row, index) =>
          index === 0 ? ({ ...row, ...next } as NexusRuntime) : row,
        ),
        members: snapshot.members.map((row, index) =>
          index === 0 && typeof next.runtimeId === "string"
            ? { ...row, sessionId: next.runtimeId }
            : row,
        ),
      };
      for (const fn of [...storeListeners]) fn();
    },
    setHooks(next: readonly LaneHookRequest[]) {
      hooks = next;
      for (const fn of [...hookListeners]) fn();
    },
  };
}

const cleanupUis = new Set<NexusUi>();

afterEach(() => {
  cleanup();
  for (const ui of cleanupUis) {
    setAgentGrantsStoreForTest(ui, null);
    setAgentAccountStoreForTest(ui, null);
  }
  cleanupUis.clear();
  resetRoleAgentDriverForTest();
  window.localStorage.clear();
  vi.mocked(openProfile).mockReset();
  vi.mocked(openAgentPage).mockReset();
  vi.restoreAllMocks();
});

describe("useAgentBrief data layer", () => {
  it("reads pure serializable facts UP from shared per-kind stores without functions or polling", async () => {
    const harness = makeHarness();
    cleanupUis.add(harness.ui);

    setAgentGrantsStoreForTest(
      harness.ui,
      new AgentGrantsStore({
        readAgentGrants: async () => makeGrantsReadResult(3),
        subscribeInvalidation: () => () => {},
      }),
    );
    setAgentAccountStoreForTest(
      harness.ui,
      new AgentAccountStore({
        readAccounts: async () => ({
          providerAvailable: true,
          accounts: [makeAccount(74)],
        }),
        subscribeInvalidation: () => () => {},
      }),
    );

    harness.stream.apply({
      session: LANE_KEY,
      op: "upsert",
      row: {
        id: "user-1",
        role: "operator",
        when: 1_000,
        text: "Build the right rail brief",
      },
    });
    harness.stream.apply({
      session: LANE_KEY,
      op: "upsert",
      row: {
        id: "tool-1",
        role: "agent",
        when: 2_000,
        text: "",
        tool: {
          id: "t1",
          name: "write",
          status: "done",
          args: JSON.stringify({ file_path: "src/AgentBriefRail.tsx" }),
          result: "",
        },
      },
    });

    const { result } = renderHook(() => useAgentBrief(harness.ui, makeTarget()));

    await waitFor(() => {
      expect(result.current.grants.status).toBe("ready");
      expect(result.current.account.status).toBe("ready");
    });

    assertSerializableData({
      agent: result.current.agent,
      context: result.current.context,
      files: result.current.files,
      helpers: result.current.helpers,
      inbox: result.current.inbox,
      waiting: result.current.waiting,
      timeline: result.current.timeline,
      modelControl: result.current.modelControl,
      sessionMeta: result.current.sessionMeta,
      grants: result.current.grants,
      account: result.current.account,
      summary: result.current.summary,
    });

    expect(result.current.agent.name).toBe("Harbor");
    expect(result.current.files.map((f) => f.name)).toEqual(["AgentBriefRail.tsx"]);
    expect(result.current.helpers.map((h) => h.name)).toEqual(["Atlas"]);
    expect(result.current.timeline.map((e) => e.kind)).toEqual(["you", "file"]);
    expect(result.current.sessionMeta.cwd).toBe("/work/lens");
    expect(result.current.grants.toolsCount).toBe(3);
    expect(result.current.account.windows[0]?.percentLeft).toBe(74);
    expect(result.current.summary.liveRows.map((r) => r.id)).toEqual(["help", "files"]);
  });

  it("makes ONE grants read and ONE accounts read across two mounted views for the same agent, and zero on reopen", async () => {
    const harness = makeHarness();
    cleanupUis.add(harness.ui);

    let grantsReads = 0;
    let accountsReads = 0;
    let notifyGrants: ((agentId?: string) => void) | null = null;
    let notifyAccounts: (() => void) | null = null;
    let currentToolCount = 2;
    let currentPercentLeft = 74;

    setAgentGrantsStoreForTest(
      harness.ui,
      new AgentGrantsStore({
        readAgentGrants: async () => {
          grantsReads += 1;
          return makeGrantsReadResult(currentToolCount);
        },
        subscribeInvalidation: (listener) => {
          notifyGrants = listener;
          return () => {
            notifyGrants = null;
          };
        },
      }),
    );

    setAgentAccountStoreForTest(
      harness.ui,
      new AgentAccountStore({
        readAccounts: async (): Promise<AgentAccountsReadResult> => {
          accountsReads += 1;
          return {
            providerAvailable: true,
            accounts: [makeAccount(currentPercentLeft)],
          };
        },
        subscribeInvalidation: (listener) => {
          notifyAccounts = listener;
          return () => {
            notifyAccounts = null;
          };
        },
      }),
    );

    // Mount two separate places showing the same agent: the Brief and an Agent Page consumer.
    const brief = renderHook(() => useAgentBrief(harness.ui, makeTarget()));
    const agentPage = renderHook(() => ({
      grants: useAgentGrantsFact(harness.ui, {
        agentId: "agent-harbor",
        harness: "codex",
        cwd: "/work/lens",
      }),
      account: useAgentAccountFact(harness.ui, "agent-harbor", "codex"),
    }));

    await waitFor(() => {
      expect(brief.result.current.grants.status).toBe("ready");
      expect(agentPage.result.current.grants.status).toBe("ready");
      expect(brief.result.current.account.status).toBe("ready");
      expect(agentPage.result.current.account.status).toBe("ready");
    });

    expect(grantsReads).toBe(1);
    expect(accountsReads).toBe(1);
    expect(brief.result.current.grants.toolsCount).toBe(2);
    expect(agentPage.result.current.grants.toolsCount).toBe(2);
    expect(brief.result.current.account.windows[0]?.percentLeft).toBe(74);
    expect(agentPage.result.current.account.windows[0]?.percentLeft).toBe(74);

    // Closing and reopening: grants do not reload without an event, while
    // account usage keeps its standing value visible and refreshes once on open.
    brief.unmount();
    agentPage.unmount();
    const reopened = renderHook(() => useAgentBrief(harness.ui, makeTarget()));
    expect(reopened.result.current.grants.status).toBe("ready");
    expect(reopened.result.current.account.status).toBe("ready");
    expect(reopened.result.current.account.windows[0]?.percentLeft).toBe(74);
    expect(grantsReads).toBe(1);
    await waitFor(() => {
      expect(accountsReads).toBe(2);
    });

    // Event-driven renewal while mounted refreshes with ONE read and updates all views.
    const secondView = renderHook(() => ({
      grants: useAgentGrantsFact(harness.ui, {
        agentId: "agent-harbor",
        harness: "codex",
        cwd: "/work/lens",
      }),
      account: useAgentAccountFact(harness.ui, "agent-harbor", "codex"),
    }));
    currentToolCount = 5;
    currentPercentLeft = 48;
    act(() => {
      notifyGrants?.("agent-harbor");
      notifyAccounts?.();
    });

    await waitFor(() => {
      expect(reopened.result.current.grants.toolsCount).toBe(5);
      expect(secondView.result.current.grants.toolsCount).toBe(5);
      expect(reopened.result.current.account.windows[0]?.percentLeft).toBe(48);
      expect(secondView.result.current.account.windows[0]?.percentLeft).toBe(48);
    });
    expect(grantsReads).toBe(2);
    expect(accountsReads).toBe(3);

    // Event arriving while nobody is mounted performs zero eager reads, then refreshes once on next open.
    reopened.unmount();
    secondView.unmount();
    currentToolCount = 7;
    currentPercentLeft = 30;
    act(() => {
      notifyGrants?.("agent-harbor");
      notifyAccounts?.();
    });
    expect(grantsReads).toBe(2);
    expect(accountsReads).toBe(3);

    const nextOpen = renderHook(() => useAgentBrief(harness.ui, makeTarget()));
    await waitFor(() => {
      expect(nextOpen.result.current.grants.toolsCount).toBe(7);
      expect(nextOpen.result.current.account.windows[0]?.percentLeft).toBe(30);
    });
    expect(grantsReads).toBe(3);
    expect(accountsReads).toBe(4);
  });

  it("renews the legacy grants and account adapters strictly from ACCOUNTS_CHANGED, hub invalidation, and sourceEpoch", async () => {
    let accountsCalls = 0;
    let effectiveCalls = 0;
    let configCalls = 0;
    let currentPercent = 80;
    let currentTools = 1;

    const backendInvoke = vi.fn(async (command: string) => {
      if (command === "accounts_list") {
        accountsCalls += 1;
        return {
          providerAvailable: true,
          accounts: [makeAccount(currentPercent)],
        };
      }
      if (command === "mcp_grants_effective") {
        effectiveCalls += 1;
        return makeGrantsReadResult(currentTools).hubEffective;
      }
      if (command === "mcp_agent_tool_requirements") {
        return { agentId: "agent-harbor", requirements: [] };
      }
      return null;
    });

    const driver: RoleAgentDriver = {
      setJobRole: vi.fn(async () => {}),
      sendNote: vi.fn(async () => ({ status: "accepted" as const })),
      readAgentConfig: vi.fn(async () => {
        configCalls += 1;
        return {
          version: 1,
          multiGroupMode: false,
          groups: {},
          agentGroups: {},
          scopes: {},
          effective: {
            harness: "codex",
            cascade: [],
            launchConfig: null,
            provenance: {},
          },
        };
      }),
      readAgentConfigLibrary: vi.fn(async () => ({
        harness: "codex",
        skills: [
          {
            name: "review",
            description: "Code review",
            source: "user" as const,
            locked: false,
            allowedTools: [],
            requiredMcpServers: [],
          },
        ],
        hubProviders: [],
        customMcpServers: [],
      })),
    };
    const unregisterDriver = registerRoleAgentDriver(driver);

    try {
      const harness = makeHarness({ backendInvoke });
      cleanupUis.add(harness.ui);
      const grantsStore = new AgentGrantsStore(
        createLegacyAgentGrantsAdapter(harness.ui, driver),
      );
      const accountStore = new AgentAccountStore(
        createLegacyAgentAccountAdapter(harness.ui),
      );
      setAgentGrantsStoreForTest(harness.ui, grantsStore);
      setAgentAccountStoreForTest(harness.ui, accountStore);

      const first = renderHook(() => useAgentBrief(harness.ui, makeTarget()));
      const second = renderHook(() => useAgentBrief(harness.ui, makeTarget()));

      await waitFor(() => {
        expect(first.result.current.grants.status).toBe("ready");
        expect(second.result.current.account.status).toBe("ready");
      });
      expect(accountsCalls).toBe(1);
      expect(effectiveCalls).toBe(1);
      expect(configCalls).toBe(1);

      // ACCOUNTS_CHANGED renews only accounts.
      currentPercent = 55;
      act(() => {
        window.dispatchEvent(new Event(ACCOUNTS_CHANGED));
      });
      await waitFor(() => {
        expect(first.result.current.account.windows[0]?.percentLeft).toBe(55);
      });
      expect(accountsCalls).toBe(2);
      expect(effectiveCalls).toBe(1);

      // MCP Hub push renews only grants.
      currentTools = 4;
      act(() => {
        notifyMcpHubChanged({ agentId: "agent-harbor", scope: "grants" });
      });
      await waitFor(() => {
        expect(second.result.current.grants.toolsCount).toBe(4);
      });
      expect(effectiveCalls).toBe(2);
      expect(accountsCalls).toBe(2);

      // Grant cache invalidation renews grants.
      currentTools = 6;
      act(() => {
        invalidateAgentGrantsCache(harness.ui, "agent-harbor");
      });
      await waitFor(() => {
        expect(first.result.current.grants.toolsCount).toBe(6);
      });
      expect(effectiveCalls).toBe(3);

      // sourceEpoch change renews both stores once.
      currentPercent = 42;
      currentTools = 7;
      act(() => {
        harness.bumpSourceEpoch();
      });
      await waitFor(() => {
        expect(first.result.current.account.windows[0]?.percentLeft).toBe(42);
        expect(first.result.current.grants.toolsCount).toBe(7);
      });
      expect(accountsCalls).toBe(3);
      expect(effectiveCalls).toBe(4);
    } finally {
      unregisterDriver();
    }
  });

  it("does not loop on inline target objects and does not re-render on streamed agent text deltas", () => {
    const harness = makeHarness();
    cleanupUis.add(harness.ui);
    setAgentGrantsStoreForTest(
      harness.ui,
      new AgentGrantsStore({
        readAgentGrants: async () => makeGrantsReadResult(1),
        subscribeInvalidation: () => () => {},
      }),
    );
    setAgentAccountStoreForTest(
      harness.ui,
      new AgentAccountStore({
        readAccounts: async () => ({ providerAvailable: false, accounts: [] }),
        subscribeInvalidation: () => () => {},
      }),
    );

    let renders = 0;

    function Probe() {
      renders += 1;
      const view = useAgentBrief(harness.ui, {
        laneKey: LANE_KEY,
        agentId: "agent-harbor",
        sessionId: "sess-harbor",
        name: "Harbor",
        gatewayUrl: "http://local-test",
      });
      return <div>{view.timeline.length}</div>;
    }

    render(<Probe />);
    expect(renders).toBeLessThanOrEqual(4);
    const baseline = renders;

    act(() => {
      harness.stream.apply({
        session: LANE_KEY,
        op: "upsert",
        row: { id: "reply-1", role: "agent", when: 3_000, text: "Draft" },
      });
      harness.stream.apply({
        session: LANE_KEY,
        op: "append_text",
        rowId: "reply-1",
        delta: "ing more text...",
      });
    });

    expect(harness.stream.getTimelineRevision(LANE_KEY)).toBe(0);
    expect(renders).toBe(baseline);

    act(() => {
      harness.stream.apply({
        session: LANE_KEY,
        op: "upsert",
        row: { id: "you-2", role: "operator", when: 4_000, text: "Next question" },
      });
    });

    expect(harness.stream.getTimelineRevision(LANE_KEY)).toBe(1);
    expect(renders).toBe(baseline + 1);
  });

  it("keeps live waiting items event-driven and keeps commands separate from facts", () => {
    const harness = makeHarness();
    cleanupUis.add(harness.ui);
    setAgentGrantsStoreForTest(
      harness.ui,
      new AgentGrantsStore({
        readAgentGrants: async () => makeGrantsReadResult(1),
        subscribeInvalidation: () => () => {},
      }),
    );
    setAgentAccountStoreForTest(
      harness.ui,
      new AgentAccountStore({
        readAccounts: async () => ({ providerAvailable: false, accounts: [] }),
        subscribeInvalidation: () => () => {},
      }),
    );

    const first = renderHook(() => useAgentBrief(harness.ui, makeTarget()));
    const second = renderHook(() => useAgentBrief(harness.ui, makeTarget()));
    second.unmount();

    act(() => {
      harness.setHooks([
        {
          gatewayUrl: "http://local-test",
          agentId: "agent-harbor",
          sessionId: "sess-harbor",
          streamIncarnation: "inc-1",
          offerSeq: 1,
          requestId: "req-1",
          runtimeId: "sess-harbor",
          harness: "codex",
          createdAtMs: 5_000,
          state: "pending",
          submitting: false,
          method: "session/request_permission",
          toolCall: { toolCallId: "tc-1", title: "Run cargo test" },
          options: [],
        },
      ]);
    });
    expect(first.result.current.waiting.map((item) => item.summary)).toEqual([
      "Run cargo test",
    ]);

    openBriefConversation(harness.ui, makeTarget());
    openBriefProfile(harness.ui, makeTarget());
    openBriefMemory(harness.ui, makeTarget());
    expect(harness.openAgentSession).toHaveBeenCalledWith("Harbor", expect.objectContaining({ agentId: "agent-harbor", sessionId: "sess-harbor" }));
    expect(openProfile).toHaveBeenCalledTimes(1);
    expect(openAgentPage).toHaveBeenCalledTimes(1);
  });

  it("retries failed grants and account reads once when reopened, while clean unavailable stays settled", async () => {
    const harness = makeHarness();
    cleanupUis.add(harness.ui);

    let grantsAttempts = 0;
    let accountsAttempts = 0;

    setAgentGrantsStoreForTest(
      harness.ui,
      new AgentGrantsStore({
        readAgentGrants: async () => {
          grantsAttempts += 1;
          if (grantsAttempts === 1) {
            throw new Error("MCP Hub timed out");
          }
          return makeGrantsReadResult(4);
        },
        subscribeInvalidation: () => () => {},
      }),
    );

    setAgentAccountStoreForTest(
      harness.ui,
      new AgentAccountStore({
        readAccounts: async () => {
          accountsAttempts += 1;
          if (accountsAttempts === 1) {
            throw new Error("Accounts backend timed out");
          }
          return {
            providerAvailable: true,
            accounts: [makeAccount(66)],
          };
        },
        subscribeInvalidation: () => () => {},
      }),
    );

    // First open: both reads fail cleanly without looping.
    const first = renderHook(() => useAgentBrief(harness.ui, makeTarget()));
    await waitFor(() => {
      expect(first.result.current.grants.status).toBe("unavailable");
      expect(first.result.current.account.status).toBe("unavailable");
    });
    expect(grantsAttempts).toBe(1);
    expect(accountsAttempts).toBe(1);

    // Closing and reopening retries once and succeeds.
    first.unmount();
    const reopened = renderHook(() => useAgentBrief(harness.ui, makeTarget()));
    await waitFor(() => {
      expect(reopened.result.current.grants.status).toBe("ready");
      expect(reopened.result.current.grants.toolsCount).toBe(4);
      expect(reopened.result.current.account.status).toBe("ready");
      expect(reopened.result.current.account.windows[0]?.percentLeft).toBe(66);
    });
    expect(grantsAttempts).toBe(2);
    expect(accountsAttempts).toBe(2);

    // Subsequent reopen after success: grants stay settled without a read, while
    // account usage keeps its standing value visible and refreshes once on open.
    reopened.unmount();
    const third = renderHook(() => useAgentBrief(harness.ui, makeTarget()));
    expect(third.result.current.grants.status).toBe("ready");
    expect(third.result.current.account.status).toBe("ready");
    expect(grantsAttempts).toBe(2);
    await waitFor(() => {
      expect(accountsAttempts).toBe(3);
    });
  });

  it("clears nextBootRequired automatically when the agent restarts with a new session or start time", async () => {
    const harness = makeHarness();
    cleanupUis.add(harness.ui);

    const grantsStore = new AgentGrantsStore({
      readAgentGrants: async () => makeGrantsReadResult(2),
      writeSkillScope: async () => {},
      subscribeInvalidation: () => () => {},
    });
    setAgentGrantsStoreForTest(harness.ui, grantsStore);
    setAgentAccountStoreForTest(
      harness.ui,
      new AgentAccountStore({
        readAccounts: async () => ({ providerAvailable: false, accounts: [] }),
        subscribeInvalidation: () => () => {},
      }),
    );

    const { result, rerender } = renderHook(
      ({ target }) => useAgentBrief(harness.ui, target),
      { initialProps: { target: makeTarget() } },
    );

    await waitFor(() => {
      expect(result.current.grants.status).toBe("ready");
    });
    expect(result.current.grants.nextBootRequired).toBe(false);

    // Writing a skill scope marks nextBootRequired for the active session.
    await act(async () => {
      await grantsStore.writeSkillScope("agent-harbor", {
        scope: "agent:agent-harbor",
        skills: { review: { enabled: true } },
      });
    });
    expect(result.current.grants.nextBootRequired).toBe(true);
    expect(result.current.summary.showNextBootNotice).toBe(true);

    // Restart with a new startedAt (same sessionId) clears nextBootRequired.
    act(() => {
      harness.setRuntime({ startedAt: 99_000 });
    });
    await waitFor(() => {
      expect(result.current.grants.nextBootRequired).toBe(false);
    });
    expect(result.current.summary.showNextBootNotice).toBe(false);

    // Write again, then restart with a new sessionId — also clears nextBootRequired.
    await act(async () => {
      await grantsStore.writeSkillScope("agent-harbor", {
        scope: "agent:agent-harbor",
        skills: { review: { enabled: false } },
      });
    });
    expect(result.current.grants.nextBootRequired).toBe(true);

    act(() => {
      harness.setRuntime({ runtimeId: "sess-harbor-next", startedAt: 120_000 });
    });
    rerender({ target: makeTarget({ sessionId: "sess-harbor-next" }) });
    await waitFor(() => {
      expect(result.current.grants.nextBootRequired).toBe(false);
    });
  });

  it("finds the conversation from the live roster when the brief opened with only a name", () => {
    const harness = makeHarness();
    const ui = Object.assign(Object.create(harness.ui) as NexusUi, {
      sessionLaneKey: (_name: string, authority?: { gatewayUrl?: string; sessionId: string }) =>
        authority?.gatewayUrl === "http://local-test" && authority.sessionId === "sess-harbor" ? LANE_KEY : "another conversation",
    });
    harness.stream.apply({
      session: LANE_KEY,
      op: "upsert",
      row: { id: "ask", role: "operator", when: 1_000, text: "Draw the page" },
    });
    const { result } = renderHook(() =>
      useAgentBrief(ui, makeTarget({ laneKey: "Harbor", agentId: null, sessionId: null, gatewayUrl: null })),
    );
    expect(result.current.timeline.map((event) => event.title)).toEqual(["Draw the page"]);
  });

  it("shows what came in as one reads it, never the wrapping of the program", () => {
    expect(inputInWords(TASK)).toMatchObject({ byPerson: false });
    expect(inputInWords(TASK)!.words).not.toContain("<");
    expect(inputInWords('<pasted_content id="7be1">\nNarrow the rail\n\nAttachments:\n- a.png: /tmp/a.png\n  thumbnail: /tmp/a.jpg\n</pasted_content id="7be1">')).toEqual({ words: "Narrow the rail", byPerson: true });
    expect(inputInWords("Attachments:\n- a.png: /tmp/a.png")).toEqual({ words: "a.png", byPerson: true });
    expect(inputInWords("Is <b> closed?")).toEqual({ words: "Is <b> closed?", byPerson: true });
  });

  it("says the step of the present turn, keeps earlier files, and stops only the exact session", async () => {
    const row = (id: string, when: number, over: Record<string, unknown>) =>
      [id, { id, when, role: "assistant", channel: "text", text: "", ...over }] as unknown as [string, NexusStreamRow];
    const tool = (name: string, args: unknown) => ({ role: "tool", tool: { name, args: JSON.stringify(args), status: "done" } });
    const earlier = [
      row("ask-1", 1, { role: "user", text: "Write the page" }),
      row("write", 2, tool("Write", { file_path: "/work/page.css" })),
      row("read", 3, tool("Read", { file_path: "/work/page.css" })),
      row("ask-2", 4, { role: "user", text: "Now check it" }),
    ];
    expect(selectCurrentStep(new Map(earlier))).toBeNull();
    const rows = new Map([...earlier, row("run", 5, tool("Bash", { command: "npm test", description: "Run the page tests" }))]);
    expect(selectCurrentStep(rows)).toBe("Run the page tests");
    expect(selectConversationFiles(selectChatTimelineEvents(rows, "lane")).map((file) => [file.name, file.action])).toEqual([
      ["page.css", "created"],
    ]);

    const interruptSession = vi.fn(async () => ({ interrupted: true }));
    const ui = { store: null, createSessionMessageId: () => "stop-1", interruptSession } as unknown as NexusUi;
    await stopBriefStep(ui, { laneKey: "lane", agentId: "agent-harbor", sessionId: "sess-harbor", node: null, name: "Harbor", gatewayUrl: null });
    expect(interruptSession).toHaveBeenCalledWith("Harbor", "stop-1", { agentId: "agent-harbor", sessionId: "sess-harbor" });
  });
});
