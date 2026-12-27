// @vitest-environment jsdom
// every agent that reports context usage shows the composer context ring
// (including via exact fleet runtime / remote Owner links / any harness), and
// every headed agent shows the terminal button even when opened inside NexusContextPane.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { makeConversation } from "./components/Conversation";
import { makeNexusContextPane } from "./components/NexusContextPane";
import { resetNexusStatusCacheForTest } from "./nexusStatusCache";
import { describeDesigns, plusRows } from "@/testing/composerDesigns";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";
import type { NexusRuntime } from "./model";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const GW = "http://127.0.0.1:4100";
const CONTEXT_AGENT_IDS = {
  agentId: "a_s_crafter",
  sessionId: "s_crafter",
};
const CONTEXT_AGENT_AUTHORITY = {
  ...CONTEXT_AGENT_IDS,
  gatewayUrl: GW,
};
const STATUS_CONNECTED = {
  configured: true,
  connected: true,
  writeAuthenticated: true,
  gatewayUrl: GW,
  recordingMode: "gateway" as const,
  localOperatorName: "Supervisor",
  localOperatorProject: "egregore",
  sourceGeneration: "gen-ring",
};

const instances: NexusUi[] = [];

beforeEach(() => {
  window.localStorage.clear();
  resetNexusStatusCacheForTest();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  for (const ui of instances.splice(0)) ui.dispose();
  resetNexusStatusCacheForTest();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

function makeRuntime(overrides: Partial<NexusRuntime> = {}): NexusRuntime {
  return {
    agentId: CONTEXT_AGENT_IDS.agentId,
    runtimeId: CONTEXT_AGENT_IDS.sessionId,
    name: "Crafter",
    harness: "codex",
    presence: "online",
    active: true,
    stoppedAt: null,
    capabilities: ["attach"],
    modelReport: {
      observerActive: true,
      telemetry: {
        context: {
          status: "observed",
          capability: "supported",
          observation: {
            remainingPercent: { value: 64, provenance: "native" },
            metadata: { source: "codex/status", observedAt: 1765200000000 },
          },
        },
        usage: { status: "unknown", capability: "unverified" },
        quota: { status: "unknown", capability: "unverified" },
      },
    },
    ...overrides,
  } as unknown as NexusRuntime;
}

function makeUi(options: {
  runtime: NexusRuntime;
  memberOverrides?: Record<string, unknown>;
}) {
  const member = {
    name: "Crafter",
    ...CONTEXT_AGENT_IDS,
    agent: "codex",
    role: "agent",
    presence: "online",
    currentWork: null,
    ...options.memberOverrides,
  };
  const invoke = vi.fn(async (verb: string): Promise<unknown> => {
    if (verb === "status") return STATUS_CONNECTED;
    if (verb === "members") return { members: [member] };
    if (verb === "threads") return { threads: [] };
    if (verb === "runtimes") return { runtimes: [options.runtime] };
    if (verb === "agent_runtimes") return { runtimes: [options.runtime] };
    if (verb === "models") return {};
    if (verb === "session_transcript_cached") return null;
    if (verb === "session_transcript") {
      return {
        target: member.name,
        sessionId: member.sessionId,
        events: [],
        has_before: false,
        has_after: false,
        cursors: { before: null, after: null },
        head: null,
        recording_mode: "gateway",
      };
    }
    if (verb === "observe_tail") {
      return { target: member.name, sessionId: member.sessionId, events: [], turnActive: false };
    }
    if (verb === "queue_snapshot") {
      return {
        target: member.name,
        sessionId: member.sessionId,
        commands: [],
        revision: 1,
        seq: 1,
        steerCapability: "none",
      };
    }
    if (verb === "submission_recovery") {
      return {
        sessionId: member.sessionId,
        sourceGeneration: STATUS_CONNECTED.sourceGeneration,
        entries: [],
        dismissed: [],
      };
    }
    if (verb === "list_commands") return { commands: [] };
    if (verb === "list_queue_dismissals") return { dismissals: [] };
    if (verb === "agent_runtime") return { runtime: options.runtime };
    if (verb === "hitl_status") return { pending: [] };
    if (verb === "hook_requests") return { requests: [] };
    if (verb === "links_list") return { links: [] };
    return {};
  });

  const ctx = {
    pluginId: "lens.nexus",
    backend: {
      invoke,
      subscribe: vi.fn(() => () => {}),
    },
    // No runtime watch stream events arrive — telemetry must still render from exact fleet runtime.
    events: { on: () => () => {} },
    nav: { openSurface: vi.fn() },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    chatPlane: createChatPlaneContract(),
    workspace: { openSurface: vi.fn(), closeSurface: vi.fn(), focusSurface: vi.fn() },
    notifications: { push: vi.fn() },
    settings: { get: vi.fn(), set: vi.fn() },
    fail: vi.fn(),
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  instances.push(ui);
  return { ui };
}

describeDesigns("composer context ring and terminal button across harnesses and panes", (design) => {
  it("shows the composer context ring percentage from exact fleet runtime telemetry when watch stream is not ready", async () => {
    const { ui } = makeUi({ runtime: makeRuntime() });
    await ui.store.refresh();

    const Conversation = makeConversation(ui);
    render(
      <Conversation
        params={{ mode: "session", target: "Crafter", ...CONTEXT_AGENT_AUTHORITY }}
        active
        close={() => {}}
        updateParams={() => {}}
      />,
    );

    if (design === "framed") {
      await waitFor(async () => expect(await plusRows()).toContain("64% left"));
      return;
    }
    await waitFor(() => {
      const ring = screen.getByRole("button", { name: /Context remaining/i });
      expect(ring.getAttribute("title") ?? ring.getAttribute("aria-label")).toContain("64%");
    });
  });

  it("shows the terminal button for a headed agent opened inside NexusContextPane", async () => {
    const { ui } = makeUi({ runtime: makeRuntime({ capabilities: ["attach"] }) });
    await ui.store.refresh();

    const Pane = makeNexusContextPane(ui);
    render(
      <Pane
        params={{ mode: "session", target: "Crafter", ...CONTEXT_AGENT_AUTHORITY }}
        active
        close={() => {}}
        updateParams={() => {}}
      />,
    );

    if (design === "framed") {
      await waitFor(async () => expect(await plusRows()).toMatch(/Open Crafter's terminal/i));
      return;
    }
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Open Crafter's terminal/i })).toBeTruthy();
    });
  });

  it("control: does not show a terminal button for a non-headed agent inside NexusContextPane", async () => {
    const { ui } = makeUi({
      runtime: makeRuntime({
        harness: "claude",
        transport: "acp",
        capabilities: ["prompt", "observe"],
      }),
    });
    await ui.store.refresh();

    const Pane = makeNexusContextPane(ui);
    render(
      <Pane
        params={{ mode: "session", target: "Crafter", ...CONTEXT_AGENT_AUTHORITY }}
        active
        close={() => {}}
        updateParams={() => {}}
      />,
    );

    if (design === "framed") {
      await waitFor(async () => expect(await plusRows()).toMatch(/\d+% left/));
      expect(await plusRows()).not.toMatch(/terminal/i);
      return;
    }
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Context remaining/i })).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: /Open Crafter's terminal/i })).toBeNull();
  });
});
