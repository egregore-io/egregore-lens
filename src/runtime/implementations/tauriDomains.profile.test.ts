import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => {
  const invokeBackend = vi.fn(async (command: string, args: Record<string, unknown>) => ({
    args,
    command,
    profiles: [],
  }));
  return {
    hasBackendBridge: vi.fn(() => true),
    invokeBackend,
    invokeBackendWithDevFallback: vi.fn(
      async (options: { command: string; args?: Record<string, unknown> }) =>
        invokeBackend(options.command, options.args ?? {}),
    ),
    PROFILE_COMMAND_TIMEOUT_MS: 1_000,
    withTimeout: vi.fn((promise: Promise<unknown>) => promise),
  };
});

import { invokeBackend } from "../transports/nativeBackend";
import {
  applyProfile,
  deleteProfile,
  getActiveProfile,
  getProfile,
  getProfileManagerSnapshot,
  listProfiles,
  renameProfile,
  saveCurrentProfileBundle,
  saveProfile,
  saveProfileBundle,
} from "./tauriDomains";

describe("profile runtime domain", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockClear();
  });

  it("uses canonical profile wire names", async () => {
    await listProfiles();
    await getProfileManagerSnapshot();
    await saveProfile("Profile", "profile-1");
    await saveProfileBundle({
      name: "Profile",
      provider: "opencode-go:deepseek-v4-pro",
      scaffold_profile_id: "scaffold-1",
      instructions: "Be direct.",
      scaffolds: ["shell"],
      scaffold_configs: { shell: { tool_management: "managed" } },
      call_mode: "stream",
      agent_settings: { max_tool_hops: 3 },
      profile_id: "profile-1",
    });
    await saveCurrentProfileBundle({
      name: "Current",
      provider: "opencode-go:deepseek-v4-pro",
      scaffold_profile_id: "scaffold-1",
      instructions: "Be concise.",
      scaffolds: ["shell"],
      scaffold_configs: { shell: { tool_management: "managed" } },
      call_mode: "stream",
      agent_settings: { max_tool_hops: 3 },
      profile_id: "current:session-1",
      session_id: "session-1",
    });
    await getProfile("profile-1");
    await getActiveProfile();
    await applyProfile("profile-1", "session-1");
    await renameProfile("profile-1", "Renamed");
    await deleteProfile("profile-1");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "profile.list",
      "profile.get_profile_manager_snapshot",
      "profile.save_profile",
      "profile.save_profile_bundle",
      "profile.save_current_profile_bundle",
      "profile.get",
      "profile.get_active_profile",
      "profile.apply_profile",
      "profile.rename",
      "profile.delete_profile",
    ]);
  });
});
