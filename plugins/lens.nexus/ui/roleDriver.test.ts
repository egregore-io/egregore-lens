// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { RoleChangedElsewhereError, resetProjectRolesStoreForTest, addRoleSkill } from "@/stores/roles";
import type { NexusSnapshot } from "./store";
import { createNexusRoleDriver, launchBootLine, launchFirstPrompt, type RoleDriverUi } from "./roleDriver";

const GW = "http://127.0.0.1:7777";
let snapshot: NexusSnapshot;
function setSnapshot(gatewayUrl: string, jobRole: string | null = "pm") {
  snapshot = {
    status: { configured: true, connected: true, gatewayUrl },
    members: [{ name: "planner", agentId: "a-planner", jobRole }],
  } as unknown as NexusSnapshot;
}
setSnapshot(GW);
const targetAgent = { agentId: "a-planner", name: "x", gatewayUrl: GW };

function makeUi(overrides: Partial<RoleDriverUi> = {}) {
  const invoke = vi.fn();
  const ui: RoleDriverUi = {
    store: { getSnapshot: () => snapshot, refresh: vi.fn(async () => undefined) },
    ctx: { backend: { invoke } },
    setAgentJobRole: vi.fn(async () => undefined),
    sendAgentDm: vi.fn(async () => ({ status: "accepted", messageId: "m1" })),
    ...overrides,
  };
  return { ui, invoke };
}

afterEach(() => {
  resetProjectRolesStoreForTest();
  setSnapshot(GW);
});

describe("Nexus role driver", () => {
  it("sets the Lens job role on the agent's own captured Gateway, fenced on the shown value", async () => {
    const { ui } = makeUi();
    await createNexusRoleDriver(ui).setJobRole(targetAgent, "reviewer", { expected: "pm" });
    expect(ui.store.refresh).toHaveBeenCalled();
    expect(ui.setAgentJobRole).toHaveBeenCalledWith("a-planner", "reviewer", GW);
  });

  it("refuses a write when the role changed elsewhere, or when Nexus is on another Gateway", async () => {
    const { ui } = makeUi();
    const driver = createNexusRoleDriver(ui);
    await expect(driver.setJobRole(targetAgent, "reviewer", { expected: "designer" })).rejects.toBeInstanceOf(RoleChangedElsewhereError);
    setSnapshot("http://10.0.0.2:7777");
    await expect(driver.setJobRole(targetAgent, "reviewer", { expected: "pm" })).rejects.toThrow(/another Gateway/);
    expect(ui.setAgentJobRole).not.toHaveBeenCalled();
    expect(await driver.sendNote(targetAgent, "n", "k")).toMatchObject({ status: "refused" });
    expect(ui.sendAgentDm).not.toHaveBeenCalled();
  });

  it("sends the note as one operator DM on the captured Gateway with the idempotency key", async () => {
    const { ui } = makeUi();
    expect(await createNexusRoleDriver(ui).sendNote(targetAgent, "You're now PM. Load skills: a", "k1")).toEqual({ status: "accepted" });
    expect(ui.sendAgentDm).toHaveBeenCalledExactlyOnceWith({
      agentId: "a-planner", name: "planner", message: "You're now PM. Load skills: a", idempotencyKey: "k1", gatewayUrl: GW,
    });
  });

  it("a refusal is reported as refused; unknown and throws are retried once with the same key, then unknown", async () => {
    const refused = makeUi({ sendAgentDm: vi.fn(async () => ({ status: "refused", reason: "agent gone" })) });
    expect(await createNexusRoleDriver(refused.ui).sendNote(targetAgent, "n", "k")).toEqual({ status: "refused", reason: "agent gone" });
    const unknown = vi.fn()
      .mockResolvedValueOnce({ status: "unknown" })
      .mockResolvedValueOnce({ status: "accepted", messageId: "m" });
    const retry = makeUi({ sendAgentDm: unknown });
    expect(await createNexusRoleDriver(retry.ui).sendNote(targetAgent, "n", "k")).toEqual({ status: "accepted" });
    expect(unknown.mock.calls[0][0].idempotencyKey).toBe(unknown.mock.calls[1][0].idempotencyKey);
    const throws = makeUi({ sendAgentDm: vi.fn(async () => { throw new Error("socket closed"); }) });
    expect(await createNexusRoleDriver(throws.ui).sendNote(targetAgent, "n", "k")).toEqual({ status: "unknown", reason: "socket closed" });
    expect(throws.ui.sendAgentDm).toHaveBeenCalledTimes(2);
  });

  it("does not treat a refused retry as proof an earlier unknown note was not sent", async () => {
    const sendAgentDm = vi.fn()
      .mockResolvedValueOnce({ status: "unknown", reason: "receipt lost" })
      .mockResolvedValueOnce({ status: "refused", reason: "retry disconnected before dispatch" });
    const { ui } = makeUi({ sendAgentDm });
    expect(await createNexusRoleDriver(ui).sendNote(targetAgent, "n", "k")).toMatchObject({ status: "unknown" });
    expect(sendAgentDm).toHaveBeenCalledTimes(2);
    expect(sendAgentDm.mock.calls[0][0].idempotencyKey).toBe(sendAgentDm.mock.calls[1][0].idempotencyKey);
  });

  it("a retry refused after a thrown first attempt is still unknown", async () => {
    const sendAgentDm = vi.fn()
      .mockRejectedValueOnce(new Error("socket closed"))
      .mockResolvedValueOnce({ status: "refused", reason: "not connected" });
    const { ui } = makeUi({ sendAgentDm });
    const outcome = await createNexusRoleDriver(ui).sendNote(targetAgent, "n", "k");
    expect(outcome).toMatchObject({ status: "unknown" });
    expect(outcome.status === "unknown" && outcome.reason).toMatch(/socket closed; the retry was refused \(not connected\)/);
  });

  it("reads the skill library and the project's jobs", async () => {
    const { ui, invoke } = makeUi();
    invoke.mockImplementation(async (command: string) =>
      command === "session_skills"
        ? { harness: "claude", skills: [{ name: "run", description: "Run it", source: "user" }, { name: "crit", description: "Review", source: "plugin" }] }
        : { companion_ready: true, scheduler: "systemd", candidates: [], loops: [
          { name: "disk-check", kind: "reminder", target: "planner", schedule: "weekly", command: "check" },
          { name: "pr-opened", kind: "watcher", target: null, schedule: null, command: "when a PR opens" },
        ] });
    const driver = createNexusRoleDriver(ui);
    expect(await driver.listSkills!()).toEqual([{ name: "crit", description: "Review", source: "plugin" }, { name: "run", description: "Run it", source: "user" }]);
    expect(await driver.listProjectJobs!("lens", ["planner"])).toEqual([
      { name: "disk-check", kind: "routine", when: "Every week", summary: "", target: "planner" },
      { name: "pr-opened", kind: "notice", when: "Continuous watcher", summary: "", target: null },
    ]);
    expect(invoke).toHaveBeenCalledWith("loops_list", { project: "lens", targets: ["planner"], gatewayUrl: "http://127.0.0.1:7777" });
  });

  it("the launch boot line names the project's skills, and the role's when it has one", () => {
    addRoleSkill("lens", "pm", "board-pm");
    expect(launchBootLine(null)).toBe("Load skills: lens-projects, nexus-bus, lens-commands");
    expect(launchBootLine("lens", "pm")).toBe("Load skills: lens-projects, nexus-bus, lens-commands, role-pm, board-pm");
  });

  it("the launch's first prompt is the boot line, then the operator's own prompt", () => {
    expect(launchFirstPrompt("Load skills: a", "  ")).toBe("Load skills: a");
    expect(launchFirstPrompt("Load skills: a", "Read the plan.")).toBe("Load skills: a\n\nRead the plan.");
    expect(launchFirstPrompt("", "Read the plan.")).toBe("Read the plan.");
    expect(launchFirstPrompt("", null)).toBe("");
  });

  it("wires readAgentConfigLibrary, setProjectMember, and cwd/gateway args on readAgentConfig", async () => {
    const { ui, invoke } = makeUi();
    invoke.mockResolvedValue({ ok: true });
    const driver = createNexusRoleDriver(ui);

    await driver.readAgentConfig!({
      harness: "claude",
      project: "proj-1",
      agentId: "a-prober",
      cwd: "/repo",
      expectedGatewayUrl: GW,
    });
    expect(invoke).toHaveBeenCalledWith("agent_config_read", {
      harness: "claude",
      project: "proj-1",
      agentId: "a-prober",
      cwd: "/repo",
      expectedGatewayUrl: GW,
    });

    await driver.readAgentConfigLibrary!({
      harness: "claude",
      cwd: "/repo",
      project: "proj-1",
      agentId: "a-prober",
      expectedGatewayUrl: GW,
    });
    expect(invoke).toHaveBeenCalledWith("agent_config_library", {
      harness: "claude",
      cwd: "/repo",
      project: "proj-1",
      agentId: "a-prober",
      expectedGatewayUrl: GW,
    });

    await driver.setProjectMember!({
      projectId: "proj-1",
      agentId: "a-prober",
      roleId: "builder",
      setDefaultProject: true,
    });
    expect(invoke).toHaveBeenCalledWith("agent_config_set_project_member", {
      projectId: "proj-1",
      agentId: "a-prober",
      roleId: "builder",
      setDefaultProject: true,
    });

    await driver.readAgentAccessSummary!({
      agentId: "a-prober",
      harness: "claude",
      cwd: "/repo",
      project: "proj-1",
      expectedGatewayUrl: GW,
    });
    expect(invoke).toHaveBeenCalledWith("agent_access_summary", {
      agentId: "a-prober",
      harness: "claude",
      cwd: "/repo",
      project: "proj-1",
      expectedGatewayUrl: GW,
    });

    await driver.setAgentAvatar!(targetAgent, { kind: "identicon", seed: "planner-v2", palette: "amber" });
    expect(invoke).toHaveBeenCalledWith("set_agent_avatar", {
      agentRef: "a-planner",
      avatar: { kind: "identicon", seed: "planner-v2", palette: "amber" },
      expectedGatewayUrl: GW,
    });
    expect(ui.store.refresh).toHaveBeenCalled();
  });

  it("supportsAgentAvatar checks live connected Gateway capability and URL pin", () => {
    const { ui } = makeUi();
    const driver = createNexusRoleDriver(ui);
    expect(driver.supportsAgentAvatar!(GW)).toBe(false);

    snapshot = {
      ...snapshot,
      status: { ...snapshot.status!, agentAvatarAvailable: true },
    };
    expect(driver.supportsAgentAvatar!()).toBe(true);
    expect(driver.supportsAgentAvatar!(GW)).toBe(true);
    expect(driver.supportsAgentAvatar!(`${GW}/`)).toBe(true);
    expect(driver.supportsAgentAvatar!("http://other-gateway:9999")).toBe(false);

    snapshot = {
      ...snapshot,
      status: { ...snapshot.status!, connected: false, agentAvatarAvailable: true },
    };
    expect(driver.supportsAgentAvatar!(GW)).toBe(false);
  });

  it("project-scoped setJobRole writes only per-project membership with three-state fence and never mutates global jobRole", async () => {
    const { ui, invoke } = makeUi();
    invoke.mockResolvedValue({ ok: true });
    const driver = createNexusRoleDriver(ui);

    // Absent membership -> assigned role in proj-a
    await driver.setJobRole(targetAgent, "reviewer", {
      expected: "pm",
      projectId: "proj-a",
      expectedMemberPresent: false,
    });
    expect(ui.setAgentJobRole).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("agent_config_set_project_member", {
      projectId: "proj-a",
      agentId: "a-planner",
      roleId: "reviewer",
      expectedMemberPresent: false,
    });

    // Present membership -> explicitly cleared (null) in proj-a
    invoke.mockClear();
    await driver.setJobRole(targetAgent, null, {
      expected: "reviewer",
      projectId: "proj-a",
      expectedMemberPresent: true,
    });
    expect(ui.setAgentJobRole).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("agent_config_set_project_member", {
      projectId: "proj-a",
      agentId: "a-planner",
      roleId: null,
      expectedMemberPresent: true,
      expectedRoleId: "reviewer",
    });

    // Stale conflict maps cleanly to RoleChangedElsewhereError
    invoke.mockRejectedValueOnce(new Error("a-planner's role in project proj-a was changed elsewhere; nothing was written."));
    await expect(
      driver.setJobRole(targetAgent, "pm", {
        expected: null,
        projectId: "proj-a",
        expectedMemberPresent: true,
      }),
    ).rejects.toBeInstanceOf(RoleChangedElsewhereError);
  });
});
