// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { ChatContract } from "@/ui/workbench/contracts";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import { AgentChatSurface } from "./AgentChatSurface";

const { contractPaneSpy } = vi.hoisted(() => ({
  contractPaneSpy: vi.fn(),
}));

vi.mock("@/stores/session/agentLanes", () => ({
  useSessionAgentLanes: () => ({
    "sub-1234": {
      agentId: "sub-1234",
      taskId: "task-1",
      role: "subagent",
      lifecycle: "transient",
      status: "running",
      isMain: false,
      parentAgentId: "main-agent",
      updatedAt: 100,
    },
  }),
}));

vi.mock("@/stores/session/chatPanes/useChatPaneContract", () => ({
  useChatPaneContract: (options: { pane?: WorkbenchPane; paneId?: string }) => {
    contractPaneSpy(options.pane);
    return {
      core: {
        identity: {
          chatId: "agent-chat",
          scope: "secondary",
          sessionId: "session-1",
          agentId: "sub-1234",
          surfaceId: options.paneId,
        },
        transcript: {
          hydrationStatus: "idle",
          projectionMode: "current_surface",
          viewport: null,
          messages: [],
          rows: [],
          toolCalls: [],
          snapshot: null,
        },
        composer: {
          mode: "stream",
          readonly: true,
          submit() {},
        },
        lifecycle: {
          status: "running",
          ready: true,
          inFlight: true,
          bootError: null,
          activeSessionMeta: null,
        },
      },
      addOns: {
        profile: { available: false },
        context: { available: false },
        scaffolds: { available: false },
        history: { available: false },
        queue: { available: false },
        controlRequests: { available: false },
        auxiliaries: { available: false },
        tools: { available: false },
        attachments: { available: false },
        voice: { available: false },
        reasoning: { available: false },
        custom: [],
      },
    } satisfies ChatContract;
  },
}));

vi.mock("./ChatPanel", () => ({
  ChatPanel: ({ header }: { header?: ReactNode }) => (
    <section data-testid="agent-chat-panel">{header}</section>
  ),
}));

describe("AgentChatSurface", () => {
  it("binds the chat panel to the requested session and agent", () => {
    render(
      <AgentChatSurface
        pane={{
          id: "agent-pane",
          slot: "right",
          chrome: "inspector",
          kind: "auxiliary",
          title: "Agent",
          active: true,
          sessionId: "session-1",
          params: { agentId: "sub-1234" },
        }}
        paneId="agent-pane"
        slot="right"
      />,
    );

    expect(screen.getByTestId("agent-chat-panel")).toBeTruthy();
    expect(screen.getByText("sub-1234 (subagent)")).toBeTruthy();
    expect(contractPaneSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "session-1",
        chatBinding: expect.objectContaining({
          resolverId: "egregore.session",
          target: {
            sessionId: "session-1",
            agentId: "sub-1234",
          },
          metadata: {
            transcriptDurability: "durable",
          },
        }),
      }),
    );
  });
});
