// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { requestPaneActivation } from "@/ui/workbench/routing";
import {
  AgentAccountStore,
  setAgentAccountStoreForTest,
} from "./agentAccountStore";
import { AgentBrief } from "./agentBrief";
import {
  AgentGrantsStore,
  setAgentGrantsStoreForTest,
  type AgentGrantsReadResult,
} from "./agentGrantsStore";
import { openAgentPage, openProfile } from "./components/NexusDirectory";
import type { LaneHookRequest } from "./hookRequests";
import type { McpGrantEffectiveResponse } from "./mcpGrantsApi";
import type { NexusMember, NexusRuntime } from "./model";
import type { AccountView } from "./nexusManagerApi";
import type { NexusUi } from "./runtime";
import { wearShipped } from "@/ui/theme-views/wearForTests";
import { NexusSessionStreamStore } from "./sessionStreamStore";
import type { NexusSnapshot } from "./store";

vi.mock("./BriefModelMenu", () => ({
  BriefModelMenu: ({ member, choose }: { member: { name: string }; choose: string }) => <p>Choices of {choose} for {member.name}</p>,
}));
vi.mock("./AgentAccountSwitch", () => ({
  AgentAccountSwitch: ({ member, onChanged, onClose }: { member: { agentId?: string }; onChanged?: () => void; onClose: () => void }) => (
    <button type="button" onClick={() => { onChanged?.(); onClose(); }}>Accounts of {member.agentId}</button>
  ),
}));
vi.mock("@/stores/workbench/explorer", () => ({
  requestExplorerFileOpen: vi.fn(),
}));
vi.mock("@/ui/workbench/routing", () => ({
  requestPaneActivation: vi.fn(),
}));
vi.mock("@/ui/features/analytics/useAnalytics", () => ({
  localTimezone: () => "UTC",
  useAnalyticsApi: () => ({}),
  useAnalyticsQuery: () => ({
    status: "ready",
    data: {
      agentId: "agent-harbor", agentName: "Harbor", series: [{ totalTokens: 40 }, { totalTokens: 100 }],
      sources: { nexusLogsDbAvailable: true, harnessUsageAvailable: false },
      totals: { inputTokens: 100, outputTokens: 40, cacheReadTokens: 900, cacheCreationTokens: 0, totalTokens: 1040, requests: 214, costUsd: 9, activeTimeMs: 0, activeTimeSource: "none" },
    },
  }),
}));
vi.mock("./components/AgentActivityBars", () => ({
  useAgentActivity: () => null,
  ActivityBars: () => <div data-testid="activity-bars-stub" />,
}));
vi.mock("./components/NexusDirectory", () => ({
  openProfile: vi.fn(),
  openAgentPage: vi.fn(),
}));

const LANE_KEY = JSON.stringify(["gw", "agent-harbor", "sess-harbor", "local"]);

function makeMember(over: Partial<NexusMember> = {}): NexusMember {
  return {
    agentId: "agent-harbor",
    name: "Harbor",
    agent: "codex",
    sessionId: "sess-harbor",
    role: "Builder",
    presence: "busy",
    currentWork: "Wiring the right rail brief",
    subagents: [
      {
        id: "sub-1",
        who: "Atlas",
        task: "Inspecting selectors",
        model: "flash",
        startedAt: Date.now() - 120_000,
        live: true,
      },
    ],
    ...over,
  };
}

function makeRuntime(over: Partial<NexusRuntime> = {}): NexusRuntime {
  const unknown = { status: "unknown", capability: "unverified" };
  return {
    agentId: "agent-harbor",
    runtimeId: "sess-harbor",
    harness: "codex",
    active: true,
    presence: "busy",
    transport: "pty",
    cwd: "/work/lens",
    startedAt: new Date(2025, 0, 1, 13, 38).getTime(),
    lastHeartbeat: new Date(2025, 0, 1, 16, 12).getTime(),
    model: "gpt-5",
    capabilities: ["compact"],
    modelReport: {
      backend: "codex",
      observerActive: true,
      reportRevision: 1,
      configured: unknown,
      turnSelected: unknown,
      responseReported: unknown,
      telemetry: {
        usage: unknown,
        quota: unknown,
        context: {
          status: "observed",
          capability: "supported",
          observation: {
            metadata: {
              source: "harness",
              nativeSessionId: "native-harbor",
              observedAt: 10_000,
            },
            usedPercent: { value: 64, provenance: "native" },
            usedTokens: { value: 128_000, provenance: "native" },
            effectiveCapacityTokens: { value: 200_000, provenance: "native" },
          },
        },
      },
    },
    ...over,
  } as unknown as NexusRuntime;
}

function makeAccount(): AccountView {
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
      windows: [{ label: "Week", weekly: true, percentLeft: 74, resetsAt: null }],
      observedAt: null,
      stale: false,
    },
  };
}

function makeGrantsData(): AgentGrantsReadResult {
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
        tools: [
          {
            toolId: "list_prs",
            wireName: "github__list_prs",
            allowed: true,
            effect: "allow",
            reason: "grant",
            isOverride: true,
            globalEnabled: true,
          },
        ],
      },
    ],
  };
  return {
    library: {
      skills: [
        {
          name: "nexus-bus",
          description: "Nexus messaging",
          source: "nexus",
          locked: true,
          allowedTools: [],
          requiredMcpServers: [],
        },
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
    config: {
      version: 1,
      multiGroupMode: false,
      groups: {},
      agentGroups: {},
      scopes: {},
      effective: {
        harness: "codex",
        cascade: [],
        effectiveSkillNames: ["nexus-bus", "review"],
        launchConfig: null,
        provenance: {
          skills: {
            review: { source: "agent:agent-harbor", enabled: true, overridden: false },
          },
        },
      },
    },
    hubEffective,
    toolRequirements: null,
    readOnly: false,
    hubReadOnly: false,
  };
}

function makeUi(options?: {
  member?: NexusMember | null;
  runtime?: NexusRuntime | null;
  connected?: boolean;
  stream?: NexusSessionStreamStore;
  hooks?: readonly LaneHookRequest[];
}) {
  const member = options?.member === undefined ? makeMember() : options.member;
  const runtime = options?.runtime === undefined ? makeRuntime() : options.runtime;
  const connected = options?.connected ?? true;
  const stream = options?.stream ?? new NexusSessionStreamStore();
  const hooks = options?.hooks ?? [];
  const snapshot: NexusSnapshot = {
    status: {
      connected,
      gatewayUrl: "http://local-test",
    } as NexusSnapshot["status"],
    gatewayOffline: !connected,
    sourceEpoch: 1,
    threads: [],
    members: member ? [member] : [],
    runtimes: runtime ? [runtime] : [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };

  const openAgentSession = vi.fn();
  const runAgentLifecycleAction = vi.fn(async () => {});
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
    },
    sessionStream: stream,
    sessionLaneKey: () => LANE_KEY,
    memberForAgent: () => member,
    hookRequests: {
      watchLane: vi.fn(() => () => {}),
      subscribe: () => () => {},
      forLane: () => hooks,
    },
    openAgentSession,
    runAgentLifecycleAction,
    openAgentSessionInRail: vi.fn(),
    ctx: {
      nav: { openSurface: vi.fn() },
      fail: vi.fn(),
    },
  } as unknown as NexusUi;

  return { ui, stream, openAgentSession, runAgentLifecycleAction };
}

const cleanupUis = new Set<NexusUi>();

beforeEach(() => {
  document.documentElement.dataset.lensLayout = "quiet";
  window.localStorage.clear();
});

afterEach(async () => {
  cleanup();
  await wearShipped(null);
  for (const ui of cleanupUis) {
    setAgentGrantsStoreForTest(ui, null);
    setAgentAccountStoreForTest(ui, null);
  }
  cleanupUis.clear();
  delete document.documentElement.dataset.lensLayout;
  window.localStorage.clear();
  vi.mocked(requestExplorerFileOpen).mockReset();
  vi.mocked(requestPaneActivation).mockReset();
  vi.mocked(openProfile).mockReset();
  vi.mocked(openAgentPage).mockReset();
  vi.restoreAllMocks();
});

describe("AgentBriefRail in Obsidian Deco", () => {
  it("keeps every part in a column and opens on now, with the account and what goes on", async () => {
    const stream = new NexusSessionStreamStore();
    stream.apply({
      session: LANE_KEY,
      op: "upsert",
      row: {
        id: "msg-1",
        role: "operator",
        when: new Date(2025, 0, 1, 15, 30).getTime(),
        text: '<nexus from="Beacon" kind="agent" scope="dm" id="m_1">Ready for review</nexus>',
      },
    });
    stream.apply({
      session: LANE_KEY,
      op: "upsert",
      row: {
        id: "user-1",
        role: "operator",
        when: new Date(2025, 0, 1, 15, 40).getTime(),
        text: "Build the right rail brief",
      },
    });
    stream.apply({
      session: LANE_KEY,
      op: "upsert",
      row: {
        id: "tool-1",
        role: "agent",
        when: new Date(2025, 0, 1, 15, 58).getTime(),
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

    const { ui, openAgentSession, runAgentLifecycleAction } = makeUi({ stream });
    cleanupUis.add(ui);

    const writeSkillScope = vi.fn(async () => {});
    const writeMcpGrant = vi.fn(async () => {});
    setAgentGrantsStoreForTest(
      ui,
      new AgentGrantsStore({
        readAgentGrants: async () => makeGrantsData(),
        writeSkillScope,
        writeMcpGrant,
        subscribeInvalidation: () => () => {},
      }),
    );
    setAgentAccountStoreForTest(
      ui,
      new AgentAccountStore({
        readAccounts: async () => ({
          providerAvailable: true,
          accounts: [makeAccount()],
        }),
        subscribeInvalidation: () => () => {},
      }),
    );

    render(
      <AgentBrief
        ui={ui}
        name="Harbor"
        authority={{
          agentId: "agent-harbor",
          sessionId: "sess-harbor",
          gatewayUrl: "http://local-test",
        }}
      />,
    );

    expect(screen.getByTestId("nexus-agent-brief")).toBeTruthy();
    expect(screen.getByText("Wiring the right rail brief")).toBeTruthy();
    expect(screen.getByText("64%")).toBeTruthy();
    expect(screen.getByText("Make room")).toBeTruthy();

    await waitFor(() => {
      expect(screen.getByText("1 help it")).toBeTruthy();
      expect(screen.getByText("1 from others")).toBeTruthy();
    });

    // Every part keeps its place in the column; what goes on now is open first.
    const column = within(screen.getByRole("navigation", { name: "Parts of the brief" }));
    expect(column.getAllByRole("button").map((button) => button.querySelector("small")?.textContent)).toEqual([
      "Now", "Events", "Helpers", "Files", "Others", "Skills", "Tools", "MCPs", "Access", "Use", "Session", "Controls",
    ]);
    const open = (label: string) => fireEvent.click(column.getByText(label));
    const pressed = () => column.getAllByRole("button", { pressed: true }).map((button) => button.querySelector("small")?.textContent);
    expect(pressed()).toEqual(["Now"]);
    expect(screen.getByText("Account")).toBeTruthy();
    expect(screen.getByText("What happened")).toBeTruthy();

    // The small values open their choices in place
    fireEvent.click(screen.getByRole("button", { name: /^Model/ }));
    expect(await screen.findByText("Choices of model for Harbor")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Model/, hidden: true }));
    fireEvent.click(screen.getByRole("button", { name: /^Thinks/, hidden: true }));
    expect(await screen.findByText("Choices of effort for Harbor")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Thinks/, hidden: true }));

    // Header actions
    fireEvent.click(screen.getByRole("button", { name: "Message" }));
    expect(openAgentSession.mock.calls).toEqual([["Harbor", expect.objectContaining({ agentId: "agent-harbor", sessionId: "sess-harbor" })]]);
    fireEvent.click(screen.getByRole("button", { name: "Agent page" }));
    expect(openProfile).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Memory" }));
    expect(openAgentPage).toHaveBeenCalledTimes(1);

    // Skills: toggling a skill writes scope and shows next-start notice
    open("Skills");
    expect(pressed()).toEqual(["Skills"]);
    expect(screen.getByText("review")).toBeTruthy();
    const skillSwitch = screen.getByRole("switch", { name: "review" });
    fireEvent.click(skillSwitch);
    await waitFor(() => {
      expect(writeSkillScope).toHaveBeenCalledTimes(1);
      expect(screen.getAllByText("Skills count from its next start.").length).toBeGreaterThanOrEqual(1);
    });

    // Escape goes back to what goes on now
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByLabelText("Find a skill")).toBeNull();
    expect(pressed()).toEqual(["Now"]);

    // Tools: live MCP toggle counts at once
    open("Tools");
    expect(screen.getByText("List prs")).toBeTruthy();
    expect(screen.getByText("Counts at once.")).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "List prs" }));
    await waitFor(() => {
      expect(writeMcpGrant).toHaveBeenCalledWith("agent-harbor", "github__list_prs", "deny", 1);
    });

    // What happened: the person's words, files with what was done to them, others with their face
    open("Events");
    const happened = document.querySelector(".nx-brief-timeline") as HTMLElement;
    expect([...happened.querySelectorAll("[data-kind]")].map((row) => (row as HTMLElement).dataset.kind)).toEqual(["now", "file", "you", "message"]);
    expect(happened.querySelector(".nx-brief-timeline-wave")).toBeTruthy();
    open("Others");
    expect(document.querySelector(".nx-brief-message")!.textContent).toContain("Ready for review");
    open("Helpers");
    expect(screen.getAllByText("Atlas").length).toBeGreaterThanOrEqual(1);
    open("Access");
    await waitFor(() => expect(screen.getByText("/work/lens")).toBeTruthy());
    expect(screen.getByText("Reads and writes")).toBeTruthy();

    // Files opens a file in the explorer
    open("Files");
    const filesSubview = document.querySelector(".nx-brief-subview") as HTMLElement;
    fireEvent.click(within(filesSubview).getByText("AgentBriefRail.tsx"));
    expect(within(filesSubview).getByText("In this step")).toBeTruthy();
    expect(within(filesSubview).getByText("Made, 15:58")).toBeTruthy();
    expect(requestPaneActivation).toHaveBeenCalled();
    expect(requestExplorerFileOpen).toHaveBeenCalledWith("src/AgentBriefRail.tsx");

    // The button to all of them stands under the list, not in it
    open("Skills");
    const all = screen.getByRole("button", { name: "All skills, by pack" });
    fireEvent.click(all);
    expect(ui.ctx.nav.openSurface).toHaveBeenLastCalledWith("nexus", expect.objectContaining({ view: "profile", tab: "skills", agentId: "agent-harbor" }), { title: "Nexus" });
    expect(all.closest(".nx-brief-list")).toBeNull();
    expect(screen.getByLabelText("Find a skill").closest(".nx-brief-list")).toBeNull();

    // What can be done with it has a place of its own
    open("Session");
    expect(screen.queryByRole("button", { name: /^Restart/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    fireEvent.click(screen.getByText("Accounts of agent-harbor"));
    expect(screen.queryByText("Accounts of agent-harbor")).toBeNull();
    expect(screen.getByText("The other account counts from its next start.")).toBeTruthy();
    // It asks once more, right there, and only then restarts exactly this agent
    fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    expect(runAgentLifecycleAction).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Restart now" }));
    expect(runAgentLifecycleAction).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: "agent-harbor" }), "restart");
    open("Controls");
    fireEvent.click(screen.getByRole("button", { name: /^End its process/ }));
    fireEvent.click(await screen.findByRole("button", { name: "End it now" }));
    expect(runAgentLifecycleAction).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: "agent-harbor" }), "stop");
    fireEvent.click(screen.getByRole("button", { name: /^Own window/ }));
    expect(ui.openAgentSessionInRail).toHaveBeenCalledWith("Harbor", expect.objectContaining({ sessionId: "sess-harbor" }), "float");

    // Use: tokens of the chosen days, the account and what is left of it
    open("Use");
    const useSubview = document.querySelector(".nx-brief-subview") as HTMLElement;
    expect(within(useSubview).getByText("74% left")).toBeTruthy();
    expect(within(useSubview).getByText("214")).toBeTruthy();
    expect(within(useSubview).getByText("90%")).toBeTruthy();
    expect(within(useSubview).getAllByRole("button", { pressed: true }).map((button) => button.textContent)).toEqual(["1 day"]);
    open("Now");
    expect(screen.getByText("Make room")).toBeTruthy();
  });

  it("omits empty live rows and shows honest sign-in and empty-turn copy", async () => {
    const member = makeMember({
      presence: "needs_setup",
      currentWork: undefined,
      subagents: [],
    });
    const { ui } = makeUi({ member, runtime: null });
    cleanupUis.add(ui);

    setAgentGrantsStoreForTest(
      ui,
      new AgentGrantsStore({
        readAgentGrants: async () => makeGrantsData(),
        subscribeInvalidation: () => () => {},
      }),
    );
    setAgentAccountStoreForTest(
      ui,
      new AgentAccountStore({
        readAccounts: async () => ({ providerAvailable: false, accounts: [] }),
        subscribeInvalidation: () => () => {},
      }),
    );

    render(
      <AgentBrief
        ui={ui}
        name="Harbor"
        authority={{
          agentId: "agent-harbor",
          sessionId: "sess-harbor",
          gatewayUrl: "http://local-test",
        }}
      />,
    );

    expect(screen.getByText("Its sign-in has run out.")).toBeTruthy();
    expect(screen.queryByText(/help it/i)).toBeNull();
    expect(screen.queryByText(/from others/i)).toBeNull();
    expect(screen.getAllByText("Unknown").length).toBeGreaterThanOrEqual(1);
  });
});

/** The themes that arrange this page themselves. */
const DRAWN = ["obsidian-starlight", "paper"];

it.each(DRAWN)("leaves what stands beside a chat to a theme that draws it, with a key for every section (%s)", async (theme) => {
  await wearShipped(theme);
  const { ui, openAgentSession } = makeUi();
  cleanupUis.add(ui);
  render(<AgentBrief ui={ui} name="Harbor" authority={{ agentId: "agent-harbor", sessionId: "sess-harbor", gatewayUrl: "http://local-test" }} />);
  const brief = within(screen.getByTestId("nexus-agent-brief"));
  expect(brief.queryByText("64%")).toBeTruthy();
  expect(within(brief.getByRole("region", { name: "Now" })).getByText("Wiring the right rail brief")).toBeTruthy();
  expect(within(brief.getByRole("region", { name: "Beside Harbor" })).getByText("Atlas")).toBeTruthy();
  fireEvent.click(brief.getByRole("button", { name: "Message" }));
  expect(openAgentSession).toHaveBeenCalledWith("Harbor", expect.objectContaining({ sessionId: "sess-harbor" }));
  const keys = within(brief.getByRole("navigation", { name: "Parts of the brief" }));
  expect(keys.getAllByRole("button")).toHaveLength(12);
  fireEvent.click(keys.getByRole("button", { name: /^Session/ }));
  expect(brief.getByRole("heading", { name: "This session" })).toBeTruthy();
  expect(brief.queryByRole("region", { name: "Now" })).toBeNull();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(brief.getByRole("region", { name: "Now" })).toBeTruthy();
});
