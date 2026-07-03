import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => ({
  invokeBackend: vi.fn(async (command: string, args: Record<string, unknown>) => ({
    agents: [],
    args,
    command,
  })),
}));

import { invokeBackend } from "../transports/nativeBackend";
import {
  deleteAgent,
  getAgent,
  listAgents,
  resolveAgent,
  saveAgent,
} from "./tauriDomains";

describe("agents runtime domain", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockClear();
  });

  it("uses canonical agents wire names", async () => {
    await listAgents();
    await getAgent("agent-1");
    await saveAgent({
      name: "Agent",
      short_code: "agt",
      description: "Test agent",
      profile_id: "profile-1",
      status: "active",
      instructions: "Be direct.",
      directives: [],
      tool_overrides: {},
      auxiliary_overrides: {},
      io: {},
    });
    await deleteAgent("agent-1");
    await resolveAgent("agent-1", null);

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "agents.list_agents",
      "agents.get_agent",
      "agents.save_agent",
      "agents.delete_agent",
      "agents.resolve_agent",
    ]);
  });
});
