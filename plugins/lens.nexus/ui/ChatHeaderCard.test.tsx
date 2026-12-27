// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerTicketOpener } from "@/plugin/ticketOpenDoor";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { useBundledBoardIntegration } from "@/ui/features/projects/bundledBoard";
import { setBriefButtonSeat } from "@/ui/workbench/frame/briefSeat";
import { requestPaneActivation } from "@/ui/workbench/routing";
import {
  AgentAccountStore,
  setAgentAccountStoreForTest,
} from "./agentAccountStore";
import { AgentTools } from "./AgentTools";
import { resetChatHeaderCardPreferencesCacheForTest } from "./chatHeaderCardPreferencesStore";
import { registerInboxOpener } from "./inboxHeaderSlot";
import { openProfile } from "./components/NexusDirectory";
import type { NexusMember, NexusRuntime } from "./model";
import type { AccountView } from "./nexusManagerApi";
import type { NexusSnapshot } from "./store";
import type { NexusUi } from "./runtime";
import { NexusSessionStreamStore } from "./sessionStreamStore";

vi.mock("./AgentAccountSwitch", () => ({
  AgentAccountSwitch: ({ member, onChanged, onClose }: { member: { agentId?: string }; onChanged?: () => void; onClose: () => void }) => (
    <button type="button" onClick={() => { onChanged?.(); onClose(); }}>Accounts of {member.agentId}</button>
  ),
}));
vi.mock("@/ui/features/projects/bundledBoard", () => ({
  useBundledBoardIntegration: vi.fn(),
}));
vi.mock("@/stores/workbench/explorer", () => ({
  requestExplorerFileOpen: vi.fn(),
}));
vi.mock("@/ui/workbench/routing", () => ({
  requestPaneActivation: vi.fn(),
}));
vi.mock("./components/NexusDirectory", () => ({
  openProfile: vi.fn(),
}));

function makeMember(over: Partial<NexusMember> = {}): NexusMember {
  return {
    agentId: "agent-harbor",
    name: "Harbor",
    agent: "codex",
    sessionId: "sess-harbor",
    role: "Builder",
    presence: "busy",
    currentWork: "Finishing the header card",
    subagents: [
      {
        id: "sub-1",
        who: "Atlas",
        task: "Check token cascade",
        model: "gemini-flash",
        startedAt: Date.now() - 180_000,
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

function makeUi(options: {
  member?: NexusMember | null;
  runtime?: NexusRuntime | null;
  connected?: boolean;
  stream?: NexusSessionStreamStore;
} = {}) {
  const member = options.member === undefined ? makeMember() : options.member;
  const runtime = options.runtime === undefined ? makeRuntime() : options.runtime;
  const connected = options.connected ?? true;
  const stream = options.stream ?? new NexusSessionStreamStore();
  const snapshot: NexusSnapshot = {
    status: {
      connected,
      gatewayUrl: "http://local-test",
    } as NexusSnapshot["status"],
    gatewayOffline: !connected,
    threads: [],
    members: member ? [member] : [],
    runtimes: runtime ? [runtime] : [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };

  const storeListeners = new Set<() => void>();
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        storeListeners.add(listener);
        return () => storeListeners.delete(listener);
      },
    },
    sessionStream: stream,
    openAgentBrief: vi.fn(),
    ctx: {
      nav: {
        openSurface: vi.fn(),
      },
    },
  } as unknown as NexusUi;

  return { ui, stream };
}

function makeTicketSource(
  rows: Array<{
    id: string;
    ref: string;
    title: string;
    status: string;
    stage?: string;
    updatedAt: number;
    assignee?: { id: string };
  }>,
) {
  const listeners = new Set<() => void>();
  return {
    actionItems: {
      getSnapshot: () => rows,
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      readStatus: () => ({ state: "current" }),
      refresh: vi.fn(async () => rows),
    },
    emit() {
      for (const fn of [...listeners]) fn();
    },
  };
}

beforeEach(() => {
  document.documentElement.dataset.lensTheme = "obsidian-deco";
  window.localStorage.clear();
  resetChatHeaderCardPreferencesCacheForTest();
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.lensTheme;
  window.localStorage.clear();
  resetChatHeaderCardPreferencesCacheForTest();
  setBriefButtonSeat(null);
  vi.mocked(useBundledBoardIntegration).mockReset();
  vi.mocked(requestExplorerFileOpen).mockReset();
  vi.mocked(requestPaneActivation).mockReset();
  vi.mocked(openProfile).mockReset();
  vi.restoreAllMocks();
});

describe("ChatHeaderCard in Obsidian Deco", () => {
  it("keeps the classic layout on non-Deco themes and renders the list card on Obsidian Deco", () => {
    const { ui } = makeUi();
    const laneKey = JSON.stringify(["gw", "agent-harbor", "sess-harbor", "local"]);
    const target = {
      laneKey,
      agentId: "agent-harbor",
      sessionId: "sess-harbor",
      name: "Harbor",
    };

    delete document.documentElement.dataset.lensTheme;
    const view = render(
      <AgentTools
        source={{ laneKey, ui, offline: false, openBrief: vi.fn(), target }}
        owner="sess-harbor"
        member={makeMember()}
        runtime={makeRuntime()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Session tools" }));
    expect(screen.getByRole("button", { name: "Edit tools" })).toBeTruthy();

    act(() => {
      document.documentElement.dataset.lensTheme = "obsidian-deco";
    });
    view.rerender(
      <AgentTools
        source={{ laneKey, ui, offline: false, openBrief: vi.fn(), target }}
        owner="sess-harbor"
        member={makeMember()}
        runtime={makeRuntime()}
      />,
    );
    expect(screen.getByRole("button", { name: "Choose what it shows" })).toBeTruthy();
    expect(screen.getByText("Open the brief")).toBeTruthy();
    expect(screen.getByText("Agent page")).toBeTruthy();
  });

  it("renders fullness wave, changed files, top 3 inline tickets, helpers, inbox, shell and footer actions", () => {
    const stream = new NexusSessionStreamStore();
    const laneKey = JSON.stringify(["gw", "agent-harbor", "sess-harbor", "local"]);
    stream.apply({
      session: laneKey,
      op: "upsert",
      row: {
        id: "inbox-1",
        role: "operator",
        when: 500,
        text: '<nexus from="Beacon" kind="agent" scope="dm" id="m_1">Ready for review</nexus>',
      },
    });
    stream.apply({
      session: laneKey,
      op: "upsert",
      row: {
        id: "tool-write-1",
        role: "agent",
        when: 1_000,
        text: "",
        tool: {
          id: "t-write-1",
          name: "write",
          status: "done",
          args: JSON.stringify({ file_path: "src/ui/Card.tsx" }),
          result: "",
        },
      },
    });
    stream.apply({
      session: laneKey,
      op: "upsert",
      row: {
        id: "tool-edit-2",
        role: "agent",
        when: 2_000,
        text: "",
        tool: {
          id: "t-edit-2",
          name: "edit",
          status: "done",
          args: JSON.stringify({ file_path: "src/ui/card.css" }),
          result: "",
        },
      },
    });

    const { ui } = makeUi({ stream });
    const ticketSource = makeTicketSource([
      {
        id: "tk-1",
        ref: "A-101",
        title: "Build floating card",
        status: "in_progress",
        stage: "Doing",
        updatedAt: 40,
        assignee: { id: "agent-harbor" },
      },
      {
        id: "tk-2",
        ref: "A-102",
        title: "Check token cascade",
        status: "todo",
        stage: "Ready",
        updatedAt: 30,
        assignee: { id: "agent-harbor" },
      },
      {
        id: "tk-3",
        ref: "A-103",
        title: "Verify narrow layout",
        status: "todo",
        stage: "Ready",
        updatedAt: 20,
        assignee: { id: "agent-harbor" },
      },
      {
        id: "tk-4",
        ref: "A-104",
        title: "Fourth queued ticket",
        status: "todo",
        stage: "Backlog",
        updatedAt: 10,
        assignee: { id: "agent-harbor" },
      },
    ]);
    vi.mocked(useBundledBoardIntegration).mockReturnValue(ticketSource as never);

    const openBrief = vi.fn();
    const onOpenShell = vi.fn();
    const openInbox = vi.fn();
    const removeInbox = registerInboxOpener("sess-harbor", openInbox);
    const openTicket = vi.fn(() => "rail" as const);
    const removeTicket = registerTicketOpener(openTicket);

    try {
      render(
        <AgentTools
          details={<div>Session controls inside details</div>}
          source={{
            laneKey,
            ui,
            offline: false,
            openBrief,
            target: {
              laneKey,
              agentId: "agent-harbor",
              sessionId: "sess-harbor",
              name: "Harbor",
            },
          }}
          owner="sess-harbor"
          member={makeMember()}
          runtime={makeRuntime()}
          onOpenShell={onOpenShell}
        />,
      );

      // Helper badge shows live helper count on trigger button before opening
      const trigger = screen.getByRole("button", { name: "Session tools" });
      expect(within(trigger).getByText("1")).toBeTruthy();

      fireEvent.click(trigger);

      // Context fullness meter
      expect(screen.getByText("64%")).toBeTruthy();
      expect(screen.getByText("128k of 200k tokens")).toBeTruthy();

      // Inline top 3 tickets only (4th hidden until Tickets subview)
      expect(screen.getByText("A-101")).toBeTruthy();
      expect(screen.getByText("A-102")).toBeTruthy();
      expect(screen.getByText("A-103")).toBeTruthy();
      expect(screen.queryByText("A-104")).toBeNull();

      // Pin keeps the plain pin glyph in its chosen (aria-pressed=true) state
      const pinButton = screen.getByRole("button", { name: "Pin" });
      expect(pinButton.querySelector("svg.lucide-pin")).toBeTruthy();
      fireEvent.click(pinButton);
      const unpinButton = screen.getByRole("button", { name: "Unpin" });
      expect(unpinButton.getAttribute("aria-pressed")).toBe("true");
      expect(unpinButton.querySelector("svg.lucide-pin")).toBeTruthy();
      expect(unpinButton.querySelector("svg.lucide-pin-off")).toBeNull();

      // Inline ticket opens ticket door
      fireEvent.click(screen.getByText("Build floating card"));
      expect(openTicket).toHaveBeenCalledWith(
        "tk-1",
        "rail",
        expect.any(HTMLButtonElement),
        undefined,
      );

      // Files subview filters and opens explorer file
      fireEvent.click(screen.getByRole("button", { name: /Files/i }));
      expect(screen.getByText("Card.tsx")).toBeTruthy();
      expect(screen.getByText("card.css")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Made" }));
      expect(screen.getByText("Card.tsx")).toBeTruthy();
      expect(screen.queryByText("card.css")).toBeNull();
      fireEvent.click(screen.getByText("Card.tsx"));
      expect(requestPaneActivation).toHaveBeenCalled();
      expect(requestExplorerFileOpen).toHaveBeenCalledWith("src/ui/Card.tsx");
      fireEvent.click(screen.getByRole("button", { name: "Files" }));

      // Tickets subview shows all 4 tickets grouped by stage and filters
      fireEvent.click(screen.getByRole("button", { name: /Tickets/i }));
      expect(screen.getByText("A-104")).toBeTruthy();
      fireEvent.change(screen.getByLabelText("Find a ticket"), {
        target: { value: "Fourth" },
      });
      expect(screen.getByText("A-104")).toBeTruthy();
      expect(screen.queryByText("A-101")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Tickets" }));

      // Helpers subview lists active helper
      fireEvent.click(screen.getByRole("button", { name: /Helpers/i }));
      expect(screen.getByText("Atlas")).toBeTruthy();
      expect(screen.getByText("Check token cascade")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Helpers" }));

      // Details subview preserves agent details slot
      fireEvent.click(screen.getByRole("button", { name: "Harbor" }));
      expect(screen.getByText("Session controls inside details")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Harbor" }));

      // Footer actions: Open the brief + Agent page
      fireEvent.click(screen.getByRole("button", { name: "Open the brief" }));
      expect(openBrief).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole("button", { name: "Agent page" }));
      expect(openProfile).toHaveBeenCalledTimes(1);

      // Inbox opens bound inbox and collapses card
      fireEvent.click(screen.getByRole("button", { name: /Inbox/i }));
      expect(openInbox).toHaveBeenCalledTimes(1);
    } finally {
      removeInbox();
      removeTicket();
    }
  });

  it("omits Tickets when Project Management is disabled and omits Shell where local shells are unavailable", () => {
    vi.mocked(useBundledBoardIntegration).mockReturnValue(null as never);
    vi.stubGlobal("lensElectron", { localShells: false });
    const { ui } = makeUi();
    const laneKey = JSON.stringify(["gw", "agent-harbor", "sess-harbor", "local"]);

    try {
      render(
        <AgentTools
          source={{
            laneKey,
            ui,
            offline: false,
            openBrief: vi.fn(),
            target: {
              laneKey,
              agentId: "agent-harbor",
              sessionId: "sess-harbor",
              name: "Harbor",
            },
          }}
          owner="sess-harbor"
          member={makeMember()}
          runtime={makeRuntime()}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Session tools" }));
      expect(screen.queryByText(/Tickets/i)).toBeNull();
      expect(screen.queryByText(/Open Shell/i)).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Choose what it shows" }));
      expect(screen.queryByText("Tickets")).toBeNull();
      expect(screen.queryByText("Shell")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows the sign-in notice and honest unreported fullness when telemetry is absent", () => {
    vi.mocked(useBundledBoardIntegration).mockReturnValue(null as never);
    const member = makeMember({ presence: "needs_setup", subagents: [] });
    const { ui } = makeUi({ member, runtime: null });
    const laneKey = JSON.stringify(["gw", "agent-harbor", "sess-harbor", "local"]);

    render(
      <AgentTools
        source={{
          laneKey,
          ui,
          offline: false,
          openBrief: vi.fn(),
          target: {
            laneKey,
            agentId: "agent-harbor",
            sessionId: "sess-harbor",
            name: "Harbor",
          },
        }}
        owner="sess-harbor"
        member={member}
        runtime={null}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Session tools" }));
    expect(screen.getByText("Its sign-in has run out.")).toBeTruthy();
    expect(screen.getByText("Not reported")).toBeTruthy();
  });

  it("supports reordering, toggling visibility, and restoring defaults per chat", () => {
    vi.mocked(useBundledBoardIntegration).mockReturnValue(null as never);
    const { ui } = makeUi();
    const laneKey = JSON.stringify(["gw", "agent-harbor", "sess-harbor", "local"]);

    render(
      <AgentTools
        source={{
          laneKey,
          ui,
          offline: false,
          openBrief: vi.fn(),
          target: {
            laneKey,
            agentId: "agent-harbor",
            sessionId: "sess-harbor",
            name: "Harbor",
          },
        }}
        owner="sess-harbor"
        member={makeMember()}
        runtime={makeRuntime()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Session tools" }));
    fireEvent.click(screen.getByRole("button", { name: "Choose what it shows" }));

    // Toggle Files off
    const filesSwitch = screen.getByRole("switch", { name: "Files" });
    fireEvent.click(filesSwitch);

    // Move Inbox up
    fireEvent.click(screen.getByRole("button", { name: "Move Inbox up" }));

    // Return to card list
    fireEvent.click(screen.getByRole("button", { name: "What the card shows" }));
    expect(screen.queryByRole("button", { name: /^Files/ })).toBeNull();
    expect(
      screen
        .getByText("Inbox")
        .compareDocumentPosition(screen.getByText("Helpers")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Restore defaults brings Files back
    fireEvent.click(screen.getByRole("button", { name: "Choose what it shows" }));
    fireEvent.click(screen.getByRole("button", { name: "Restore defaults" }));
    fireEvent.click(screen.getByRole("button", { name: "What the card shows" }));
    expect(screen.getByText("Files")).toBeTruthy();
  });

  it("renders the Account row for all four running-session states, opens accounts manager on click, and migrates saved orders", async () => {
    vi.mocked(useBundledBoardIntegration).mockReturnValue(null as never);
    const laneKey = JSON.stringify(["gw", "agent-harbor", "sess-harbor", "local"]);
    // Pre-populate a legacy saved order without accountKnown — Account must appear right below context.
    window.localStorage.setItem(
      `lens.nexus.session-tools.${laneKey}`,
      JSON.stringify({
        expanded: true,
        pinned: false,
        order: ["context", "outputs", "inbox"],
        ticketsKnown: true,
      }),
    );

    const workAccount: AccountView = {
      id: "acc_01WORK000001",
      harness: "codex",
      label: "Work",
      profileMode: "isolated",
      expectedHandle: "work@example.org",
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
    const personalAccount: AccountView = {
      ...workAccount,
      id: "acc_01PERS000002",
      label: "Personal",
      expectedHandle: "personal@example.org",
      attachedIdentities: [],
      usage: {
        windows: [{ label: "Week", weekly: true, percentLeft: 38, resetsAt: null }],
        observedAt: null,
        stale: false,
      },
    };

    const target = {
      laneKey,
      agentId: "agent-harbor",
      sessionId: "sess-harbor",
      name: "Harbor",
    };

    // Case 1: Known running account + remaining allowance, right below How full
    const runtime1 = makeRuntime({ accountLoginHandle: "work@example.org" });
    const h1 = makeUi({ runtime: runtime1 });
    setAgentAccountStoreForTest(
      h1.ui,
      new AgentAccountStore({
        readAccounts: async () => ({
          providerAvailable: true,
          accounts: [workAccount, personalAccount],
        }),
        subscribeInvalidation: () => () => {},
      }),
    );
    try {
      const view = render(
        <AgentTools
          source={{ laneKey, ui: h1.ui, offline: false, openBrief: vi.fn(), target }}
          owner="sess-harbor"
          member={makeMember()}
          runtime={runtime1}
        />,
      );
      await waitFor(() => {
        expect(screen.getByText("Work · 74% left")).toBeTruthy();
      });
      const accountBtn = screen.getByRole("button", { name: /Account/i });
      const filesBtn = screen.getByRole("button", { name: /Files/i });
      expect(
        accountBtn.compareDocumentPosition(filesBtn) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      // Clicking Account opens the choice of accounts for exactly this agent, not the general page
      fireEvent.click(accountBtn);
      expect(screen.getByText("Accounts of agent-harbor")).toBeTruthy();
      expect(h1.ui.ctx.nav.openSurface).not.toHaveBeenCalled();
      view.unmount();
    } finally {
      setAgentAccountStoreForTest(h1.ui, null);
    }

    // Case 2: Running session differs from assigned next-start account -> shows running + next start below
    const runtime2 = makeRuntime({ accountLoginHandle: "personal@example.org" });
    const h2 = makeUi({ runtime: runtime2 });
    setAgentAccountStoreForTest(
      h2.ui,
      new AgentAccountStore({
        readAccounts: async () => ({
          providerAvailable: true,
          accounts: [workAccount, personalAccount],
        }),
        subscribeInvalidation: () => () => {},
      }),
    );
    try {
      const view = render(
        <AgentTools
          source={{ laneKey, ui: h2.ui, offline: false, openBrief: vi.fn(), target }}
          owner="sess-harbor"
          member={makeMember()}
          runtime={runtime2}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Session tools" }));
      await waitFor(() => {
        expect(screen.getByText("Personal · 38% left")).toBeTruthy();
        expect(screen.getByText("next start: Work")).toBeTruthy();
      });
      view.unmount();
    } finally {
      setAgentAccountStoreForTest(h2.ui, null);
    }

    // Case 3: Nexus explicitly confirms host's own sign-in via accountLoginName -> "This computer's login"
    const runtime3 = makeRuntime({ accountLoginName: "This computer's login" });
    const h3 = makeUi({ runtime: runtime3 });
    setAgentAccountStoreForTest(
      h3.ui,
      new AgentAccountStore({
        readAccounts: async () => ({ providerAvailable: true, accounts: [] }),
        subscribeInvalidation: () => () => {},
      }),
    );
    try {
      const view = render(
        <AgentTools
          source={{ laneKey, ui: h3.ui, offline: false, openBrief: vi.fn(), target }}
          owner="sess-harbor"
          member={makeMember()}
          runtime={runtime3}
        />,
      );
      await waitFor(() => {
        expect(screen.getByText("This computer's login")).toBeTruthy();
      });
      view.unmount();
    } finally {
      setAgentAccountStoreForTest(h3.ui, null);
    }

    // Case 4: Unknown login ("unknown-login") or explicit accountLoginName: null -> "Not known yet"
    const runtime4 = makeRuntime({
      accountLoginName: null,
      accountLoginHandle: "work@example.org",
    });
    const h4 = makeUi({ runtime: runtime4 });
    setAgentAccountStoreForTest(
      h4.ui,
      new AgentAccountStore({
        readAccounts: async () => ({
          providerAvailable: true,
          accounts: [workAccount],
        }),
        subscribeInvalidation: () => () => {},
      }),
    );
    try {
      const view = render(
        <AgentTools
          source={{ laneKey, ui: h4.ui, offline: false, openBrief: vi.fn(), target }}
          owner="sess-harbor"
          member={makeMember()}
          runtime={runtime4}
        />,
      );
      await waitFor(() => {
        expect(screen.getByText("Not known yet")).toBeTruthy();
        expect(screen.getByText("next start: Work")).toBeTruthy();
      });
      expect(screen.queryByText(/unknown-login/i)).toBeNull();
      view.unmount();
    } finally {
      setAgentAccountStoreForTest(h4.ui, null);
    }
  });
});
