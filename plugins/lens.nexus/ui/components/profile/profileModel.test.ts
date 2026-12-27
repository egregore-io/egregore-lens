import { describe, expect, it } from "vitest";
import type { AccountView } from "../../nexusManagerApi";
import type { GrantsView, ServerView, SkillView } from "../../agentProfileModel";
import {
  NO_FILTER,
  catalogId,
  filterSkills,
  filterTools,
  memberships,
  profileTab,
  skillCards,
  skillTargets,
  skillsUsing,
  toolCards,
  type Membership,
  type ProjectSkills,
} from "./profileModel";
import type { ProjectSkill } from "./skillScopes";
import { loginView } from "./profileSession";

const tool = (name: string, over: object = {}) => ({ name, allowed: true, globalEnabled: true, canGrantForAgent: true, ...over });
const server = (over: Partial<ServerView>): ServerView => ({
  name: "graph", kind: "hub", locked: false, on: true, tools: [], offTools: new Set(), hasAgentOverride: false, overriddenTools: new Set(),
  globalEnabled: true, blockedBy: null, canGrantForAgent: true, requiredBy: [], summary: "", ...over,
});
const skill = (over: Partial<SkillView>): SkillView => ({
  name: "review", description: "", source: "user", locked: false, on: false, tools: [], needs: [], missing: [], ...over,
});
const lens: Membership = { projectId: "p1", name: "Lens", roleId: "designer", joinedAt: null, current: true };
const nexus: Membership = { projectId: "p2", name: "Nexus", roleId: "reviewer", joinedAt: null, current: false };
const item = (over: Partial<ProjectSkill>): ProjectSkill => ({ name: "review", on: true, source: "member", effective: true, note: null, ...over });
const project = (membership: Membership, items: ProjectSkill[], requirements: ProjectSkills["requirements"] = null): ProjectSkills => ({
  membership, items, requirements, failed: false,
  find: (name) => items.find((i) => i.name === name) ?? item({ name, on: false, source: null, effective: false }),
});
const roleLabel = (m: Membership) => (m.projectId === "p1" ? "Designer" : "Reviewer");
const view = (over: Partial<GrantsView>): GrantsView => ({ skills: [], servers: [], warnings: 0, ...over });

describe("profile routes", () => {
  it("opens Overview unless a real tab or item is asked for", () => {
    expect([profileTab("tools"), profileTab("brief"), profileTab(undefined)]).toEqual(["tools", "overview", "overview"]);
    expect([catalogId("tool:graph/query"), catalogId("graph"), catalogId(3)]).toEqual(["tool:graph/query", null, null]);
  });
});

describe("memberships", () => {
  it("lists only this agent's projects, the current one first, and never invents a project name", () => {
    const config = {
      projectMembers: { p2: { a: { roleId: "reviewer" } }, p1: { a: { roleId: null }, b: { roleId: "pm" } }, p3: { b: { roleId: "pm" } }, p4: { a: { roleId: null } } },
      agentDefaultProject: { a: "p2" },
    } as never;
    expect(memberships(config, "a", [{ id: "p1", name: "Lens" }, { id: "p2", name: "Nexus" }], null).map((m) => [m.projectId, m.name, m.roleId, m.current]))
      .toEqual([["p2", "Nexus", "reviewer", true], ["p1", "Lens", null, false], ["p4", null, null, false]]);
  });
});

describe("skill assignments", () => {
  const projects = [
    project(lens, [item({}), item({ name: "role-designer", source: "role" })]),
    project(nexus, [item({ on: false, source: null, note: "follows-agent" })]),
  ];

  it("keeps each source apart, and does not count an agent-wide skill as a project's", () => {
    const [card] = skillCards(view({ skills: [skill({ on: true })] }), projects, roleLabel, true);
    expect(card.assignments.map((a) => [a.label, a.on])).toEqual([["Agent-wide", true], ["Lens · Designer", true], ["Nexus · Reviewer", false]]);
  });

  it("includes a skill only a project assigns, so both tabs agree", () => {
    const cards = skillCards(view({ skills: [skill({})] }), projects, roleLabel, true);
    expect(cards.map((c) => [c.skill.name, c.state])).toEqual([["review", "assigned"], ["role-designer", "assigned"]]);
  });

  it("says Needs access when an assigned skill's tool is not allowed, and finds it by project or tool", () => {
    const cards = skillCards(view({ skills: [skill({ needs: ["graph"] })], servers: [server({ on: false })] }), projects.slice(0, 1), roleLabel, true);
    expect(cards[0].state).toBe("needs-access");
    expect(filterSkills(cards, { ...NO_FILTER, query: "designer" })).toHaveLength(2);
    expect(filterSkills(cards, { ...NO_FILTER, query: "graph" })).toHaveLength(1);
    expect(filterSkills(cards, { ...NO_FILTER, scope: "agent" })).toHaveLength(0);
  });
});

describe("what a skill asks for", () => {
  const graph = server({ tools: [tool("query"), tool("delete", { allowed: false })] });
  const cards = (over: Partial<SkillView>, servers: ServerView[], hubKnown = true) =>
    skillCards(view({ skills: [skill({ on: true, ...over })], servers }), [], roleLabel, hubKnown);
  const need = (over: Partial<SkillView>, servers: ServerView[], hubKnown = true) => {
    const [card] = cards(over, servers, hubKnown);
    return [card.state, card.needs.map((n) => [n.target, n.state])];
  };

  it("reads exact tools from allowed-tools by the backend's rule", () => {
    expect(skillTargets({ needs: ["files", "nexus-bus"], tools: ["Bash", "mcp__graph__delete", "mcp__my_server__a_tool", "mcp__maps__*"] }))
      .toEqual([{ server: "files", tool: null }, { server: "graph", tool: "delete" }, { server: "my_server", tool: "a_tool" }, { server: "maps", tool: null }]);
  });

  it("needs access when its own tool is denied, even though the server is allowed", () => {
    expect(need({ tools: ["mcp__graph__delete"] }, [graph])).toEqual(["needs-access", [["graph/delete", "not-granted"]]]);
    expect(need({ tools: ["mcp__graph__query"] }, [graph])).toEqual(["assigned", [["graph/query", "allowed"]]]);
  });

  it("is satisfied by its own tool when only that tool is granted", () => {
    expect(need({ tools: ["mcp__graph__query"] }, [server({ ...graph, on: false })])[0]).toBe("assigned");
  });

  it("tells a tool that does not exist from one the Hub has not reported", () => {
    expect(need({ tools: ["mcp__graph__gone"] }, [graph])).toEqual(["needs-access", [["graph/gone", "missing"]]]);
    expect(need({ tools: ["mcp__other__x"] }, [graph])).toEqual(["needs-access", [["other/x", "missing"]]]);
    expect(need({ tools: ["mcp__graph__gone"] }, [graph], false)).toEqual(["access-unknown", [["graph/gone", "unknown"]]]);
    expect(need({ tools: ["mcp__other__x"] }, [graph], false)).toEqual(["access-unknown", [["other/x", "unknown"]]]);
  });

  it("uses a custom server's one switch for each of its tools", () => {
    const local = server({ name: "local", kind: "stdio", on: false });
    expect(need({ tools: ["mcp__local__run"] }, [local])).toEqual(["needs-access", [["local/run", "not-granted"]]]);
    expect(need({ tools: ["mcp__local__run"] }, [{ ...local, on: true, tools: [tool("other")] }], false)[1]).toEqual([["local/run", "missing"]]);
  });

  it("adds targets a project's requirements name, and finds a tool's users by exact tool", () => {
    const requirements = { agentId: "a", requirements: [{ target: "graph/delete", providerId: "graph", toolId: "delete", sources: [{ kind: "skill" as const, id: "review", label: "review" }] }] };
    const v = view({ skills: [skill({})], servers: [graph] });
    const found = skillCards(v, [project(lens, [item({})], requirements)], roleLabel, true);
    expect(found[0].needs.map((n) => n.target)).toEqual(["graph/delete"]);
    const [query, remove] = toolCards(v, true);
    expect([skillsUsing(query, found).length, skillsUsing(remove, found).length]).toEqual([0, 1]);
  });
});

describe("tool access", () => {
  const servers = [server({
    summary: "Graph queries",
    tools: [
      tool("query"),
      tool("write", { allowed: false }),
      tool("drop", { allowed: false, globalEnabled: false, blockedBy: "global_tool", canGrantForAgent: false }),
      tool("merge", { allowed: false, blockedBy: "agent_provider", canGrantForAgent: false }),
    ],
  })];

  it("shows what the Hub answered for each tool", () => {
    expect(toolCards(view({ servers }), true).map((c) => [c.wire, c.state])).toEqual([
      ["graph/query", "allowed"], ["graph/write", "not-granted"], ["graph/drop", "disabled"], ["graph/merge", "blocked"],
    ]);
  });

  it("claims nothing while the Hub has not answered", () => {
    expect(new Set(toolCards(view({ servers }), false).map((c) => c.state))).toEqual(new Set(["unknown"]));
  });

  it("searches display and wire names, and Granted only keeps allowed tools", () => {
    const cards = toolCards(view({ servers: [server({ tools: [tool("take_screenshot"), tool("query", { allowed: false })] })] }), true);
    expect(filterTools(cards, { ...NO_FILTER, query: "take screenshot" })).toHaveLength(1);
    expect(filterTools(cards, { ...NO_FILTER, query: "graph/take_s" })).toHaveLength(1);
    expect(filterTools(cards, { ...NO_FILTER, onlyOn: true }).map((c) => c.wire)).toEqual(["graph/take_screenshot"]);
  });
});

describe("login", () => {
  const account = (label: string, expectedHandle: string | null) => ({ id: label, harness: "codex", label, expectedHandle }) as AccountView;
  const work = account("Work", "team@example.org");
  const own = account("Personal", "me@example.org");

  it("never fills an unknown login from the configured account", () => {
    expect(loginView(null, [work], work)).toEqual({ running: null, configured: "Work · team@example.org", mismatch: false });
  });

  it("shows both when they differ, and only warns when both are known", () => {
    expect(loginView("me@example.org", [work, own], work)).toEqual({
      running: "Personal · me@example.org", configured: "Work · team@example.org", mismatch: true,
    });
    expect(loginView("TEAM@example.org", [work], work).mismatch).toBe(false);
    expect(loginView("me@example.org", null, account("Work", null)).mismatch).toBe(false);
  });
});
