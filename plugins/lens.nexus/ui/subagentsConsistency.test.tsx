// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { NexusUi } from "./runtime";
import { AgentBrief } from "./agentBrief";
import { makeConversation } from "./components/Conversation";
import { projectNexusFleetRows } from "./ProjectNexusIntegration";
import { parseRuntimeSnapshotFrame } from "./runtimeSnapshot";
import type { PluginContext, ProjectIntegrationRuntimeLink } from "./plugin-api";
import type { NexusSnapshot } from "./store";

vi.mock("@/ui/features/chat/ChatPanel", () => ({
  ChatPanel: ({ contract }: { contract: any }) => (
    <div data-testid="mock-chat-panel">
      <div data-testid="contract-subagent-count">
        {contract.addOns?.subagents?.items?.length ?? 0}
      </div>
      {contract.addOns?.subagents?.onOpenBriefTasks ? (
        <button
          type="button"
          data-testid="open-brief-tasks"
          onClick={contract.addOns.subagents.onOpenBriefTasks}
        >
          Open brief tasks
        </button>
      ) : null}
    </div>
  ),
}));

afterEach(cleanup);

describe("Nexus subagents consistency across runtime snapshot, fleet rows, Conversation, and AgentBrief", () => {
  it("normalizes subagents in parseRuntimeSnapshotFrame and drops malformed items safely", () => {
    const frame = parseRuntimeSnapshotFrame({
      t: "runtime.snapshot",
      subscriptionId: "sub_1",
      agentId: "a_ada",
      sequence: 1,
      runtimes: [
        {
          runtimeId: "s_ada",
          agentId: "a_ada",
          harness: "claude",
          presence: "online",
          active: true,
          startedAt: 1000,
          subagents: [
            {
              id: "sub-1",
              who: "researcher",
              kind: "claude_subagent",
              task: "Audit contract",
              started_at: "2026-11-29T10:00:00Z",
              model: "claude-sonnet-4-5",
              live: true,
            },
            { id: "", who: "bad", startedAt: 1000, live: true },
            { id: "sub-2", who: "bad-live", startedAt: 1000, live: "yes" },
          ],
        },
      ],
    });
    expect(frame.t).toBe("runtime.snapshot");
    if (frame.t !== "runtime.snapshot") throw new Error("unreachable");
    expect(frame.runtimes[0]!.subagents).toEqual([
      {
        id: "sub-1",
        who: "researcher",
        kind: "claude_subagent",
        task: "Audit contract",
        startedAt: Date.parse("2026-11-29T10:00:00Z"),
        model: "claude-sonnet-4-5",
        live: true,
      },
    ]);
  });

  it("projects subagents onto ProjectFleetLinkRow only for current online members", () => {
    const now = Date.now();
    const snapshot: NexusSnapshot = {
      status: {
        configured: true,
        connected: true,
        gatewayUrl: "http://127.0.0.1:4551",
        writeAuthenticated: true,
      },
      threads: [],
      members: [
        {
          agentId: "a_ada",
          name: "Ada",
          sessionId: "s_ada",
          agent: "claude",
          role: "lead",
          presence: "online",
          currentWork: null,
        },
      ],
      runtimes: [
        {
          agentId: "a_ada",
          runtimeId: "s_ada",
          active: true,
          presence: "online",
          harness: "claude",
          subagents: [
            { id: "sub-1", who: "scout", startedAt: now - 4_000, live: true },
            { id: "sub-2", who: "done", startedAt: now - 9_000, live: false },
          ],
        },
      ],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      loading: false,
    };
    const links: ProjectIntegrationRuntimeLink[] = [
      {
        id: "link-ada",
        project_id: "p1",
        kind: "nexus-agent",
        source: "http://127.0.0.1:4551",
        target_id: "a_ada",
        role: "member",
        provider_id: null,
        integration_id: null,
        created_at: 0,
        updated_at: 0,
        metadata: { label: "Ada" },
      },
    ];
    const rows = projectNexusFleetRows(links, snapshot);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      linkId: "link-ada",
      agentId: "a_ada",
      sessionId: "s_ada",
      subagents: [{ id: "sub-1", who: "scout", startedAt: now - 4_000, live: true }],
    });
  });

  it("wires identical live subagent counts in Conversation and AgentBrief and opens Tasks tab", async () => {
    const now = Date.now();
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          gatewayUrl: "http://nexus",
          writeAuthenticated: true,
          localOperatorName: "Earl",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "members") {
        return {
          members: [
            {
              agentId: "a_ada",
              name: "Ada",
              sessionId: "s_ada",
              agent: "claude",
              role: "lead",
              presence: "online",
              currentWork: null,
            },
          ],
        };
      }
      if (verb === "runtimes") {
        return {
          runtimes: [
            {
              agentId: "a_ada",
              runtimeId: "s_ada",
              active: true,
              presence: "online",
              harness: "claude",
              subagents: [
                {
                  id: "sub-1",
                  who: "research",
                  task: "Verify parity",
                  model: "claude-sonnet-4-5",
                  startedAt: now - 20_000,
                  live: true,
                },
              ],
            },
          ],
        };
      }
      if (verb === "agent_runtimes") {
        return {
          runtimes: [
            {
              agentId: "a_ada",
              runtimeId: "s_ada",
              active: true,
              presence: "online",
              harness: "claude",
              subagents: [
                {
                  id: "sub-1",
                  who: "research",
                  task: "Verify parity",
                  model: "claude-sonnet-4-5",
                  startedAt: now - 20_000,
                  live: true,
                },
              ],
            },
          ],
        };
      }
      if (verb === "session_artifacts") return { total: 0, groups: [] };
      if (verb === "observe_tail") return { entries: [] };
      if (verb === "session_queue") return { commands: [], turnActive: false };
      if (verb === "session_commands") return { harness: "claude", catalogVersion: "1", commands: [] };
      if (verb === "session_models") return { available: "unavailable" };
      if (verb === "hook_requests") return { requests: [] };
      return { ok: true };
    });

    const ctx = {
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      surfaces: { bind: vi.fn() },
      rail: { bind: vi.fn() },
      commands: { bind: vi.fn() },
      nav: { openSurface: vi.fn() },
      backend: { invoke },
      chatPlane: createChatPlaneContract(),
      storage: {
        has: () => false,
        get: <T,>(_key: string, fallback?: T) => fallback,
        set: vi.fn(),
        delete: vi.fn(),
        keys: () => [],
        clear: vi.fn(),
      },
      events: {
        on: () => () => {},
      },
      fail: vi.fn(),
    } as unknown as PluginContext;

    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    const Conversation = makeConversation(ui);
    render(
      <Conversation
        active
        updateParams={vi.fn()}
        params={{
          mode: "session",
          target: "Ada",
          agentId: "a_ada",
          sessionId: "s_ada",
          gatewayUrl: "http://nexus",
        }}
      />,
    );

    await act(async () => {});
    expect(screen.getByTestId("contract-subagent-count").textContent).toBe("1");

    fireEvent.click(screen.getByTestId("open-brief-tasks"));
    await act(async () => {});
    expect(screen.getByTestId("nexus-agent-brief").getAttribute("data-tab")).toBe("tasks");
    expect(screen.getByTestId("session-brief-subagents-bar").textContent).toBe("1 subagent running");
    expect(screen.getByText("research")).toBeTruthy();
    expect(screen.getByText("claude-sonnet-4-5")).toBeTruthy();

    cleanup();
    render(
      <AgentBrief
        ui={ui}
        name="Ada"
        authority={{ agentId: "a_ada", sessionId: "s_ada" }}
        gatewayUrl="http://nexus"
      />,
    );
    await act(async () => {});
    expect(screen.getByTestId("session-brief-subagents-bar").textContent).toBe("1 subagent running");
    ui.dispose();
  });
});
