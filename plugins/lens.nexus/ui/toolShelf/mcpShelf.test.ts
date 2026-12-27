import { expect, it, vi } from "vitest";
import type { RoleAgentConfigLibraryResult, RoleAgentConfigReadResult } from "@/stores/roles";
import type { McpGrantGlobalResponse, McpGrantListResponse } from "../mcpGrantsApi";
import { readMcps, type McpWrites } from "./mcpShelf";
import { nobodyHasIt, whoInWords } from "./whoHas";

const agents = [{ agentId: "a1", name: "Reviewer" }, { agentId: "a2", name: "Writer" }];
const projects = [{ id: "shop", name: "Shop" }, { id: "web", name: "Website" }];
const roles = [{ id: "designer", label: "Designer" }];
const names = {
  project: (id: string) => projects.find((project) => project.id === id)?.name ?? id,
  role: (id: string) => roles.find((role) => role.id === id)?.label ?? id,
  agent: (id: string) => agents.find((agent) => agent.agentId === id)?.name ?? id,
};
const spec = { type: "http", url: "https://sheets.example/mcp", headers: { Authorization: "secret" } };

function read({ scopes = {}, enabled = true, online = true, grants = [] as unknown[], policy = "allow_local", defined = Object.keys(scopes), tools = [{ name: "find_cell" }] as { name: string }[] } = {}) {
  const write = { everyone: vi.fn(async () => {}), agent: vi.fn(async () => {}), ask: vi.fn(async () => {}), scope: vi.fn(async () => {}) } satisfies McpWrites;
  const library = {
    harness: "claude",
    skills: [{ name: "site-review", description: "", source: "user", locked: false, allowedTools: [], requiredMcpServers: ["browser"] }],
    hubProviders: [
      { id: "nexus-bus", label: "Nexus Bus", connected: true, locked: true, tools: [] },
      { id: "browser", label: "Browser", connected: true, locked: false, tools: [{ name: "open_page", description: "Opens a page" }] },
    ],
    customMcpServers: [{ name: "sheets", type: "http", summary: "https://sheets.example", definedInScopes: defined, locked: false, tools }],
  } as unknown as RoleAgentConfigLibraryResult;
  const hub = { revision: 1, defaultPolicy: policy, providers: [{ providerId: "browser", displayName: "Browser", online, enabled, tools: [{ toolId: "open_page", wireName: "x", enabled: true }] }] } as McpGrantGlobalResponse;
  const config = {
    version: 2, multiGroupMode: false, groups: {}, agentGroups: {}, scopes, effective: null,
    agentRoles: { a2: "designer" }, projectMembers: { shop: { a1: { roleId: null } } }, agentDefaultProject: { a1: "shop" },
  } as unknown as RoleAgentConfigReadResult;
  const mcps = readMcps({ hub, grants: { revision: 1, defaultPolicy: policy, grants } as McpGrantListResponse, library, config }, { agents, names, projects, roles }, write);
  const find = (id: string) => mcps.find((mcp) => mcp.id === id)!;
  return { write, browser: find("shared:browser"), bus: find("shared:nexus-bus"), sheets: find("own:sheets") };
}

it("a shared one is for everyone but the agents that were refused, and off counts for all", async () => {
  const { browser, bus, write } = read({ grants: [{ agentId: "a2", target: "browser", effect: "deny" }] });
  expect(whoInWords(browser.who)).toBe("All but Writer");
  expect(browser.who.has.map(({ name }) => name)).toEqual(["Reviewer"]);
  expect(browser.neededBy).toEqual(["site-review"]);
  expect(browser.can[0]).toMatchObject({ name: "Open page", says: "Opens a page", on: true });
  await browser.can[0].turn!(false);
  expect(write.everyone).toHaveBeenCalledWith("browser/open_page", false);
  await browser.who.only[0].drop!();
  expect(write.agent).toHaveBeenCalledWith("a2", "browser", null);
  expect(bus.who.fixed).toBeTruthy();

  const off = read({ enabled: false, grants: [{ agentId: "a2", target: "browser", effect: "allow" }] }).browser.who;
  expect(nobodyHasIt(off)).toBe(true);
  expect(off.others).toEqual([]);
});

it("the last place counts most, and a place without the address does not have it", () => {
  const { sheets } = read({ scopes: { defaults: { mcpServers: { sheets: { enabled: true, spec } } }, "role:designer": { mcpServers: { sheets: { enabled: false } } } } });
  expect(whoInWords(sheets.who)).toBe("All but Role: Designer");
  expect(sheets.who.has.map(({ name }) => name)).toEqual(["Reviewer"]);
  const lone = read({ scopes: { "agent:a2": { mcpServers: { sheets: { enabled: true, spec } } }, "project:shop": { mcpServers: { sheets: { enabled: true } } } }, defined: ["agent:a2"] }).sheets;
  expect(lone.who.has.map(({ name }) => name)).toEqual(["Writer"]);
});

it("writes the address along only where it is not known, and never drops the only one", async () => {
  const { sheets, write } = read({ scopes: { "agent:a2": { mcpServers: { sheets: { enabled: true, spec } } } } });
  expect(sheets.who.only[0].drop).toBeUndefined();
  await sheets.who.others.find(({ id }) => id === "project:web")!.add();
  expect(write.scope).toHaveBeenLastCalledWith("project:web", "sheets", { enabled: true, spec });
  const everyone = read({ scopes: { defaults: { mcpServers: { sheets: { enabled: true, spec } } } } });
  await everyone.sheets.who.others.find(({ id }) => id === "agent:a1")!.add();
  expect(everyone.write.scope).toHaveBeenLastCalledWith("agent:a1", "sheets", { enabled: false });
});

it("says only what is known about its state, and shows no part of its key", () => {
  const { sheets } = read({ scopes: { defaults: { mcpServers: { sheets: { enabled: true, spec } } } }, tools: [] });
  expect(sheets.state).toBe("silent");
  expect(JSON.stringify(sheets)).not.toContain("secret");
});

it("one that a project's roles define is changed there", () => {
  const { sheets } = read({ defined: ["project:shop/role:designer"] });
  expect(sheets.who.only[0]).toMatchObject({ on: true, place: { kind: "role", name: "Designer", says: "Only in Shop." } });
  expect(sheets.who.only[0].turn).toBeUndefined();
  expect(sheets.who.turnAll).toBeUndefined();
  expect(sheets.remove).toBeUndefined();
});
