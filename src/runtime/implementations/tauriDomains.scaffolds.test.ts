import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => ({
  hasBackendBridge: vi.fn(() => true),
  invokeBackend: vi.fn(async (command: string, args: Record<string, unknown>) => ({
    args,
    command,
    items: [],
  })),
  withTimeout: vi.fn((promise: Promise<unknown>) => promise),
}));

import { invokeBackend } from "../transports/nativeBackend";
import {
  invokeScaffold,
  listProviders,
  listScaffolds,
  listScaffoldStates,
} from "./tauriCommands";
import {
  applyScaffoldProfile,
  deleteScaffoldProfile,
  getActiveScaffoldProfile,
  getAgentSettings,
  getInstructions,
  getScaffoldConfigs,
  getScaffoldProfile,
  getScaffoldSchemas,
  listScaffoldProfiles,
  saveScaffoldProfileBundle,
  updateAgentSettings,
  updateInstructions,
  updateScaffoldConfigs,
} from "./tauriDomains";

describe("scaffolds runtime domain", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockClear();
  });

  it("uses canonical scaffolds wire names", async () => {
    await listProviders();
    await listScaffolds();
    await listScaffoldStates("session-1");
    await invokeScaffold(
      "shell",
      "execute",
      { command: "pwd" },
      "session-1",
      null,
      "action-1",
    );
    await getAgentSettings();
    await updateAgentSettings({ max_tool_hops: 3 });
    await getScaffoldSchemas();
    await getScaffoldConfigs();
    await updateScaffoldConfigs({ shell: { tool_management: "managed" } });
    await listScaffoldProfiles();
    await getActiveScaffoldProfile();
    await getScaffoldProfile("profile-1");
    await saveScaffoldProfileBundle({
      name: "Profile",
      scaffolds: ["shell"],
      scaffold_configs: { shell: { tool_management: "managed" } },
      instructions: "Be direct.",
    });
    await deleteScaffoldProfile("profile-1");
    await applyScaffoldProfile("profile-1");
    await getInstructions();
    await updateInstructions("Be concise.");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "scaffolds.providers",
      "scaffolds.list",
      "scaffolds.list_scaffold_states",
      "scaffolds.invoke_scaffold",
      "scaffolds.get_agent_settings",
      "scaffolds.update_agent_settings",
      "scaffolds.get_scaffold_schemas",
      "scaffolds.get_scaffold_configs",
      "scaffolds.update_scaffold_configs",
      "scaffolds.list_scaffold_profiles",
      "scaffolds.get_active_scaffold_profile",
      "scaffolds.get_scaffold_profile",
      "scaffolds.save_scaffold_profile_bundle",
      "scaffolds.delete_scaffold_profile",
      "scaffolds.apply_scaffold_profile",
      "scaffolds.get_instructions",
      "scaffolds.update_instructions",
    ]);
    expect(vi.mocked(invokeBackend).mock.calls[3]?.[1]).toMatchObject({
      action_id: "action-1",
      session_id: "session-1",
    });
  });
});
