import { describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => ({
  hasBackendBridge: vi.fn(() => true),
  hasElectronBridge: vi.fn(() => false),
  isTauriRuntime: vi.fn(() => false),
  invokeBackend: vi.fn(async (command: string, args: Record<string, unknown>) => ({ command, args })),
  invokeBackendWithDevFallback: vi.fn(),
  withTimeout: vi.fn((promise: Promise<unknown>) => promise),
}));

import { invokeBackend } from "../transports/nativeBackend";
import { createTauriPythonRuntime } from "./tauriPythonRuntime";

describe("project skill files on the Projects runtime port", () => {
  it("reads, reads a version and saves through the projects wire commands", async () => {
    const projects = createTauriPythonRuntime().projects;
    await projects.readTeamRulesFile?.();
    await projects.saveTeamRulesFile?.("# Team Rules\n", "abc123");
    await projects.readTeamBriefFile?.();
    await projects.saveTeamBriefFile?.("# Team Brief\n", "def456");
    await projects.readSkillFile("lens", "role-pm");
    await projects.readSkillFileVersion("lens", "role-pm", "v2-abc");
    await projects.saveSkillFile("lens", "lens-projects", "body", "v1-abc");
    expect(vi.mocked(invokeBackend).mock.calls).toEqual([
      ["projects.team_rules_file_read", {}],
      ["projects.team_rules_file_save", { body: "# Team Rules\n", base_sha256: "abc123" }],
      ["projects.team_brief_file_read", {}],
      ["projects.team_brief_file_save", { body: "# Team Brief\n", base_sha256: "def456" }],
      ["projects.project_skill_file_read", { project_id: "lens", name: "role-pm" }],
      ["projects.project_skill_file_version", { project_id: "lens", name: "role-pm", version_id: "v2-abc" }],
      ["projects.project_skill_file_save", { project_id: "lens", name: "lens-projects", body: "body", base_version: "v1-abc" }],
    ]);
  });
});
