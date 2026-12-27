// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_ACCESS_CHANGED,
  AgentAccessStore,
  setAgentAccessStoreForTest,
  useAgentAccessFact,
} from "./agentAccessStore";
import {
  AgentAccountStore,
  setAgentAccountStoreForTest,
} from "./agentAccountStore";
import {
  AgentActivityStore,
  setAgentActivityStoreForTest,
} from "./agentActivityStore";
import {
  AgentGrantsStore,
  setAgentGrantsStoreForTest,
} from "./agentGrantsStore";
import {
  AGENT_PROJECTS_CHANGED,
  AgentProjectsStore,
  setAgentProjectsStoreForTest,
  useAgentProjectsFact,
} from "./agentProjectsStore";
import { AgentRamStore, setAgentRamStoreForTest } from "./agentRamStore";
import {
  AGENT_SESSIONS_HISTORY_CHANGED,
  AgentSessionsHistoryStore,
  setAgentSessionsHistoryStoreForTest,
  useAgentSessionsHistoryFact,
} from "./agentSessionsHistoryStore";
import type { NexusMember, NexusRuntime } from "./model";
import type { NexusUi } from "./runtime";
import { NexusSessionStreamStore } from "./sessionStreamStore";
import type { NexusSnapshot } from "./store";
import { useAgentPage } from "./useAgentPage";

function makeMember(): NexusMember {
  return {
    agentId: "agent-harbor",
    name: "Harbor",
    agent: "claude",
    sessionId: "sess-harbor",
    role: "Builder",
    presence: "busy",
    currentWork: "Building the Agent page",
  };
}

function makeRuntime(): NexusRuntime {
  return {
    agentId: "agent-harbor",
    runtimeId: "sess-harbor",
    harness: "claude",
    active: true,
    presence: "busy",
    transport: "pty",
    cwd: "/work/lens",
    accountLoginName: "Personal",
  } as NexusRuntime;
}

const EMPTY_HOOKS: readonly never[] = [];

function makeHarness() {
  const listeners = new Set<() => void>();
  const stream = new NexusSessionStreamStore();
  let snapshot: NexusSnapshot = {
    status: {
      connected: true,
      gatewayUrl: "http://local-test",
    } as NexusSnapshot["status"],
    gatewayOffline: false,
    sourceEpoch: 1,
    threads: [],
    members: [makeMember()],
    runtimes: [makeRuntime()],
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
    sessionStream: stream,
    sessionLaneKey: () => "lane-harbor",
    hookRequests: {
      watchLane: vi.fn(() => () => {}),
      subscribe: () => () => {},
      forLane: () => EMPTY_HOOKS,
    },
    ctx: {
      nav: { openSurface: vi.fn() },
    },
  } as unknown as NexusUi;

  return { ui };
}

const cleanupUis = new Set<NexusUi>();

afterEach(() => {
  cleanup();
  for (const ui of cleanupUis) {
    setAgentAccessStoreForTest(ui, null);
    setAgentSessionsHistoryStoreForTest(ui, null);
    setAgentProjectsStoreForTest(ui, null);
    setAgentGrantsStoreForTest(ui, null);
    setAgentAccountStoreForTest(ui, null);
    setAgentActivityStoreForTest(ui, null);
    setAgentRamStoreForTest(ui, null);
  }
  cleanupUis.clear();
  vi.restoreAllMocks();
});

describe("Agent page shared stores and useAgentPage", () => {
  it("shares ONE access, ONE sessions-history, and ONE projects read across two mounted views, retries failed reads on reopen, and renews on events", async () => {
    const { ui } = makeHarness();
    cleanupUis.add(ui);

    let accessReads = 0;
    let sessionsReads = 0;
    let projectsReads = 0;
    let failAccessOnce = true;

    let notifyAccess: ((id?: string) => void) | null = null;
    let notifySessions: ((id?: string) => void) | null = null;
    let notifyProjects: ((id?: string) => void) | null = null;

    setAgentAccessStoreForTest(
      ui,
      new AgentAccessStore({
        readAccess: async () => {
          accessReads += 1;
          if (failAccessOnce) {
            failAccessOnce = false;
            return {
              access: {
                mode: null,
                autoApprove: null,
                folders: [],
                network: null,
                hooks: null,
                plugins: null,
                rules: null,
                notice: null,
              },
              readFailed: true,
            };
          }
          return {
            access: {
              mode: { label: "Approval mode", value: "Ask me first", flag: null },
              autoApprove: null,
              folders: [{ path: "/work/lens", kind: "workspace", mode: "rw", locked: false }],
              network: null,
              hooks: null,
              plugins: null,
              rules: null,
              notice: null,
            },
            readFailed: false,
          };
        },
        subscribeInvalidation: (fn) => {
          notifyAccess = fn;
          return () => {
            notifyAccess = null;
          };
        },
      }),
    );

    setAgentSessionsHistoryStoreForTest(
      ui,
      new AgentSessionsHistoryStore({
        readEndedSessions: async () => {
          sessionsReads += 1;
          return {
            sessions: [
              {
                agentId: "agent-harbor",
                runtimeId: "sess-old-1",
                harness: "claude",
                active: false,
                startedAt: 1000,
                stoppedAt: 2000,
              } as NexusRuntime & { runtimeId: string },
            ],
            gatewayUrl: "http://local-test",
            readFailed: false,
          };
        },
        subscribeInvalidation: (fn) => {
          notifySessions = fn;
          return () => {
            notifySessions = null;
          };
        },
      }),
    );

    setAgentProjectsStoreForTest(
      ui,
      new AgentProjectsStore({
        readProjects: async () => {
          projectsReads += 1;
          return {
            allProjects: [{ id: "p-lens", name: "Lens" }],
            projectReads: {},
            readFailed: false,
          };
        },
        subscribeInvalidation: (fn) => {
          notifyProjects = fn;
          return () => {
            notifyProjects = null;
          };
        },
      }),
    );

    setAgentGrantsStoreForTest(
      ui,
      new AgentGrantsStore({
        readAgentGrants: async () => ({
          library: null,
          config: {
            version: 1,
            multiGroupMode: false,
            groups: {},
            agentGroups: {},
            scopes: {
              "agent:agent-harbor": { instructions: "Plain words first." },
            },
            projectMembers: {
              "p-lens": { "agent-harbor": { roleId: "builder" } },
            },
            effective: {
              harness: "claude",
              cascade: [],
              effectiveSkillNames: [],
              launchConfig: null,
              provenance: {},
            },
          },
          hubEffective: null,
          toolRequirements: null,
          readOnly: false,
          hubReadOnly: false,
        }),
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
          points: [{ start: "2026-01-01T10:00:00Z", count: 6 }],
        }),
        subscribeInvalidation: () => () => {},
      }),
    );
    setAgentRamStoreForTest(
      ui,
      new AgentRamStore({
        readRam: async () => ({ usage: null, settings: null }),
        subscribeInvalidation: () => () => {},
      }),
    );

    const member = makeMember();
    const pageA = renderHook(() => useAgentPage(ui, member));
    const pageB = renderHook(() => ({
      access: useAgentAccessFact(ui, {
        agentId: "agent-harbor",
        harness: "claude",
        cwd: "/work/lens",
      }),
      sessions: useAgentSessionsHistoryFact(ui, {
        agentId: "agent-harbor",
        currentSessionId: "sess-harbor",
      }),
      projects: useAgentProjectsFact(ui, {
        agentId: "agent-harbor",
        harness: "claude",
        cwd: "/work/lens",
        gatewayUrl: "http://local-test",
        currentProjectName: null,
        baseConfig: pageA.result.current.grantsEntry.config,
        enabled: pageA.result.current.grantsEntry.status === "ready",
      }),
    }));

    await waitFor(() => {
      expect(pageA.result.current.sessionsHistory.status).toBe("ready");
      expect(pageB.result.current.sessions.status).toBe("ready");
      expect(pageA.result.current.projectsFact.status).toBe("ready");
      expect(pageA.result.current.accessEntry.status).toBe("unavailable");
    });

    expect(accessReads).toBe(1);
    expect(sessionsReads).toBe(1);
    expect(projectsReads).toBe(1);
    expect(pageA.result.current.summary.sections.rules.summary).toBe("Plain words first.");
    expect(pageA.result.current.summary.sections.sessions.summary).toBe("1 earlier one");

    // Reopen: failed access retries once and succeeds; settled sessions & projects do NOT reload
    pageA.unmount();
    pageB.unmount();
    const reopened = renderHook(() => useAgentPage(ui, member));
    await waitFor(() => {
      expect(reopened.result.current.accessEntry.status).toBe("ready");
      expect(reopened.result.current.summary.sections.access.summary).toBe("1 folder");
    });
    expect(accessReads).toBe(2);
    expect(sessionsReads).toBe(1);
    expect(projectsReads).toBe(1);

    // Event invalidations renew cleanly
    act(() => {
      notifyAccess?.("agent-harbor");
      notifySessions?.("agent-harbor");
      notifyProjects?.("agent-harbor");
    });
    await waitFor(() => {
      expect(accessReads).toBe(3);
      expect(sessionsReads).toBe(2);
      expect(projectsReads).toBe(2);
    });
    expect(AGENT_ACCESS_CHANGED).toBeTruthy();
    expect(AGENT_SESSIONS_HISTORY_CHANGED).toBeTruthy();
    expect(AGENT_PROJECTS_CHANGED).toBeTruthy();
  });

  it("rebuilds target.laneKey from live store snapshot when gatewayUrl arrives after mount", async () => {
    const listeners = new Set<() => void>();
    const stream = new NexusSessionStreamStore();
    let snapshot: NexusSnapshot = {
      status: { connected: false, gatewayUrl: null } as unknown as NexusSnapshot["status"],
      gatewayOffline: true,
      sourceEpoch: 1,
      threads: [],
      members: [makeMember()],
      runtimes: [makeRuntime()],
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
      sessionStream: stream,
      sessionLaneKey: (_name: string, opts: { gatewayUrl?: string; sessionId?: string }) =>
        `${opts.gatewayUrl ?? "missing"}:${opts.sessionId ?? ""}`,
      hookRequests: {
        watchLane: vi.fn(() => () => {}),
        subscribe: () => () => {},
        forLane: () => EMPTY_HOOKS,
      },
      ctx: { nav: { openSurface: vi.fn() } },
    } as unknown as NexusUi;
    cleanupUis.add(ui);

    setAgentAccessStoreForTest(
      ui,
      new AgentAccessStore({
        readAccess: async () => ({
          access: {
            notice: null,
            folders: [],
            mode: null,
            network: null,
            autoApprove: null,
            hooks: null,
            plugins: null,
            rules: null,
          },
          readFailed: false,
        }),
        subscribeInvalidation: () => () => {},
      }),
    );
    setAgentSessionsHistoryStoreForTest(
      ui,
      new AgentSessionsHistoryStore({
        readEndedSessions: async () => ({ sessions: [], gatewayUrl: null, readFailed: false }),
        subscribeInvalidation: () => () => {},
      }),
    );
    setAgentProjectsStoreForTest(
      ui,
      new AgentProjectsStore({
        readProjects: async () => ({ allProjects: [], projectReads: {}, readFailed: false }),
        subscribeInvalidation: () => () => {},
      }),
    );
    setAgentGrantsStoreForTest(
      ui,
      new AgentGrantsStore({
        readAgentGrants: async () => ({
          library: null,
          config: null,
          hubEffective: null,
          toolRequirements: null,
          readOnly: false,
          hubReadOnly: false,
        }),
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
        readActivity: async () => ({ available: false, points: [] }),
        subscribeInvalidation: () => () => {},
      }),
    );
    setAgentRamStoreForTest(
      ui,
      new AgentRamStore({
        readRam: async () => ({ usage: null, settings: null }),
        subscribeInvalidation: () => () => {},
      }),
    );

    const hook = renderHook(() => useAgentPage(ui, makeMember()));
    expect(hook.result.current.target.laneKey).toBe("missing:sess-harbor");
    expect(hook.result.current.target.gatewayUrl).toBeNull();

    act(() => {
      snapshot = {
        ...snapshot,
        status: { connected: true, gatewayUrl: "http://connected-gw" } as NexusSnapshot["status"],
        gatewayOffline: false,
      };
      for (const fn of listeners) fn();
    });

    await waitFor(() => {
      expect(hook.result.current.target.gatewayUrl).toBe("http://connected-gw");
      expect(hook.result.current.target.laneKey).toBe("http://connected-gw:sess-harbor");
    });
  });
});
