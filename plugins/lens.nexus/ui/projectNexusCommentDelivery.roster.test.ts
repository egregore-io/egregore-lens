import { describe, expect, it, vi } from "vitest";
import { createProjectNexusIntegrationBinding } from "./ProjectNexusIntegration";
import { NexusUi } from "./runtime";

const GATEWAY = "http://127.0.0.1:4100";

describe("Nexus commentDelivery.roster includes humans while fileOwners stays agent-only", () => {
  it("exposes both agents and humans on roster and delivers to a human member's exact agentId", async () => {
    const agent = {
      agentId: "a_coordinator",
      name: "coordinator",
      sessionId: "s_t",
      agent: "claude",
      kind: "local.agent",
      role: null,
      presence: "online",
      currentWork: null,
    };
    const human = {
      agentId: "a_principal",
      name: "Principal",
      sessionId: "s_e",
      agent: "human",
      kind: "local.human",
      role: null,
      presence: "online",
      currentWork: null,
    };
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === "status") {
        return {
          configured: true,
          connected: true,
          gatewayUrl: GATEWAY,
          recordingMode: "gateway",
          writeAuthenticated: true,
        };
      }
      if (cmd === "members") return { members: [agent, human] };
      if (cmd === "threads") return { threads: [] };
      if (cmd === "runtimes") return { runtimes: [] };
      if (cmd === "dm_agent") return { status: "accepted", messageId: "m_human" };
      return {};
    });
    const ctx = {
      backend: { invoke },
      events: { on: () => () => undefined },
      fail: vi.fn(),
    } as unknown as ConstructorParameters<typeof NexusUi>[0];
    const ui = new NexusUi(ctx);
    const binding = createProjectNexusIntegrationBinding(ui);

    await binding.commentDelivery!.roster!.refresh();
    expect(binding.commentDelivery!.fileOwners!.getSnapshot()).toEqual([
      { gatewayUrl: GATEWAY, agentId: "a_coordinator", node: null, label: "coordinator", state: "online" },
    ]);
    expect(binding.commentDelivery!.roster!.getSnapshot()).toEqual([
      { gatewayUrl: GATEWAY, agentId: "a_coordinator", node: null, label: "coordinator", state: "online", memberKind: "agent" },
      { gatewayUrl: GATEWAY, agentId: "a_principal", node: null, label: "Principal", state: "online", memberKind: "human" },
    ]);
    await expect(
      binding.commentDelivery!.roster!.send({
        gatewayUrl: GATEWAY,
        agentId: "a_principal",
        node: null,
        label: "Principal",
        message: "FYI",
        idempotencyKey: "lens-comment:human-1",
      }),
    ).resolves.toEqual({ status: "accepted", messageId: "m_human" });
  });
});
