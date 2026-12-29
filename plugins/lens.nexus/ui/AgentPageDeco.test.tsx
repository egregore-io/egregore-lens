// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerRoleAgentDriver,
  resetRoleAgentDriverForTest,
  type RoleAgentDriver,
} from "@/stores/roles";
import { AgentAccessStore, setAgentAccessStoreForTest } from "./agentAccessStore";
import { AgentAccountStore, setAgentAccountStoreForTest } from "./agentAccountStore";
import { AgentActivityStore, setAgentActivityStoreForTest } from "./agentActivityStore";
import { AgentGrantsStore, setAgentGrantsStoreForTest } from "./agentGrantsStore";
import { AgentPageDeco } from "./AgentPageDeco";
import { AgentProjectsStore, setAgentProjectsStoreForTest } from "./agentProjectsStore";
import { AgentRamStore, setAgentRamStoreForTest } from "./agentRamStore";
import {
  AgentSessionsHistoryStore,
  setAgentSessionsHistoryStoreForTest,
} from "./agentSessionsHistoryStore";
import type { NexusMember, NexusRuntime } from "./model";
import type { NexusUi } from "./runtime";
import { NexusSessionStreamStore } from "./sessionStreamStore";
import type { NexusSnapshot } from "./store";

const EMPTY_HOOKS: readonly never[] = [];

function makeMember(over: Partial<NexusMember> = {}): NexusMember {
  return {
    agentId: "agent-harbor",
    name: "Harbor",
    agent: "claude",
    sessionId: "sess-harbor",
    role: "Builds the screens",
    project: "Lens",
    presence: "busy",
    currentWork: "Draws the pages for agents and jobs",
    ...over,
  };
}

function makeRuntime(over: Partial<NexusRuntime> = {}): NexusRuntime {
  return {
    agentId: "agent-harbor",
    runtimeId: "sess-harbor",
    harness: "claude",
    active: true,
    presence: "busy",
    transport: "pty",
    cwd: "/work/lens",
    model: "claude-opus-4-6",
    accountLoginName: "Personal",
    startedAt: Date.now() - 3_600_000,
    ...over,
  } as NexusRuntime;
}

function makeUi(options?: {
  member?: NexusMember;
  runtime?: NexusRuntime;
  offline?: boolean;
}) {
  const member = options?.member ?? makeMember();
  const runtime = options?.runtime ?? makeRuntime();
  const listeners = new Set<() => void>();
  const stream = new NexusSessionStreamStore();
  let snapshot: NexusSnapshot = {
    status: {
      connected: !options?.offline,
      gatewayUrl: "http://local-test",
    } as NexusSnapshot["status"],
    gatewayOffline: Boolean(options?.offline),
    sourceEpoch: 1,
    threads: [],
    members: [member],
    runtimes: [runtime],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };

  const openSurface = vi.fn();
  const openConversation = vi.fn();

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
      `${opts.gatewayUrl ?? "none"}:${opts.sessionId ?? ""}`,
    hookRequests: {
      watchLane: vi.fn(() => () => {}),
      subscribe: () => () => {},
      forLane: () => EMPTY_HOOKS,
    },
    openConversation,
    ctx: {
      nav: { openSurface },
      backend: {
        invoke: vi.fn(async (cmd: string) => {
          if (cmd === "identity_get_proxy" || cmd === "nexus.identity_get_proxy") {
            return { proxyUrl: null, effectiveProxyUrl: null };
          }
          if (cmd === "accounts_list" || cmd === "nexus.accounts_list") {
            return { providerAvailable: true, accounts: [] };
          }
          return {};
        }),
      },
    },
  } as unknown as NexusUi;

  setAgentAccessStoreForTest(
    ui,
    new AgentAccessStore({
      readAccess: async () => ({
        access: {
          mode: { label: "Approval mode", value: "Ask me first", flag: null },
          autoApprove: null,
          folders: [
            { path: "~/Projects/lens", kind: "workspace", mode: "rw", locked: false },
            { path: "~/Documents", kind: "extra", mode: "r", locked: false },
          ],
          network: [{ name: "Open", on: true }],
          hooks: { nexus: ["bridge"], own: [] },
          plugins: [],
          rules: null,
          notice: null,
        },
        readFailed: false,
      }),
      subscribeInvalidation: () => () => {},
    }),
  );
  setAgentSessionsHistoryStoreForTest(
    ui,
    new AgentSessionsHistoryStore({
      readEndedSessions: async () => ({
        sessions: [
          {
            agentId: "agent-harbor",
            runtimeId: "sess-old-1",
            harness: "claude",
            model: "claude-opus-4-6",
            active: false,
            startedAt: Date.now() - 86_400_000,
            stoppedAt: Date.now() - 82_800_000,
          } as NexusRuntime & { runtimeId: string },
        ],
        gatewayUrl: "http://local-test",
        readFailed: false,
      }),
      subscribeInvalidation: () => () => {},
    }),
  );
  setAgentProjectsStoreForTest(
    ui,
    new AgentProjectsStore({
      readProjects: async () => ({
        allProjects: [{ id: "p-lens", name: "Lens" }],
        projectReads: {},
        readFailed: false,
      }),
      subscribeInvalidation: () => () => {},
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
            "agent:agent-harbor": { instructions: "Short, plain words." },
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
        points: Array.from({ length: 42 }, (_, i) => ({
          start: new Date(Date.now() - (41 - i) * 3_600_000).toISOString(),
          count: i % 5 === 0 ? 4 : 1,
        })),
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
          machine: { currentBytes: 3.6 * 1024 ** 3, peakBytes: 4.4 * 1024 ** 3, limitBytes: null, history: [] },
          agents: [
            {
              agentId: "agent-harbor",
              name: "Harbor",
              state: "running",
              currentBytes: 3.6 * 1024 ** 3,
              peakBytes: 4.4 * 1024 ** 3,
              limitBytes: 9 * 1024 ** 3,
            },
          ],
          restarts: [],
        },
        settings: {
          defaults: { memoryHigh: "6G", memoryMax: "8G", harnesses: {} },
          global: { memoryHigh: "6G", memoryMax: "8G" },
          harnesses: {},
          agents: { "agent-harbor": { memoryHigh: "7G", memoryMax: "9G" } },
        } as never,
      }),
      subscribeInvalidation: () => () => {},
    }),
  );

  const emitSnapshot = (next: NexusSnapshot) => {
    snapshot = next;
    for (const fn of listeners) fn();
  };

  return { ui, member, openSurface, openConversation, emitSnapshot };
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
  resetRoleAgentDriverForTest();
  vi.restoreAllMocks();
});

describe("AgentPageDeco", () => {
  it("renders portrait, 42h activity, 4 fixed groups, opens detail panel in place, and closes on Escape", async () => {
    const { ui, member, openConversation } = makeUi();
    cleanupUis.add(ui);

    render(<AgentPageDeco ui={ui} member={member} />);

    expect(screen.getByRole("heading", { level: 1, name: "Harbor" })).toBeTruthy();
    expect(screen.getAllByText("Draws the pages for agents and jobs").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("How it works")).toBeTruthy();
    expect(screen.getByText("What it can do")).toBeTruthy();
    expect(screen.getByText("Itself")).toBeTruthy();
    expect(screen.getByText("To look back")).toBeTruthy();

    // Open chat calls real command
    fireEvent.click(screen.getByRole("button", { name: "Open chat" }));
    expect(openConversation).toHaveBeenCalledTimes(1);

    // Open Runs on detail display
    const runBtn = screen.getByRole("button", { name: /Runs on/i });
    fireEvent.click(runBtn);
    await waitFor(() => {
      expect(screen.getByTestId("agent-detail-run")).toBeTruthy();
    });
    expect(screen.getByText("Personal")).toBeTruthy();
    expect(screen.getByText("Opus 4.6, in use now")).toBeTruthy();

    // Switch to Initial prompt and open full-pane editor
    fireEvent.click(screen.getByRole("button", { name: /Initial prompt/i }));
    await waitFor(() => {
      expect(screen.getByTestId("agent-detail-rules")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /Open in the editor/i }));
    expect(screen.getByRole("region", { name: "Initial prompt editor" })).toBeTruthy();

    // First Escape closes editor, second closes detail display
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Initial prompt editor" })).toBeNull();
    expect(screen.getByTestId("agent-detail-rules")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("agent-detail-rules")).toBeNull();
  });

  it("recomputes laneKey when gatewayUrl connects after initial render", async () => {
    const { ui, member, emitSnapshot } = makeUi({ offline: true });
    cleanupUis.add(ui);

    // Start disconnected with no gatewayUrl
    emitSnapshot({
      ...ui.store.getSnapshot(),
      status: { connected: false, gatewayUrl: null } as unknown as NexusSnapshot["status"],
      gatewayOffline: true,
    });

    render(<AgentPageDeco ui={ui} member={member} />);
    expect(screen.getByText("This computer is not reachable right now.")).toBeTruthy();

    // Now Nexus connects with a live gatewayUrl
    emitSnapshot({
      ...ui.store.getSnapshot(),
      status: { connected: true, gatewayUrl: "http://live-gw" } as NexusSnapshot["status"],
      gatewayOffline: false,
    });

    await waitFor(() => {
      expect(screen.getAllByText("Draws the pages for agents and jobs").length).toBeGreaterThanOrEqual(1);
    });
  });

  it("answers Don't allow with cancelled when only reject_always exists, and sends questions to chat", async () => {
    const { ui, member, openConversation } = makeUi();
    cleanupUis.add(ui);
    const reply = vi.fn(async () => {});
    const permRequest = {
      requestId: "req-perm",
      state: "pending" as const,
      method: "session/request_permission" as const,
      toolCall: { title: "Run cargo test" },
      createdAtMs: Date.now(),
      options: [
        { optionId: "opt-allow", kind: "allow_once" as const, name: "Allow once" },
        { optionId: "opt-never", kind: "reject_always" as const, name: "Never allow" },
      ],
    };
    const permRows = [permRequest];
    (ui as unknown as { hookRequests: unknown }).hookRequests = {
      ...(ui.hookRequests as object),
      forLane: () => permRows,
      reply,
    };

    const { unmount } = render(<AgentPageDeco ui={ui} member={member} />);
    fireEvent.click(screen.getByRole("button", { name: "Don’t allow" }));
    await waitFor(() => {
      expect(reply).toHaveBeenCalledWith(permRequest, {
        outcome: { outcome: "cancelled" },
      });
    });
    unmount();

    const questionRequest = {
      requestId: "req-q",
      state: "pending" as const,
      method: "elicitation/create" as const,
      message: "Which branch should I use?",
      createdAtMs: Date.now(),
    };
    const questionRows = [questionRequest];
    (ui as unknown as { hookRequests: unknown }).hookRequests = {
      ...(ui.hookRequests as object),
      forLane: () => questionRows,
      reply,
    };

    render(<AgentPageDeco ui={ui} member={member} />);
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Answer in the chat" }));
    expect(openConversation).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it("shows model/effort Change controls, folded provider way, and opens Account switch in place", async () => {
    const { ui, member, openSurface } = makeUi();
    cleanupUis.add(ui);

    render(<AgentPageDeco ui={ui} member={member} />);
    fireEvent.click(screen.getByRole("button", { name: /Runs on/i }));
    await waitFor(() => {
      expect(screen.getByTestId("agent-detail-run")).toBeTruthy();
    });

    // Model and How hard it thinks both have Change controls
    expect(screen.getByRole("button", { name: "Change model" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Change how hard it thinks" })).toBeTruthy();

    // Way to the provider is folded via BriefProviderWay
    await waitFor(() => {
      expect(screen.getByText("Way to the provider")).toBeTruthy();
    });

    // Account Change opens AgentAccountSwitch in place instead of navigating away
    const accountLine = screen.getByText("Account").closest(".nx-ap-line");
    const changeAccountBtn = accountLine?.querySelector("button");
    expect(changeAccountBtn).toBeTruthy();
    fireEvent.click(changeAccountBtn!);
    expect(openSurface).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.getByRole("dialog")).toBeTruthy();
    });
  });

  it("detects external Initial prompt changes on save and shows both versions before overwriting", async () => {
    const { ui, member } = makeUi();
    cleanupUis.add(ui);
    const writeSkillScope = vi.fn(async () => {});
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
              "agent:agent-harbor": { instructions: "Original rules." },
            },
            projectMembers: {},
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
        writeSkillScope,
        subscribeInvalidation: () => () => {},
      }),
    );

    const readAgentConfig = vi.fn(async () => ({
      version: 1,
      multiGroupMode: false,
      groups: {},
      agentGroups: {},
      scopes: {
        "agent:agent-harbor": { instructions: "Changed in another window." },
      },
      projectMembers: {},
      effective: {
        harness: "claude",
        cascade: [],
        effectiveSkillNames: [],
        launchConfig: null,
        provenance: {},
      },
    }));
    registerRoleAgentDriver({
      setJobRole: vi.fn(async () => {}),
      sendNote: vi.fn(async () => ({ kind: "sent" as const })),
      readAgentConfig,
    } as unknown as RoleAgentDriver);

    render(<AgentPageDeco ui={ui} member={member} />);
    fireEvent.click(screen.getByRole("button", { name: /Initial prompt/i }));
    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: "Initial prompt" })).toBeTruthy();
    });

    fireEvent.change(screen.getByRole("textbox", { name: "Initial prompt" }), {
      target: { value: "My updated draft." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(screen.getByText(/Changed elsewhere since you opened it/i)).toBeTruthy();
    });
    expect(screen.getByText("Changed in another window.")).toBeTruthy();
    expect(screen.getAllByText("My updated draft.").length).toBeGreaterThanOrEqual(2);
    expect(writeSkillScope).not.toHaveBeenCalled();

    // Choosing Keep mine and save writes the draft
    fireEvent.click(screen.getByRole("button", { name: "Keep mine and save" }));
    await waitFor(() => {
      expect(writeSkillScope).toHaveBeenCalledTimes(1);
    });
  });

  it("locks permission buttons while answering and shows plain error on failure", async () => {
    const { ui, member } = makeUi();
    cleanupUis.add(ui);
    let rejectReply!: (err: Error) => void;
    const reply = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectReply = reject;
        }),
    );
    const permRequest = {
      requestId: "req-lock",
      state: "pending" as const,
      method: "session/request_permission" as const,
      toolCall: { title: "Run build" },
      createdAtMs: Date.now(),
      options: [
        { optionId: "opt-allow", kind: "allow_once" as const, name: "Allow once" },
        { optionId: "opt-deny", kind: "reject_once" as const, name: "Don't allow" },
      ],
    };
    const rows = [permRequest];
    (ui as unknown as { hookRequests: unknown }).hookRequests = {
      ...(ui.hookRequests as object),
      forLane: () => rows,
      reply,
    };

    render(<AgentPageDeco ui={ui} member={member} />);
    const allowBtn = screen.getByRole("button", { name: "Allow once" });
    fireEvent.click(allowBtn);

    expect(screen.getByRole("button", { name: "Allowing…" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Allowing…" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Don’t allow" }) as HTMLButtonElement).disabled).toBe(true);

    rejectReply(new Error("Gateway timed out."));
    await waitFor(() => {
      expect(screen.getByText("Gateway timed out.")).toBeTruthy();
    });
  });

  it("offers no one-time yes that the request does not have, and leaves the choice to the chat", async () => {
    const { ui, member, openConversation } = makeUi();
    cleanupUis.add(ui);
    const reply = vi.fn(async () => {});
    const rows = [{
      requestId: "req-always", state: "pending" as const, method: "session/request_permission" as const,
      toolCall: { title: "Run build" }, createdAtMs: Date.now(),
      options: [{ optionId: "opt-always", kind: "allow_always" as const, name: "Always allow" }],
    }];
    (ui as unknown as { hookRequests: unknown }).hookRequests = { ...(ui.hookRequests as object), forLane: () => rows, reply };
    render(<AgentPageDeco ui={ui} member={member} />);
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    expect(screen.getByRole("button", { name: "Don’t allow" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Answer in the chat" }));
    expect(openConversation).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
  });

  it("changes the name on the page, and keeps what was typed when that fails", async () => {
    const { ui, member } = makeUi();
    cleanupUis.add(ui);
    const renameAgent = vi.fn(async () => "Pier").mockRejectedValueOnce(new Error("That name is taken."));
    Object.assign(ui, { renameAgent });
    render(<AgentPageDeco ui={ui} member={member} />);
    fireEvent.click(screen.getByRole("button", { name: "Rename Harbor" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Display name" }), { target: { value: " Pier " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Display name" }) as HTMLInputElement).value).toBe(" Pier ");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Display name" })).toBeNull());
    expect(renameAgent).toHaveBeenLastCalledWith("agent-harbor", "Harbor", "Pier");
  });

  it("has the picture to change and the other actions of the agent", async () => {
    const { ui, member } = makeUi();
    cleanupUis.add(ui);
    render(<AgentPageDeco ui={ui} member={member} />);
    expect(screen.getByRole("button", { name: "Change avatar" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Actions for Harbor" }));
    expect(await screen.findByRole("menuitem", { name: "Float" })).toBeTruthy();
  });

  it("observes the session itself, so its files show without the chat open", async () => {
    const { ui, member } = makeUi();
    cleanupUis.add(ui);
    const release = vi.fn();
    const retainSessionObserver = vi.fn(() => release);
    const bootstrapSession = vi.fn(async () => {});
    Object.assign(ui, { retainSessionObserver, bootstrapSession });
    const { unmount } = render(<AgentPageDeco ui={ui} member={member} />);
    const authority = { agentId: "agent-harbor", sessionId: "sess-harbor", gatewayUrl: "http://local-test" };
    await waitFor(() => expect(retainSessionObserver).toHaveBeenCalledWith("Harbor", "sess-harbor", authority));
    expect(retainSessionObserver).toHaveBeenCalledTimes(1);
    expect(bootstrapSession).toHaveBeenCalledWith("Harbor", "sess-harbor", true, authority);
    unmount();
    expect(release).toHaveBeenCalledTimes(1);
  });
});
