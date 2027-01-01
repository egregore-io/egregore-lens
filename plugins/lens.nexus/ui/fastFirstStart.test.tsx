// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isErroredPresence,
  isStartingPresence,
  presenceBucket,
  presenceLabel,
  agentActivityLine,
  type NexusMember,
  type NexusStatus,
} from "./model";
import {
  isRuntimeLiveForLifecycle,
  isRuntimeStoppedOrOffline,
  resolveAgentLifecycleAvailability,
} from "./agentLifecycle";
import { NexusStore, type NexusSnapshot } from "./store";
import { NexusUi, type NexusSessionLaneAuthority } from "./runtime";
import type { PluginContext } from "./plugin-api";
import { NewAgentModal } from "./components/NewAgentModal";
import { ProjectAgentLauncher } from "./components/ProjectAgentLauncher";
import type { ProjectNexusUi } from "./ProjectNexusIntegration";

afterEach(() => {
  cleanup();
});

function makeStatus(overrides: Partial<NexusStatus> = {}): NexusStatus {
  return {
    configured: true,
    connected: true,
    gatewayUrl: "http://127.0.0.1:4100",
    writeAuthenticated: true,
    agentLifecycleAuthorized: true,
    sourceGeneration: "gen-1",
    ...overrides,
  };
}

function makePluginContext(overrides: Partial<PluginContext["backend"]> = {}): PluginContext {
  const invoke =
    overrides.invoke ??
    vi.fn(async (command: string) => {
      if (command === "status") return makeStatus();
      if (command === "threads") return { threads: [] };
      if (command === "members") return { members: [] };
      if (command === "runtimes") return { runtimes: [] };
      if (command === "prompt") {
        return {
          disposition: "acknowledged",
          receipt: {
            commandId: "cmd_1",
            sessionId: "s_new",
            state: "queued",
            revision: 1,
            seq: 1,
          },
        };
      }
      return {};
    });
  return {
    id: "lens.nexus",
    backend: { invoke } as PluginContext["backend"],
    events: {
      on: vi.fn(() => () => {}),
      emit: vi.fn(),
    },
    nav: {
      openSurface: vi.fn(),
    },
    storage: {
      get: vi.fn(),
      set: vi.fn(),
    },
    fail: vi.fn(),
  } as unknown as PluginContext;
}

describe("starting and errored presence model helpers", () => {
  it("labels starting as Starting and errored as Error", () => {
    expect(isStartingPresence("starting")).toBe(true);
    expect(isStartingPresence("online")).toBe(false);
    expect(isErroredPresence("errored")).toBe(true);
    expect(isErroredPresence("offline")).toBe(false);

    expect(presenceLabel("starting")).toBe("Starting");
    expect(presenceLabel("errored")).toBe("Error");
  });

  it("classifies starting in the active working bucket rather than offline", () => {
    expect(presenceBucket("starting")).toBe("working");
    expect(presenceBucket("starting")).not.toBe("offline");
  });

  it("renders helpful activity lines for starting and errored agents", () => {
    const base: NexusMember = {
      agentId: "a_1",
      name: "nova",
      sessionId: "s_1",
      agent: "claude",
      role: null,
      presence: "starting",
      currentWork: null,
    };
    expect(agentActivityLine(base)).toBe("Starting…");
    expect(agentActivityLine({ ...base, presence: "errored" })).toBe("Failed to start");
    expect(
      agentActivityLine({
        ...base,
        presence: "errored",
        currentWork: "spawn timed out",
      }),
    ).toBe("spawn timed out");
  });
});

describe("agentLifecycle for starting agents", () => {
  it("treats starting as active and offers Stop rather than Resume", () => {
    const member = {
      agentId: "a_1",
      sessionId: "s_1",
      kind: "agent",
      agent: "claude",
      presence: "starting",
    };
    expect(isRuntimeLiveForLifecycle(member, null)).toBe(true);
    expect(isRuntimeStoppedOrOffline(member, null)).toBe(false);

    const availability = resolveAgentLifecycleAvailability({
      status: makeStatus(),
      offline: false,
      member,
      runtime: null,
    });
    expect(availability.authorized).toBe(true);
    expect(availability.isStopped).toBe(false);
    expect(availability.canStop).toBe(true);
    expect(availability.canResume).toBe(false);
    expect(availability.canRestart).toBe(false);
  });
});

describe("NexusStore starting seeding and agent.status transitions", () => {
  it("seeds a starting member and transitions cleanly to online and errored in place", async () => {
    const ctx = makePluginContext();
    const store = new NexusStore(ctx);
    await store.refresh();

    store.seedStartingMember({
      name: "nova",
      agentId: "a_nova",
      sessionId: "s_nova",
      agent: "claude",
      gatewayUrl: "http://127.0.0.1:4100",
    });

    const seeded = store.getSnapshot().members.find((m) => m.sessionId === "s_nova");
    expect(seeded).toMatchObject({
      agentId: "a_nova",
      name: "nova",
      sessionId: "s_nova",
      presence: "starting",
    });

    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_nova",
      gatewayUrl: "http://127.0.0.1:4100",
      data: { presence: "online" },
    });
    expect(
      store.getSnapshot().members.find((m) => m.sessionId === "s_nova")?.presence,
    ).toBe("online");

    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_nova",
      gatewayUrl: "http://127.0.0.1:4100",
      data: { presence: "errored", error: "binary crashed on startup" },
    });
    const errored = store.getSnapshot().members.find((m) => m.sessionId === "s_nova");
    expect(errored?.presence).toBe("errored");
    expect(errored?.currentWork).toBe("binary crashed on startup");
    expect(presenceLabel(errored?.presence)).toBe("Error");

    store.dispose();
  });
});

describe("NexusUi intentional open target and sending while starting", () => {
  it("does not redirect away from an exact starting member and allows immediate sending", async () => {
    const invoke = vi.fn(async (command: string) => {
      if (command === "status") return makeStatus({ returnWhenStartingAvailable: true });
      if (command === "threads") return { threads: [] };
      if (command === "members") {
        return {
          members: [
            {
              agentId: "a_nova",
              name: "nova",
              sessionId: "s_old",
              agent: "claude",
              role: null,
              presence: "online",
              currentWork: null,
            },
            {
              agentId: "a_nova",
              name: "nova",
              sessionId: "s_starting",
              agent: "claude",
              role: null,
              presence: "starting",
              currentWork: null,
            },
          ],
        };
      }
      if (command === "runtimes") return { runtimes: [] };
      if (command === "prompt") {
        return {
          disposition: "acknowledged",
          receipt: {
            commandId: "cmd_starting_1",
            sessionId: "s_starting",
            state: "queued",
            revision: 1,
            seq: 1,
          },
        };
      }
      return {};
    });
    const ctx = makePluginContext({
      invoke: invoke as unknown as PluginContext["backend"]["invoke"],
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    const authority: NexusSessionLaneAuthority = {
      agentId: "a_nova",
      sessionId: "s_starting",
      gatewayUrl: "http://127.0.0.1:4100",
    };
    expect(ui.liveSuccessorMemberForAgent("nova", authority)).toBeNull();

    ui.openAgentSession("nova", authority);
    expect(ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus-conversation",
      expect.objectContaining({
        mode: "session",
        target: "nova",
        agentId: "a_nova",
        sessionId: "s_starting",
        gatewayUrl: "http://127.0.0.1:4100",
      }),
      expect.anything(),
      expect.anything(),
    );

    await ui.send("session", "nova", "hello while starting", {
      clientMessageId: "c_start_1",
      sessionAuthority: authority,
    });
    expect(invoke).toHaveBeenCalledWith(
      "prompt",
      expect.objectContaining({
        sessionId: "s_starting",
        message: "hello while starting",
      }),
    );

    ui.dispose();
  });
});

describe("NewAgentModal returnWhenStarting gating and immediate open", () => {
  function makeModalUi(returnWhenStartingAvailable: boolean, result: Record<string, unknown>) {
    const invoke = vi.fn().mockResolvedValue(result);
    const refresh = vi.fn().mockResolvedValue(undefined);
    const seedStartingMember = vi.fn();
    const snapshot: NexusSnapshot = {
      status: makeStatus(
        returnWhenStartingAvailable ? { returnWhenStartingAvailable: true } : {},
      ),
      threads: [],
      members: [],
      runtimes: [],
      avatars: new Map(),
      errors: {},
      loading: false,
    } as unknown as NexusSnapshot;
    const ui = {
      store: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        refresh,
        seedStartingMember,
      },
      ctx: { backend: { invoke }, fail: vi.fn() },
      archivedThreadNames: () => new Set<string>(),
      addThreadMember: vi.fn(),
    } as unknown as NexusUi;
    return { ui, invoke, refresh, seedStartingMember };
  }

  it("omits returnWhenStarting when capability is off even in headless mode", async () => {
    const { ui, invoke } = makeModalUi(false, { name: "nova", sessionId: "s_nova" });
    const onLaunched = vi.fn();

    render(<NewAgentModal ui={ui} onClose={vi.fn()} onLaunched={onLaunched} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "nova" } });
    fireEvent.click(screen.getByRole("button", { name: /Headless/ }));
    fireEvent.click(screen.getByRole("button", { name: "Launch agent" }));

    await waitFor(() => expect(onLaunched).toHaveBeenCalledWith("nova"));
    const launches = invoke.mock.calls.filter(([verb]) => verb === "agent_launch");
    expect(launches).toHaveLength(1);
    const body = launches[0]![1] as Record<string, unknown>;
    expect(body.headless).toBe(true);
    expect("returnWhenStarting" in body).toBe(false);
  });

  it("sends returnWhenStarting when headless and capability is on, seeds member, and opens with exact authority", async () => {
    const { ui, invoke, seedStartingMember } = makeModalUi(true, {
      name: "nova",
      sessionId: "s_nova",
      agentId: "a_nova",
      state: "starting",
    });
    const onLaunched = vi.fn();

    render(<NewAgentModal ui={ui} onClose={vi.fn()} onLaunched={onLaunched} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "nova" } });
    fireEvent.click(screen.getByRole("button", { name: /Headless/ }));
    fireEvent.click(screen.getByRole("button", { name: "Launch agent" }));

    await waitFor(() =>
      expect(onLaunched).toHaveBeenCalledWith("nova", {
        agentId: "a_nova",
        sessionId: "s_nova",
        gatewayUrl: "http://127.0.0.1:4100",
      }),
    );
    expect(invoke).toHaveBeenCalledWith(
      "agent_launch",
      expect.objectContaining({
        headless: true,
        returnWhenStarting: true,
      }),
    );
    expect(seedStartingMember).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "nova",
        agentId: "a_nova",
        sessionId: "s_nova",
        gatewayUrl: "http://127.0.0.1:4100",
      }),
    );
  });
});

describe("ProjectAgentLauncher returnWhenStarting gating and immediate open", () => {
  it("sends returnWhenStarting only when headless + capability on and opens exact chat on starting", async () => {
    const invoke = vi.fn().mockResolvedValue({
      name: "Rowan",
      sessionId: "s_rowan",
      agentId: "a_rowan",
      state: "starting",
    });
    const seedStartingMember = vi.fn();
    const openAgentSession = vi.fn();
    const snapshot: NexusSnapshot = {
      status: makeStatus({ returnWhenStartingAvailable: true }),
      threads: [],
      members: [],
      runtimes: [],
      avatars: new Map(),
      errors: {},
      loading: false,
      sourceEpoch: 1,
      rosterEpoch: 1,
      threadsEpoch: 1,
    } as unknown as NexusSnapshot;
    const ui: ProjectNexusUi = {
      store: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        refresh: vi.fn().mockResolvedValue(undefined),
        seedStartingMember,
      },
      conversationRows: vi.fn().mockResolvedValue([]),
      ctx: {
        backend: { invoke },
      },
      openAgentSession,
    };

    render(
      <ProjectAgentLauncher
        ui={ui}
        snapshot={snapshot}
        projectId="proj-1"
        pending={false}
        project={{
          projectName: "Atlas",
          folders: [],
          request: undefined,
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Launch agent/i }));
    fireEvent.change(screen.getByPlaceholderText("e.g. Rowan"), {
      target: { value: "Rowan" },
    });
    const mode = screen.getByRole("group", { name: "Mode" });
    fireEvent.click(within(mode).getByRole("button", { name: "Headless" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Review launch" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Launch agent" }));

    await waitFor(() =>
      expect(openAgentSession).toHaveBeenCalledWith("Rowan", {
        agentId: "a_rowan",
        sessionId: "s_rowan",
        gatewayUrl: "http://127.0.0.1:4100",
      }),
    );
    expect(invoke).toHaveBeenCalledWith(
      "agent_launch",
      expect.objectContaining({
        headless: true,
        returnWhenStarting: true,
      }),
    );
    expect(seedStartingMember).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Rowan",
        agentId: "a_rowan",
        sessionId: "s_rowan",
        gatewayUrl: "http://127.0.0.1:4100",
      }),
    );
  });
});
