// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetProjectRolesStoreForTest, addRoleSkill } from "@/stores/roles";
import type { NexusSnapshot } from "./store";
import { createNexusRoleDriver, launchBootLine, type RoleDriverUi } from "./roleDriver";

const snapshot = {
  status: { configured: true, connected: true, gatewayUrl: "http://127.0.0.1:7777" },
  members: [{ name: "trisha", agentId: "a-trisha" }],
} as unknown as NexusSnapshot;

function makeUi(overrides: Partial<RoleDriverUi> = {}) {
  const invoke = vi.fn();
  const ui: RoleDriverUi = {
    store: { getSnapshot: () => snapshot },
    ctx: { backend: { invoke } },
    setAgentJobRole: vi.fn(async () => undefined),
    sendAgentDm: vi.fn(async () => ({ status: "accepted", messageId: "m1" })),
    ...overrides,
  };
  return { ui, invoke };
}

afterEach(() => resetProjectRolesStoreForTest());

describe("Nexus role driver", () => {
  it("sets the Lens job role on the current Gateway, never an auth role", async () => {
    const { ui } = makeUi();
    await createNexusRoleDriver(ui).setJobRole({ agentId: "a-trisha", name: "trisha" }, "reviewer");
    expect(ui.setAgentJobRole).toHaveBeenCalledWith("a-trisha", "reviewer", "http://127.0.0.1:7777");
  });

  it("sends the note as one operator DM with the idempotency key", async () => {
    const { ui } = makeUi();
    await createNexusRoleDriver(ui).sendNote({ agentId: "a-trisha", name: "x" }, "You're now PM. Load skills: a", "k1");
    expect(ui.sendAgentDm).toHaveBeenCalledExactlyOnceWith({
      agentId: "a-trisha", name: "trisha", message: "You're now PM. Load skills: a", idempotencyKey: "k1",
      gatewayUrl: "http://127.0.0.1:7777",
    });
  });

  it("a refused note throws; an unknown answer is retried once with the same key", async () => {
    const refused = makeUi({ sendAgentDm: vi.fn(async () => ({ status: "refused", reason: "agent gone" })) });
    await expect(createNexusRoleDriver(refused.ui).sendNote({ agentId: "a", name: "a" }, "n", "k")).rejects.toThrow("agent gone");
    const unknown = vi.fn()
      .mockResolvedValueOnce({ status: "unknown" })
      .mockResolvedValueOnce({ status: "accepted", messageId: "m" });
    const retry = makeUi({ sendAgentDm: unknown });
    await createNexusRoleDriver(retry.ui).sendNote({ agentId: "a", name: "a" }, "n", "k");
    expect(unknown).toHaveBeenCalledTimes(2);
    expect(unknown.mock.calls[0][0].idempotencyKey).toBe(unknown.mock.calls[1][0].idempotencyKey);
  });

  it("reads the skill library and the project's jobs", async () => {
    const { ui, invoke } = makeUi();
    invoke.mockImplementation(async (command: string) =>
      command === "session_skills"
        ? { harness: "claude", skills: [{ name: "run", description: "Run it", source: "user" }, { name: "crit", description: "Review", source: "plugin" }] }
        : { companion_ready: true, scheduler: "systemd", candidates: [], loops: [
          { name: "disk-check", kind: "reminder", target: "trisha", schedule: "weekly", command: "check" },
          { name: "pr-opened", kind: "watcher", target: null, schedule: null, command: "when a PR opens" },
        ] });
    const driver = createNexusRoleDriver(ui);
    expect(await driver.listSkills!()).toEqual([{ name: "crit", description: "Review" }, { name: "run", description: "Run it" }]);
    expect(await driver.listProjectJobs!("lens", ["trisha"])).toEqual([
      { name: "disk-check", kind: "routine", when: "Every week", summary: "", target: "trisha" },
      { name: "pr-opened", kind: "notice", when: "when a PR opens", summary: "", target: null },
    ]);
    expect(invoke).toHaveBeenCalledWith("loops_list", { project: "lens", targets: ["trisha"], gatewayUrl: "http://127.0.0.1:7777" });
  });

  it("the launch boot line names the project's skills, and the role's when it has one", () => {
    addRoleSkill("lens", "pm", "board-pm");
    expect(launchBootLine(null)).toBe("Load skills: lens-projects, nexus-bus, lens-commands");
    expect(launchBootLine("lens", "pm")).toBe("Load skills: lens-projects, nexus-bus, lens-commands, role-pm, board-pm");
  });
});
