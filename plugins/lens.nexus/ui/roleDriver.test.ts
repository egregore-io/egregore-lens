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
    members: [{ name: "triage", agentId: "a-triage", jobRole }],
  } as unknown as NexusSnapshot;
}
setSnapshot(GW);
const targetAgent = { agentId: "a-triage", name: "x", gatewayUrl: GW };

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
    expect(ui.setAgentJobRole).toHaveBeenCalledWith("a-triage", "reviewer", GW);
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
      agentId: "a-triage", name: "triage", message: "You're now PM. Load skills: a", idempotencyKey: "k1", gatewayUrl: GW,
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
          { name: "disk-check", kind: "reminder", target: "triage", schedule: "weekly", command: "check" },
          { name: "pr-opened", kind: "watcher", target: null, schedule: null, command: "when a PR opens" },
        ] });
    const driver = createNexusRoleDriver(ui);
    expect(await driver.listSkills!()).toEqual([{ name: "crit", description: "Review" }, { name: "run", description: "Run it" }]);
    expect(await driver.listProjectJobs!("lens", ["triage"])).toEqual([
      { name: "disk-check", kind: "routine", when: "Every week", summary: "", target: "triage" },
      { name: "pr-opened", kind: "notice", when: "Continuous watcher", summary: "", target: null },
    ]);
    expect(invoke).toHaveBeenCalledWith("loops_list", { project: "lens", targets: ["triage"], gatewayUrl: "http://127.0.0.1:7777" });
  });

  it("the launch boot line names the project's skills, and the role's when it has one", () => {
    addRoleSkill("lens", "pm", "board-pm");
    expect(launchBootLine(null)).toBe("Load skills: lens-projects, nexus-bus, lens-commands");
    expect(launchBootLine("lens", "pm")).toBe("Load skills: lens-projects, nexus-bus, lens-commands, role-pm, board-pm");
  });

  it("the launch's first prompt is the boot line, then the operator's own prompt", () => {
    expect(launchFirstPrompt("Load skills: a", "  ")).toBe("Load skills: a");
    expect(launchFirstPrompt("Load skills: a", "Read the plan.")).toBe("Load skills: a\n\nRead the plan.");
  });
});
