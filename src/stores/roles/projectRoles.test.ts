// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_BASE_SKILLS,
  PROJECT_ROLES_MIGRATED_KEY,
  PROJECT_ROLES_STORAGE_KEY,
  addBaseSkill,
  addRoleJob,
  addRoleSkill,
  createRoleJob,
  flushProjectRolesSavesForTest,
  hydrateProjectRoles,
  readGlobalRoleDefaultsCache,
  readProjectRoles,
  registerProjectRolesPersistence,
  removeBaseSkill,
  removeRoleHubGrant,
  removeRoleJob,
  removeRoleMcpServer,
  removeRoleSkill,
  resetProjectRolesStoreForTest,
  setRoleHubGrant,
  setRoleJobRun,
  setRoleMcpServer,
} from "./projectRoles";
import { BASE_SKILL, bootLine, planRoleSwitch, roleSkillFile, skillsLoadedFor } from "./roleLoads";
import {
  registerRoleAgentDriver,
  readRoleAgentDriver,
  resetRoleAgentDriverForTest,
  RoleChangedElsewhereError,
  switchAgentRole,
  type RoleAgentDriver,
} from "./roleAgentDriver";
import { diffHunks, lineDiff } from "./lineDiff";

const P = "proj-1";

describe("project roles store", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetProjectRolesStoreForTest();
    resetRoleAgentDriverForTest();
  });
  afterEach(() => {
    window.localStorage.clear();
    resetProjectRolesStoreForTest();
  });

  it("starts with the default always-preloaded skills and no role setup", () => {
    const state = readProjectRoles(P);
    expect(state.baseSkills).toEqual(DEFAULT_BASE_SKILLS);
    expect(state.roles).toEqual({});
    expect(readProjectRoles(P)).toBe(state);
  });

  it("keeps skills per project and per role, keyed by role id", () => {
    addBaseSkill(P, "crit");
    removeBaseSkill(P, "nexus-bus");
    addRoleSkill(P, "pm", "board-pm");
    addRoleSkill(P, "pm", "board-pm");
    addRoleSkill("other", "pm", "run");
    expect(readProjectRoles(P).baseSkills).toEqual(["lens-commands", "crit"]);
    expect(readProjectRoles(P).roles.pm.skills).toEqual(["board-pm"]);
    expect(readProjectRoles("other").roles.pm.skills).toEqual(["run"]);
    removeRoleSkill(P, "pm", "board-pm");
    expect(readProjectRoles(P).roles.pm.skills).toEqual([]);
    const stored = JSON.parse(window.localStorage.getItem(PROJECT_ROLES_STORAGE_KEY)!);
    expect(Object.keys(stored).sort()).toEqual(["other", P]);
  });

  it("role jobs default to each agent; one agent is a per-job setting; removing keeps the job", () => {
    const job = createRoleJob(P, "pm", { name: "Check reviews", kind: "routine", when: "every hour" }, "PM");
    expect(job.name).toBe("check-reviews");
    expect(readProjectRoles(P).roles.pm.jobs).toEqual([{ name: "check-reviews", run: "each" }]);
    setRoleJobRun(P, "pm", "check-reviews", "one");
    expect(readProjectRoles(P).roles.pm.jobs[0].run).toBe("one");
    addRoleJob(P, "reviewer", "check-reviews");
    expect(readProjectRoles(P).roles.reviewer.jobs[0].run).toBe("each");
    removeRoleJob(P, "pm", "check-reviews");
    expect(readProjectRoles(P).roles.pm.jobs).toEqual([]);
    expect(readProjectRoles(P).jobs.map((j) => j.name)).toEqual(["check-reviews"]);
    expect(() => createRoleJob(P, "pm", { name: "x", kind: "notice", when: " " })).toThrow(/trigger/);
  });

  it("supports MCP servers and Hub grants on role bundles while refusing reserved nexus-bus", () => {
    setRoleMcpServer(P, "builder-backend", "docs", {
      enabled: true,
      spec: { type: "http", url: "http://127.0.0.1:4199" },
    });
    setRoleHubGrant(P, "builder-backend", "playwright", "allow");
    expect(readProjectRoles(P).roles["builder-backend"].mcpServers?.docs?.enabled).toBe(true);
    expect(readProjectRoles(P).roles["builder-backend"].hubGrants?.playwright).toBe("allow");

    expect(() =>
      setRoleMcpServer(P, "builder-backend", "nexus-bus", {
        enabled: true,
        spec: { type: "stdio", command: "/bin/false" },
      }),
    ).toThrow(/nexus-bus/);

    removeRoleMcpServer(P, "builder-backend", "docs");
    removeRoleHubGrant(P, "builder-backend", "playwright");
    expect(readProjectRoles(P).roles["builder-backend"].mcpServers).toBeUndefined();
    expect(readProjectRoles(P).roles["builder-backend"].hubGrants).toBeUndefined();
  });

  it("imports legacy localStorage once on hydrate and persists mutations durably", async () => {
    window.localStorage.setItem(
      PROJECT_ROLES_STORAGE_KEY,
      JSON.stringify({
        [P]: {
          baseSkills: ["nexus-bus", "lens-commands", "legacy"],
          roles: { pm: { skills: ["board-pm"], jobs: [] } },
          jobs: [],
          changes: [],
        },
      }),
    );

    const readMock = vi.fn().mockResolvedValue({
      exists: false,
      revision: 0,
      baseSkills: [...DEFAULT_BASE_SKILLS],
      roles: {},
      jobs: [],
      changes: [],
      globalDefaults: {
        pm: { skills: ["global-pm"], jobs: [], hubGrants: { memory: "allow" } },
      },
    });
    const importMock = vi.fn().mockImplementation(async (_pid, state) => ({
      exists: true,
      revision: 1,
      baseSkills: state.baseSkills,
      roles: state.roles,
      jobs: state.jobs,
      changes: state.changes,
      globalDefaults: {
        pm: { skills: ["global-pm"], jobs: [], hubGrants: { memory: "allow" } },
      },
    }));
    const saveMock = vi.fn().mockImplementation(async (_pid, state, expectedRev) => ({
      exists: true,
      revision: (expectedRev ?? 0) + 1,
      baseSkills: state.baseSkills,
      roles: state.roles,
      jobs: state.jobs,
      changes: state.changes,
    }));

    registerProjectRolesPersistence({ read: readMock, save: saveMock, importLegacy: importMock });
    const hydrated = await hydrateProjectRoles(P);
    expect(importMock).toHaveBeenCalledTimes(1);
    expect(hydrated.baseSkills).toEqual(["nexus-bus", "lens-commands", "legacy"]);
    expect(hydrated.roles.pm.skills).toEqual(["board-pm"]);
    expect(readGlobalRoleDefaultsCache().pm?.hubGrants?.memory).toBe("allow");
    expect(JSON.parse(window.localStorage.getItem(PROJECT_ROLES_MIGRATED_KEY)!)).toContain(P);

    // Subsequent mutations flush durably with tracked revision.
    setRoleHubGrant(P, "pm", "playwright", "allow");
    await flushProjectRolesSavesForTest(P);
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(saveMock.mock.calls[0][2]).toBe(1);
    expect(saveMock.mock.calls[0][1].roles.pm.hubGrants).toEqual({ playwright: "allow" });
  });
});

describe("boot line and role switch plan", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetProjectRolesStoreForTest();
  });

  it("an agent with no role loads the base skill and the project's preloads only", () => {
    const state = readProjectRoles(P);
    expect(skillsLoadedFor(state, null)).toEqual([BASE_SKILL, "nexus-bus", "lens-commands"]);
    expect(bootLine(state, null)).toBe("Load skills: lens-projects, nexus-bus, lens-commands");
  });

  it("the boot line is one Load skills: line naming the role file and its skills, no prompt text", () => {
    addRoleSkill(P, "pm", "board-pm");
    addRoleSkill(P, "pm", "lens-commands");
    const line = bootLine(readProjectRoles(P), "pm");
    expect(line).toBe("Load skills: lens-projects, nexus-bus, lens-commands, role-pm, board-pm");
    expect(line.split("\n")).toHaveLength(1);
    expect(roleSkillFile("pm")).toBe("role-pm");
  });

  it("switching swaps only preloaded skills and role jobs; own jobs stay", () => {
    addRoleSkill(P, "pm", "board-pm");
    addRoleSkill(P, "pm", "run");
    addRoleSkill(P, "reviewer", "run");
    addRoleSkill(P, "reviewer", "code-review");
    addRoleJob(P, "pm", "check-reviews");
    addRoleJob(P, "pm", "shared-job");
    addRoleJob(P, "reviewer", "shared-job");
    addRoleJob(P, "reviewer", "review-requested");
    const plan = planRoleSwitch({
      state: readProjectRoles(P),
      fromRoleId: "pm",
      toRoleId: "reviewer",
      toLabel: "Reviewer",
      ownJobs: ["recorder-disk-check", "shared-job"],
    });
    expect(plan.unload).toEqual(["role-pm", "board-pm"]);
    expect(plan.load).toEqual(["role-reviewer", "code-review"]);
    expect(plan.keep).toEqual(["lens-projects", "nexus-bus", "lens-commands", "run"]);
    expect(plan.detach.map((j) => j.name)).toEqual(["check-reviews"]);
    expect(plan.attach.map((j) => j.name)).toEqual(["review-requested"]);
    expect(plan.keepJobs.map((j) => j.name)).toEqual(["shared-job"]);
    expect(plan.ownJobs).toEqual(["recorder-disk-check"]);
    expect(plan.note).toBe(
      "You're now Reviewer. Load skills: lens-projects, nexus-bus, lens-commands, role-reviewer, run, code-review",
    );
  });
});

describe("switchAgentRole", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetProjectRolesStoreForTest();
    resetRoleAgentDriverForTest();
  });

  const GW = "http://127.0.0.1:7777";
  const agent = { agentId: "a1", name: "quartz", gatewayUrl: GW };

  function driver(overrides: Partial<RoleAgentDriver> = {}) {
    const setJobRole = vi.fn(async () => undefined);
    const sendNote = vi.fn(async () => ({ status: "accepted" as const }));
    return { setJobRole, sendNote, ...overrides } as RoleAgentDriver & {
      setJobRole: ReturnType<typeof vi.fn>;
      sendNote: ReturnType<typeof vi.fn>;
    };
  }

  const base = {
    projectId: P, agent, fromRaw: "builder-ui", from: { id: "builder-ui", label: "Builder UI" },
    to: { id: "reviewer", label: "Reviewer" }, by: "Owner",
  };

  it("sets the role fenced on what was shown, sends exactly one note on the same identity, records it", async () => {
    const d = driver();
    const result = await switchAgentRole({ ...base, driver: d, now: () => 1000 });
    expect(d.setJobRole).toHaveBeenCalledExactlyOnceWith(agent, "reviewer", { expected: "builder-ui" });
    expect(d.sendNote).toHaveBeenCalledTimes(1);
    expect(d.sendNote.mock.calls[0][0]).toEqual(agent);
    expect(d.sendNote.mock.calls[0][1]).toMatch(/^You're now Reviewer\. Load skills: /);
    expect(result.note).toBe("accepted");
    expect(result.warning).toBeNull();
    expect(result.change).toMatchObject({ fromLabel: "Builder UI", toLabel: "Reviewer", by: "Owner", at: 1000, noteStatus: "accepted" });
    expect(readProjectRoles(P).changes).toHaveLength(1);
  });

  it("a refused note puts the old role back, fenced on the value just written", async () => {
    const d = driver({ sendNote: vi.fn(async () => ({ status: "refused" as const, reason: "agent gone" })) });
    await expect(switchAgentRole({ ...base, fromRaw: "PM", from: { id: "pm", label: "PM" }, to: null, driver: d }))
      .rejects.toThrow(/refused, so quill keeps its old role\. agent gone/);
    expect(d.setJobRole.mock.calls).toEqual([
      [agent, null, { expected: "PM" }],
      [agent, "PM", { expected: null }],
    ]);
    expect(readProjectRoles(P).changes).toHaveLength(0);
  });

  it("a refusal never overwrites a role changed elsewhere meanwhile", async () => {
    const setJobRole = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new RoleChangedElsewhereError("changed"));
    const d = driver({ setJobRole, sendNote: vi.fn(async () => ({ status: "refused" as const, reason: "no" })) });
    await expect(switchAgentRole({ ...base, driver: d })).rejects.toThrow(/changed again meanwhile, so it was left as it is now/);
  });

  it("an unknown or failed delivery is not undone: the change is recorded as unconfirmed and the operator is told", async () => {
    for (const sendNote of [
      vi.fn(async () => ({ status: "unknown" as const, reason: "no receipt" })),
      vi.fn(async () => { throw new Error("socket closed"); }),
    ]) {
      resetProjectRolesStoreForTest();
      const d = driver({ sendNote });
      const result = await switchAgentRole({ ...base, driver: d });
      expect(d.setJobRole).toHaveBeenCalledTimes(1);
      expect(result.note).toBe("unknown");
      expect(result.warning).toMatch(/could not confirm the note .* It may have arrived/);
      expect(readProjectRoles(P).changes[0].noteStatus).toBe("unknown");
    }
  });

  it("an agent with no Gateway on its link is refused before anything is written", async () => {
    const d = driver();
    await expect(switchAgentRole({ ...base, agent: { ...agent, gatewayUrl: "" }, driver: d })).rejects.toThrow(/no Gateway/);
    expect(d.setJobRole).not.toHaveBeenCalled();
  });

  it("the driver seat holds one registered runtime", () => {
    const d = driver();
    const off = registerRoleAgentDriver(d);
    expect(readRoleAgentDriver()).toBe(d);
    off();
    expect(readRoleAgentDriver()).toBeNull();
  });
});

describe("lineDiff", () => {
  it("marks removed and added lines", () => {
    const lines = lineDiff("a\nb\nc", "a\nB\nc\nd");
    expect(lines).toEqual([
      { kind: "same", text: "a" },
      { kind: "del", text: "b" },
      { kind: "add", text: "B" },
      { kind: "same", text: "c" },
      { kind: "add", text: "d" },
    ]);
    expect(diffHunks(lineDiff("1\n2\n3\n4\n5\n6\n7", "1\n2\n3\n4\n5\n6\nX"), 1).map((l) => l.text)).toEqual(["6", "7", "X"]);
  });
});
