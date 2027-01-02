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
import {
  AgentAccountStore,
  setAgentAccountStoreForTest,
} from "./agentAccountStore";
import {
  AgentActivityStore,
  setAgentActivityStoreForTest,
} from "./agentActivityStore";
import {
  AgentRamStore,
  setAgentRamStoreForTest,
} from "./agentRamStore";
import { bindSettingsLinkOpener } from "@/ui/features/app-pages/settings/settingsLinks";
import {
  consumePendingMachinesSettingsIntent,
  NEXUS_MACHINES_SETTINGS_PAGE_ID,
} from "./nexusSettingsCommands";
import { AgentsView } from "./components/AgentDirectory";
import { useSurfaceRightState, useWholeScreenSlotsStore, WholeScreenOwnerContext, WholeScreenRightTarget, WholeScreenSlotsProvider } from "@/ui/workbench/wholeScreen/surfaceSlots";
import { openAgentPage, openProfile } from "./components/NexusDirectory";
import type { NexusMember, NexusRuntime } from "./model";
import type { AccountView } from "./nexusManagerApi";
import type { NexusUi } from "./runtime";
import { wearShipped } from "@/ui/theme-views/wearForTests";
import { NexusSessionStreamStore } from "./sessionStreamStore";
import type { NexusSnapshot } from "./store";

vi.mock("./components/NexusDirectory", async () => {
  const actual = await vi.importActual<typeof import("./components/NexusDirectory")>(
    "./components/NexusDirectory",
  );
  return {
    ...actual,
    openProfile: vi.fn(),
    openAgentPage: vi.fn(),
  };
});

function makeMember(over: Partial<NexusMember> = {}): NexusMember {
  return {
    agentId: "agent-harbor",
    name: "Harbor",
    agent: "codex",
    sessionId: "sess-harbor",
    role: "Builder",
    presence: "busy",
    currentWork: "Wiring places and list",
    ...over,
  };
}

function makeRuntime(over: Partial<NexusRuntime> = {}): NexusRuntime {
  return {
    agentId: "agent-harbor",
    runtimeId: "sess-harbor",
    harness: "codex",
    active: true,
    presence: "busy",
    transport: "pty",
    cwd: "/work/lens",
    ...over,
  } as NexusRuntime;
}

function makeAccount(): AccountView {
  return {
    id: "acc-codex",
    harness: "codex",
    label: "Work",
    profileMode: "isolated",
    status: "active",
    configVersion: 1,
    configDrifted: false,
    authRevision: 1,
    attachedIdentities: [{ agentId: "agent-harbor", name: "Harbor" }],
    usage: {
      windows: [{ label: "Week", weekly: true, percentLeft: 62, resetsAt: null }],
      observedAt: null,
      stale: false,
    },
  };
}

function makeUi(
  members: NexusMember[],
  runtimes: NexusRuntime[],
  overrides: Partial<NexusSnapshot> = {},
) {
  const stream = new NexusSessionStreamStore();
  const snapshot: NexusSnapshot = {
    status: {
      connected: true,
      gatewayUrl: "http://local-test",
    } as NexusSnapshot["status"],
    gatewayOffline: false,
    sourceEpoch: 1,
    threads: [],
    members,
    runtimes,
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    ...overrides,
  };
  const openSurface = vi.fn();
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: vi.fn(async () => {}),
    },
    sessionStream: stream,
    openConversation: vi.fn(),
    ctx: {
      nav: { openSurface },
      fail: vi.fn(),
    },
  } as unknown as NexusUi;
  return { ui, openSurface };
}

const cleanupUis = new Set<NexusUi>();

beforeEach(() => {
  document.documentElement.dataset.lensLayout = "quiet";
});

afterEach(async () => {
  cleanup();
  await wearShipped(null);
  for (const ui of cleanupUis) {
    setAgentActivityStoreForTest(ui, null);
    setAgentRamStoreForTest(ui, null);
    setAgentAccountStoreForTest(ui, null);
  }
  cleanupUis.clear();
  delete document.documentElement.dataset.lensLayout;
  vi.mocked(openProfile).mockReset();
  vi.mocked(openAgentPage).mockReset();
  vi.restoreAllMocks();
});

describe("AgentsPageDeco in Obsidian Deco", () => {
  it("renders Places with used-only harnesses, switches to List on search, and opens Harness and RAM sheets", async () => {
    const members = [
      makeMember({
        agentId: "agent-harbor",
        name: "Harbor",
        agent: "codex",
        presence: "busy",
        currentWork: "Building Agents page",
      }),
      makeMember({
        agentId: "agent-beacon",
        name: "Beacon",
        agent: "claude",
        sessionId: "sess-beacon",
        role: "Reviewer",
        presence: "online",
        currentWork: undefined,
      }),
    ];
    const runtimes = [
      makeRuntime({ agentId: "agent-harbor", runtimeId: "sess-harbor", harness: "codex" }),
      makeRuntime({ agentId: "agent-beacon", runtimeId: "sess-beacon", harness: "claude", presence: "online" }),
    ];

    const { ui, openSurface } = makeUi(members, runtimes);
    cleanupUis.add(ui);

    const saveSettings = vi.fn(async (update) => ({
      defaults: { memoryHigh: "6G", memoryMax: "8G", harnesses: {} },
      applyPolicy: "next_natural_restart",
      ...update,
    }));

    setAgentActivityStoreForTest(
      ui,
      new AgentActivityStore({
        readActivity: async () => ({
          available: true,
          points: [{ start: "2026-01-01T10:00:00Z", count: 7 }],
        }),
        subscribeInvalidation: () => () => {},
      }),
    );
    setAgentRamStoreForTest(
      ui,
      new AgentRamStore({
        readRam: async () => ({
          usage: {
            available: true,
            machine: { currentBytes: 4 * 1024 ** 3, peakBytes: 4 * 1024 ** 3, limitBytes: null, history: [] },
            agents: [
              {
                agentId: "agent-harbor",
                name: "Harbor",
                state: "running",
                currentBytes: 2.5 * 1024 ** 3,
                peakBytes: 3 * 1024 ** 3,
                limitBytes: null,
              },
              {
                agentId: "agent-beacon",
                name: "Beacon",
                state: "running",
                currentBytes: 1.5 * 1024 ** 3,
                peakBytes: 2 * 1024 ** 3,
                limitBytes: null,
              },
            ],
            restarts: [],
          },
          settings: {
            defaults: { memoryHigh: "6G", memoryMax: "8G", harnesses: {} },
            global: { memoryHigh: "6G", memoryMax: "8G" },
            harnesses: {},
            agents: {},
            applyPolicy: "next_natural_restart",
          },
        }),
        saveSettings,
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

    render(<AgentsView ui={ui} />);

    // Places view opens by default with used-only harnesses (Codex + Claude Code, not OpenCode/Hermes)
    expect(screen.getByTestId("nexus-agents-places")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Codex, 1 agent/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Claude Code, 1 agent/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /OpenCode/i })).toBeNull();

    // RAM pill appears once RAM reading arrives
    await waitFor(() => {
      expect(screen.getByTestId("nexus-agents-ram-btn").textContent).toContain("4 GB RAM");
    });

    // Clicking a floating program medallion opens Harness pull-over sheet
    fireEvent.click(screen.getByRole("button", { name: /Codex, 1 agent/i }));
    const harnessSheet = screen.getByTestId("nexus-agents-harness-sheet");
    expect(within(harnessSheet).getByText(/1 agent runs on it, 1 working now/i)).toBeTruthy();
    await waitFor(() => {
      expect(within(harnessSheet).getByText("Work")).toBeTruthy();
    });

    // Escape already prevented by another handler does NOT close the sheet
    const preventedEscape = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    preventedEscape.preventDefault();
    window.dispatchEvent(preventedEscape);
    expect(screen.getByTestId("nexus-agents-harness-sheet")).toBeTruthy();

    // Unhandled Escape closes the sheet
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("nexus-agents-harness-sheet")).toBeNull();

    // Opening RAM overview sheet and stepping global limit saves through command
    fireEvent.click(screen.getByTestId("nexus-agents-ram-btn"));
    const ramSheet = screen.getByTestId("nexus-agents-ram-sheet");
    fireEvent.click(within(ramSheet).getByRole("button", { name: "More global slow down limit" }));
    await waitFor(() => {
      expect(saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          global: { memoryHigh: "6.5G", memoryMax: "8G" },
        }),
      );
    });
    fireEvent.click(within(ramSheet).getByRole("button", { name: "Close" }));

    // Clicking an agent face on Places opens the Agent side drawer (not straight to chat)
    fireEvent.click(screen.getByRole("button", { name: /Harbor,/i }));
    const agentSheet = screen.getByTestId("nexus-agents-agent-sheet");
    expect(within(agentSheet).getByRole("heading", { name: "Harbor" })).toBeTruthy();
    expect(within(agentSheet).getByText("Builder, Codex, This computer")).toBeTruthy();
    expect(within(agentSheet).getByText("Building Agents page")).toBeTruthy();
    await waitFor(() => {
      expect(within(agentSheet).getByText(/7 messages/i)).toBeTruthy();
      expect(within(agentSheet).getByText(/2\.5 GB of 8 GB/i)).toBeTruthy();
    });
    // Profile button inside drawer opens Profile
    fireEvent.click(within(agentSheet).getByRole("button", { name: "Profile" }));
    expect(openProfile).toHaveBeenCalledTimes(1);
    fireEvent.click(within(agentSheet).getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("nexus-agents-agent-sheet")).toBeNull();

    // Typing in search switches automatically to List and renders sparkline
    const input = screen.getByLabelText("Find an agent");
    fireEvent.change(input, { target: { value: "harb" } });
    const list = screen.getByTestId("nexus-agents-list");
    expect(within(list).getByText("1 found")).toBeTruthy();
    expect(within(list).getByText("Harbor")).toBeTruthy();
    await waitFor(() => {
      expect(within(list).getByRole("img", { name: /7 messages in the last 42 hours/i })).toBeTruthy();
    });

    // Pressing Enter opens the first matching agent in the side drawer
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByTestId("nexus-agents-agent-sheet")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("nexus-agents-agent-sheet")).toBeNull();

    // Clearing search returns to Places
    fireEvent.change(input, { target: { value: "" } });
    expect(screen.getByTestId("nexus-agents-places")).toBeTruthy();

    // New agent button opens new-agent surface
    fireEvent.click(screen.getByRole("button", { name: "New agent" }));
    expect(openSurface).toHaveBeenCalledWith(
      "nexus",
      { view: "new-agent" },
      { title: "New agent" },
    );
  });

  it("shows pending permission request with Allow once and Don't allow inside the Agent side drawer", async () => {
    const members = [
      makeMember({
        agentId: "agent-harbor",
        name: "Harbor",
        agent: "codex",
        sessionId: "sess-harbor",
        presence: "waiting",
        currentWork: "Waiting for approval",
      }),
    ];
    const runtimes = [
      makeRuntime({
        agentId: "agent-harbor",
        runtimeId: "sess-harbor",
        harness: "codex",
        presence: "waiting",
      }),
    ];
    const { ui } = makeUi(members, runtimes);
    cleanupUis.add(ui);

    const pendingRequest = {
      gatewayUrl: "http://local-test",
      agentId: "agent-harbor",
      sessionId: "sess-harbor",
      streamIncarnation: "inc-1",
      offerSeq: 1,
      requestId: "req-1",
      method: "session/request_permission" as const,
      toolCall: { toolCallId: "tc-1", title: "Run build test in workspace" },
      options: [
        { optionId: "opt-allow", name: "Allow once", kind: "allow_once" as const },
        { optionId: "opt-deny", name: "Don't allow", kind: "reject_once" as const },
      ],
      harness: "codex",
      createdAtMs: 1000,
      state: "pending" as const,
      submitting: false,
    };
    const reply = vi.fn(async () => ({
      requestId: "req-1",
      state: "settled" as const,
      resolvedBy: "lens",
      settledAtMs: 2000,
    }));
    const pendingRows = [pendingRequest];
    (ui as unknown as { hookRequests: unknown }).hookRequests = {
      watchLane: () => () => {},
      subscribe: () => () => {},
      forLane: () => pendingRows,
      reply,
    };

    setAgentActivityStoreForTest(
      ui,
      new AgentActivityStore({
        readActivity: async () => ({ available: true, points: [] }),
        subscribeInvalidation: () => () => {},
      }),
    );
    setAgentRamStoreForTest(
      ui,
      new AgentRamStore({
        readRam: async () => ({ usage: null, settings: null }),
        saveSettings: vi.fn(),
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

    render(<AgentsView ui={ui} />);
    fireEvent.click(screen.getByRole("button", { name: /Harbor,/i }));

    const askBox = screen.getByTestId("nexus-agents-agent-ask");
    expect(within(askBox).getByText("Run build test in workspace")).toBeTruthy();

    fireEvent.click(within(askBox).getByRole("button", { name: "Allow once" }));
    await waitFor(() => {
      expect(reply).toHaveBeenCalledWith(pendingRequest, {
        outcome: { outcome: "selected", optionId: "opt-allow" },
      });
    });
  });

  it("brings the card of an agent back when the large window's right rail was folded and the same agent is pressed again", () => {
    const { ui } = makeUi([makeMember()], [makeRuntime()]);
    cleanupUis.add(ui);
    const owner = { surfaceId: "agents", wholeScreen: true, ownsLeftRail: true, ownsRightDrawer: true };
    const Rail = () => {
      const store = useWholeScreenSlotsStore();
      const { open, activeTabId } = useSurfaceRightState("agents");
      return <aside>
        <button type="button" onClick={() => store?.toggleRightDrawer("agents")}>Fold</button>
        {open && activeTabId ? <WholeScreenRightTarget owner="agents" tabId={activeTabId} shown /> : null}
      </aside>;
    };
    render(<WholeScreenSlotsProvider>
      <WholeScreenOwnerContext.Provider value={owner}><AgentsView ui={ui} /></WholeScreenOwnerContext.Provider>
      <Rail />
    </WholeScreenSlotsProvider>);
    const press = () => fireEvent.click(screen.getByRole("button", { name: /Harbor,/i }));
    press();
    expect(screen.getByTestId("nexus-agents-agent-sheet").closest("aside")).toBeTruthy();
    fireEvent.click(screen.getByText("Fold"));
    expect(screen.queryByTestId("nexus-agents-agent-sheet")).toBeNull();
    press();
    expect(screen.getByTestId("nexus-agents-agent-sheet").closest("aside")).toBeTruthy();
  });

  it("keeps the classic Agents view untouched on non-Deco themes", () => {
    delete document.documentElement.dataset.lensLayout;
    const { ui } = makeUi([makeMember()], [makeRuntime()]);
    render(<AgentsView ui={ui} />);
    expect(screen.queryByTestId("nexus-agents-places")).toBeNull();
    expect(screen.getByPlaceholderText("Search agents, roles or harnesses")).toBeTruthy();
  });

  it("shows Could not read the agent list with Try again instead of No agents yet when roster reading fails", () => {
    const { ui } = makeUi([], [], {
      errors: { members: "Could not read the agent list (bridge unavailable)." },
    });
    const refreshSpy = vi.spyOn(ui.store, "refresh").mockResolvedValue(undefined);
    render(<AgentsView ui={ui} />);
    expect(screen.getByText("Could not read the agent list")).toBeTruthy();
    expect(screen.queryByText("No agents yet")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });

  it("shows <machine> can't be reached with click-to-Settings and right-click Open <machine> in Settings for remote unreachable agents while keeping local unreachable as Not responding", async () => {
    const remoteUnreachable = makeMember({
      name: "worker@other-computer",
      agentId: "ag-remote-down",
      sessionId: "s-remote-down",
      presence: "unreachable",
      remote: true,
      node: "other-computer",
    });
    const localUnreachable = makeMember({
      name: "local-helper",
      agentId: "ag-local-down",
      sessionId: "s-local-down",
      presence: "unreachable",
    });
    const { ui } = makeUi([remoteUnreachable, localUnreachable], []);
    render(<AgentsView ui={ui} />);
    fireEvent.click(screen.getByRole("button", { name: "List" }));

    expect(screen.getByText("Not responding")).toBeTruthy();
    const machineLink = screen.getByTestId("nexus-agents-unreachable-worker");
    expect(machineLink.textContent).toBe("other-computer can't be reached");

    const openedSettings: unknown[] = [];
    const unbind = bindSettingsLinkOpener((target) => {
      openedSettings.push(target);
      return true;
    });
    try {
      fireEvent.click(machineLink);
      expect(openedSettings).toEqual([{ pageId: NEXUS_MACHINES_SETTINGS_PAGE_ID }]);
      expect(consumePendingMachinesSettingsIntent()).toEqual({ node: "other-computer" });

      const rowButton = machineLink.closest("button");
      expect(rowButton).toBeTruthy();
      fireEvent.contextMenu(rowButton!, { clientX: 20, clientY: 20 });
      const menuItem = await screen.findByRole("menuitem", {
        name: "Open other-computer in Settings",
      });
      fireEvent.click(menuItem);
      expect(openedSettings).toEqual([
        { pageId: NEXUS_MACHINES_SETTINGS_PAGE_ID },
        { pageId: NEXUS_MACHINES_SETTINGS_PAGE_ID },
      ]);
      expect(consumePendingMachinesSettingsIntent()).toEqual({ node: "other-computer" });
    } finally {
      unbind();
    }
  });
});

describe("in a theme that draws the page", () => {
  const names = ["Harbor", "Beacon", "Anchor", "Buoy", "Cable", "Deck", "Ebb", "Fog", "Gale", "Helm"];
  const crew = (count: number) => makeUi(
    names.slice(0, count).map((name, at) => makeMember({ agentId: `agent-${at}`, name, sessionId: `sess-${at}`, presence: at ? "online" : "busy", currentWork: at ? undefined : "Building the pier" })),
    names.slice(0, count).map((_, at) => makeRuntime({ agentId: `agent-${at}`, runtimeId: `sess-${at}`, presence: at ? "online" : "busy" })),
  ).ui;

  /** The themes that arrange this page themselves. */
  const DRAWN = ["obsidian-starlight", "paper"];
  it.each(DRAWN)("puts the agents at their computer, opens one, a program, the list, and finds somebody (%s)", async (theme) => {
    await wearShipped(theme);
    const ui = crew(2);
    cleanupUis.add(ui);
    render(<AgentsView ui={ui} />);
    expect(screen.queryByTestId("nexus-agents-places")).toBeNull();
    const harbor = screen.getByRole("button", { name: /^Harbor,/ });
    expect(harbor.textContent).toContain("Building the pier");
    fireEvent.click(harbor);
    expect(await screen.findByTestId("nexus-agents-agent-sheet")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(within(screen.getByRole("navigation", { name: "Programs" })).getByRole("button", { name: /2 agents$/ }));
    expect(await screen.findByTestId("nexus-agents-harness-sheet")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "List" }));
    expect(screen.getByTestId("nexus-agents-list")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Places" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Find an agent" }), { target: { value: "Beacon" } });
    expect(within(screen.getByTestId("nexus-agents-list")).getAllByRole("button")).toHaveLength(1);
  });

  it("draws no more of 60 agents on 7 computers than the sky holds, who waits first, and leads to all of them", async () => {
    await wearShipped("obsidian-starlight");
    const at = (n: number) => (n < 40 ? {} : { node: `box-${n % 6}`, remote: true });
    const { ui } = makeUi(
      Array.from({ length: 60 }, (_, n) => makeMember({ agentId: `a${n}`, name: `Agent ${n}`, sessionId: `s${n}`, presence: n === 39 ? "waiting" : n % 2 ? "busy" : "online", currentWork: undefined, ...at(n) } as never)),
      Array.from({ length: 60 }, (_, n) => makeRuntime({ agentId: `a${n}`, runtimeId: `s${n}`, presence: n === 39 ? "waiting" : n % 2 ? "busy" : "online", ...at(n) } as never)),
    );
    cleanupUis.add(ui);
    render(<AgentsView ui={ui} />);
    const bodies = [...document.querySelectorAll(".sl-agent")];
    expect(bodies.length).toBeLessThanOrEqual(14);
    expect(bodies[0].textContent).toContain("Agent 39");
    expect(document.querySelectorAll(".sl-moon")).toHaveLength(3);
    expect(screen.getByRole("button", { name: /4 more computers/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^\d+ rest, show all 40$/ }));
    expect(screen.getByTestId("nexus-agents-list")).toBeTruthy();
  });

  it("shows many of them with face and name alone", async () => {
    await wearShipped("obsidian-starlight");
    const ui = crew(10);
    cleanupUis.add(ui);
    render(<AgentsView ui={ui} />);
    expect(document.querySelectorAll(".sl-agent[data-small]")).toHaveLength(10);
  });

  it("gives the agents houses that never grow: who waits has a window, and the last one counts the others", async () => {
    await wearShipped("paper");
    const at = (n: number) => (n < 40 ? {} : { node: `box-${n % 6}`, remote: true });
    const { ui } = makeUi(
      Array.from({ length: 60 }, (_, n) => makeMember({ agentId: `a${n}`, name: `Agent ${n}`, sessionId: `s${n}`, presence: n === 39 ? "waiting" : n % 2 ? "busy" : "online", currentWork: undefined, ...at(n) } as never)),
      Array.from({ length: 60 }, (_, n) => makeRuntime({ agentId: `a${n}`, runtimeId: `s${n}`, presence: n === 39 ? "waiting" : n % 2 ? "busy" : "online", ...at(n) } as never)),
    );
    cleanupUis.add(ui);
    render(<AgentsView ui={ui} />);
    const houses = [...document.querySelectorAll(".pp-house")];
    expect(houses.length).toBeLessThanOrEqual(3);
    const windows = [...houses[0].querySelectorAll(".pp-room")];
    expect(windows).toHaveLength(6);
    expect(windows[0].textContent).toContain("Agent 39");
    fireEvent.click(screen.getByRole("button", { name: "35 more, show all 40" }));
    expect(screen.getByTestId("nexus-agents-list")).toBeTruthy();
  });

  it("an agent that starts to wait glides up to the others who wait, and the rows follow one after the other", () => {
    const moves: { line: string; from: Keyframe; timing: KeyframeAnimationOptions }[] = [];
    Element.prototype.animate = function (this: Element, frames: Keyframe[], timing: KeyframeAnimationOptions) {
      moves.push({ line: (this as HTMLElement).dataset.agent ?? this.textContent!, from: frames[0], timing });
      return { cancel: vi.fn(), pause: vi.fn(), play: vi.fn() } as unknown as Animation;
    } as typeof Element.prototype.animate;
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const at = [...document.querySelectorAll(".nx-ag-tb h3, .nx-ag-rw")].indexOf(this);
      return new DOMRect(0, Math.max(0, at) * 40, 400, at < 0 ? 400 : 40);
    });
    const page = (waiting: string[]) => {
      const names = ["Alpha", "Beta", "Delta", "Echo"];
      const presence = (name: string) => waiting.includes(name) ? "waiting" : "busy";
      const { ui } = makeUi(names.map((name) => makeMember({ agentId: name, name, sessionId: `s-${name}`, presence: presence(name) } as never)),
        names.map((name) => makeRuntime({ agentId: name, runtimeId: `s-${name}`, presence: presence(name) } as never)));
      cleanupUis.add(ui);
      return <AgentsView ui={ui} />;
    };
    try {
      const { rerender } = render(page(["Echo"]));
      fireEvent.click(screen.getByRole("button", { name: "List" }));
      moves.length = 0;
      rerender(page(["Echo", "Delta"]));
      const rows = moves.filter(({ from }) => typeof from.translate === "string");
      expect(rows[0].from.translate).toBe("0px 160px");
      expect(rows.map(({ timing }) => timing.duration)).toEqual(rows.map(() => 240));
      expect(new Set(rows.map(({ timing }) => timing.delay))).toEqual(new Set([0, 28, 56, 84, 112]));
    } finally {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(Element.prototype, "animate");
    }
  });

  it("clears the agent search query on Escape while ignoring IME composition keys", () => {
    const { ui } = makeUi(
      [
        makeMember({ agentId: "agent-harbor", name: "Harbor", sessionId: "sess-harbor" }),
        makeMember({ agentId: "agent-summit", name: "Summit", sessionId: "sess-summit" }),
      ],
      [
        makeRuntime({ agentId: "agent-harbor", runtimeId: "sess-harbor" }),
        makeRuntime({ agentId: "agent-summit", runtimeId: "sess-summit" }),
      ],
    );
    cleanupUis.add(ui);
    render(<AgentsView ui={ui} />);

    const search = screen.getByRole("textbox", { name: "Find an agent" }) as HTMLInputElement;
    search.focus();
    fireEvent.change(search, { target: { value: "Summit" } });
    expect(search.value).toBe("Summit");
    expect(screen.queryByText("Harbor")).toBeNull();

    // IME composition Escape and Enter must preserve query, focus, and active agent.
    fireEvent.keyDown(search, { key: "Escape", isComposing: true });
    fireEvent.keyDown(search, { key: "Escape", keyCode: 229 });
    fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    fireEvent.keyDown(search, { key: "Enter", keyCode: 229 });
    expect(search.value).toBe("Summit");
    expect(document.activeElement).toBe(search);
    expect(screen.queryByTestId("nexus-agents-agent-sheet")).toBeNull();

    fireEvent.keyDown(search, { key: "Escape" });
    expect(search.value).toBe("");
    expect(screen.getByText("Harbor")).toBeTruthy();
  });
});
