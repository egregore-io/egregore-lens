// Read from the real store's answers (see test_skill_assignment_reads.py), so
// the default project a read without one falls back to is really mixed in.
import { beforeEach, describe, expect, it } from "vitest";
import { resetProjectRolesStoreForTest, type RoleAgentConfigReadResult } from "@/stores/roles";
import fixture from "../../../tests/fixtures/skill_assignments.json";
import { agentWideConfig, agentWideWrite, projectSkill, projectSkillWrite, projectSkills } from "./skillScopes";

const AGENT = fixture.agentId;
const read = (key: "unscoped" | "p1" | "p2") => fixture.reads[key] as unknown as RoleAgentConfigReadResult;
const inProject = (projectId: "p1" | "p2") => ({ config: read(projectId), agentId: AGENT, projectId, roleId: projectId === "p1" ? "designer" : "reviewer" });
const row = (projectId: "p1" | "p2", name: string) => {
  const { on, source, note } = projectSkill(inProject(projectId), name);
  return [on, source, note];
};
beforeEach(() => resetProjectRolesStoreForTest());

describe("skill assignments", () => {
  it("does not call a skill agent-wide because the default project assigns it", () => {
    expect(read("unscoped").effective.provenance.skills?.["project-only"]?.enabled).toBe(true);
    const skills = agentWideConfig(read("unscoped"), AGENT)?.effective.provenance.skills ?? {};
    expect(Object.fromEntries(Object.entries(skills).map(([name, p]) => [name, p.enabled]))).toEqual({
      "agent-wide": true, "off-here": true, "default-on": true, "default-muted": false, "role-muted": false, "role-restored": false,
    });
  });

  it("shows each project's own assignment, and why a row differs from another source", () => {
    expect(row("p1", "project-only")).toEqual([true, "member", null]);
    expect(row("p2", "project-only")).toEqual([false, null, null]);
    expect(row("p1", "agent-wide")).toEqual([false, null, "follows-agent"]);
    expect(row("p1", "off-here")).toEqual([false, "member", "off-here"]);
    expect(row("p2", "off-here")).toEqual([false, null, "follows-agent"]);
    expect(row("p1", "role-owned")).toEqual([true, "role", null]);
    expect(row("p2", "role-owned")).toEqual([false, null, null]);
    expect(row("p1", "role-muted")).toEqual([false, "role", "off-agent-wide"]);
    expect(row("p1", "role-restored")).toEqual([true, "member", null]);
    expect(row("p1", "whole-project")).toEqual([true, "project", null]);
  });

  it("agrees with the store about what the agent gets in each project", () => {
    for (const projectId of ["p1", "p2"] as const)
      for (const [name, stored] of Object.entries(read(projectId).effective.provenance.skills ?? {}))
        expect([projectId, name, projectSkill(inProject(projectId), name).effective]).toEqual([projectId, name, stored.enabled]);
  });

  it("lists every skill the project speaks about, and none that only follows the agent", () => {
    const names = projectSkills(inProject("p1")).map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(["project-only", "whole-project", "role-owned", "off-here"]));
    expect(names).not.toContain("agent-wide");
  });
});

describe("skill writes", () => {
  it.each(fixture.writes)("writes $name to the scope whose switch was used ($next)", ({ name, scope, next, value }) => {
    expect(
      scope.startsWith("agent:")
        ? agentWideWrite(read("unscoped"), AGENT, "skills", name, next)
        : projectSkillWrite(inProject("p1"), name, next),
    ).toEqual(value);
  });
});
