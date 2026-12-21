import { describe, expect, it, vi } from "vitest";
import type { RoleAgentAccessSummaryResult, RoleAgentConfigReadResult } from "@/stores/roles";
import type { AgentToolRequirementsResponse, McpGrantEffectiveResponse } from "./mcpGrantsApi";
import {
  grantsView,
  readAccessSummary,
  readAgentLibrary,
  skillUsers,
  type AgentLibrary,
} from "./agentProfileModel";

const skill = (name: string, source: "nexus" | "plugin" | "user", requiredMcpServers: string[], locked = false) => ({
  name,
  description: "",
  source,
  locked,
  allowedTools: [],
  requiredMcpServers,
});

const library: AgentLibrary = {
  skills: [
    skill("nexus-bus", "nexus", ["nexus-bus"], true),
    skill("impeccable", "plugin", ["chrome-devtools"]),
    skill("mockup-review", "user", ["playwright"]),
  ],
  hubProviders: [
    { id: "nexus-bus", label: "Nexus Bus", connected: true, tools: [{ name: "post" }], locked: true },
    { id: "playwright", label: "playwright", connected: true, locked: false, tools: [{ name: "browser_click", description: "Click" }] },
  ],
  customMcpServers: [
    { name: "chrome-devtools", type: "stdio", definedInScopes: ["defaults"], summary: "npx chrome-devtools-mcp", locked: false },
  ],
};

function config(extra: Partial<RoleAgentConfigReadResult["effective"]> = {}): RoleAgentConfigReadResult {
  return {
    version: 2,
    multiGroupMode: false,
    groups: {},
    agentGroups: {},
    scopes: {},
    effective: {
      harness: "claude",
      cascade: [],
      launchConfig: null,
      provenance: {
        skills: {
          impeccable: { source: "agent:a", enabled: true, overridden: false },
          "mockup-review": { source: "agent:a", enabled: true, overridden: false },
        },
        hubGrants: { playwright: { source: "agent:a", effect: "allow", overridden: false } },
      },
      ...extra,
    },
  };
}

const liveEffectivePlaywrightOn: McpGrantEffectiveResponse = {
  revision: 4,
  agentId: "a",
  agentName: "approver",
  origin: "local",
  defaultPolicy: "deny_all",
  overrides: [],
  providers: [
    {
      providerId: "playwright",
      displayName: "playwright",
      online: true,
      allowed: true,
      effect: "allow",
      reason: "Explicit allow",
      matchedTarget: "playwright",
      isOverride: true,
      globalEnabled: true,
      blockedBy: null,
      canGrantForAgent: true,
      tools: [
        {
          toolId: "browser_click",
          wireName: "playwright__browser_click",
          allowed: true,
          effect: "allow",
          reason: "Allowed via provider",
          matchedTarget: "playwright",
          isOverride: false,
          globalEnabled: true,
          blockedBy: null,
          canGrantForAgent: true,
        },
      ],
    },
  ],
};

describe("grantsView", () => {
  it("uses live Hub effective grants, backend skillWarnings, and read-only tool requirements", () => {
    const reqs: AgentToolRequirementsResponse = {
      agentId: "a",
      requirements: [
        {
          target: "playwright",
          providerId: "playwright",
          sources: [{ kind: "role", id: "qa", label: "QA Engineer" }],
        },
      ],
    };
    const view = grantsView(
      library,
      config({
        skillWarnings: [
          {
            skill: "impeccable",
            server: "chrome-devtools",
            kind: "custom_mcp",
            reason: "not_enabled",
            action: { scope: "agent:a", field: "mcpServers", target: "chrome-devtools", value: { enabled: true } },
          },
          { skill: "mockup-review", server: "figma", kind: "unknown", reason: "not_configured", action: null },
        ],
      }),
      "a",
      liveEffectivePlaywrightOn,
      reqs,
    );
    expect(view.skills.find((s) => s.name === "impeccable")!.missing).toEqual([
      { server: "chrome-devtools", write: { scope: "agent:a", mcpServers: { "chrome-devtools": { enabled: true } } } },
    ]);
    expect(view.skills.find((s) => s.name === "mockup-review")!.missing).toEqual([{ server: "figma", write: null }]);
    expect(view.warnings).toBe(2);
    expect(skillUsers("playwright", view.skills)).toEqual(["mockup-review"]);
    expect(view.servers.find((s) => s.name === "nexus-bus")).toMatchObject({ on: true, locked: true, kind: "nexus", summary: "Nexus Bus" });
    expect(view.servers.find((s) => s.name === "playwright")).toMatchObject({
      on: true,
      globalEnabled: true,
      canGrantForAgent: true,
      requiredBy: [{ kind: "role", id: "qa", label: "QA Engineer" }],
      summary: "",
    });
    expect(view.servers.find((s) => s.name === "chrome-devtools")!.summary).toBe("npx chrome-devtools-mcp");
  });

  it("derives live Hub skill warnings with hubGrantTarget (never agentConfig hubGrants) and locks globally disabled providers", () => {
    const blockedEffective: McpGrantEffectiveResponse = {
      ...liveEffectivePlaywrightOn,
      providers: [
        {
          ...liveEffectivePlaywrightOn.providers[0],
          allowed: false,
          effect: "deny",
          globalEnabled: false,
          blockedBy: "global_provider",
          canGrantForAgent: false,
        },
      ],
    };
    const view = grantsView(library, config(), "a", blockedEffective);
    expect(view.servers.find((s) => s.name === "playwright")).toMatchObject({
      on: false,
      globalEnabled: false,
      blockedBy: "global_provider",
      canGrantForAgent: false,
    });
    expect(view.skills.find((s) => s.name === "mockup-review")!.missing).toEqual([
      {
        server: "playwright",
        write: null,
        hubGrantTarget: "playwright",
        canGrantForAgent: false,
        blockedBy: "global_provider",
      },
    ]);
    expect(view.skills.find((s) => s.name === "impeccable")!.missing).toEqual([
      { server: "chrome-devtools", write: { scope: "agent:a", mcpServers: { "chrome-devtools": { enabled: true } } } },
    ]);
    expect(view.warnings).toBe(2);
  });

  it("does not crash on a partial config read without effective grants (the brief renders it too)", () => {
    const view = grantsView(library, { version: 2, scopes: {} } as unknown as RoleAgentConfigReadResult, "a");
    expect(view.skills.filter((s) => s.on).map((s) => s.name)).toEqual(["nexus-bus"]);
  });
});

describe("readAgentLibrary", () => {
  it("reads agent_config_library and keeps nexus-bus first as Nexus's own", async () => {
    const readAgentConfigLibrary = vi.fn(async () => ({
      harness: "claude",
      skills: [
        { ...skill("crit", "user", []), source: "user" as const },
        { ...skill("nexus-bus", "plugin", [], true), source: "plugin" as const },
      ],
      hubProviders: library.hubProviders,
      customMcpServers: library.customMcpServers,
    }));
    const listSkills = vi.fn(async () => []);
    const lib = await readAgentLibrary({ readAgentConfigLibrary, listSkills }, { harness: "claude", cwd: "/w", agentId: "a" }, null);
    expect(readAgentConfigLibrary).toHaveBeenCalledWith({ harness: "claude", cwd: "/w", agentId: "a" });
    expect(listSkills).not.toHaveBeenCalled();
    expect(lib.skills.map((s) => [s.name, s.source])).toEqual([["nexus-bus", "nexus"], ["crit", "user"]]);
    expect(lib.customMcpServers).toBe(library.customMcpServers);
  });

  it("falls back to session_skills and the config scopes on an older backend", async () => {
    const lib = await readAgentLibrary(
      { listSkills: async () => [{ name: "crit", description: "Review", source: "project", requiredMcpServers: ["github"] }] },
      { harness: "claude" },
      {
        ...config(),
        scopes: { "agent:a": { hubGrants: { "playwright/browser_click": "deny" }, mcpServers: { px: { spec: { type: "http", url: "https://px" } } } } },
      },
    );
    expect(lib.skills.map((s) => [s.name, s.source, s.requiredMcpServers])).toEqual([
      ["nexus-bus", "nexus", ["nexus-bus"]],
      ["crit", "project", ["github"]],
    ]);
    expect(lib.hubProviders.map((h) => [h.id, h.tools.map((t) => t.name)])).toEqual([
      ["nexus-bus", expect.arrayContaining(["post"])],
      ["playwright", ["browser_click"]],
    ]);
    expect(lib.customMcpServers).toEqual([{ name: "px", type: "http", summary: "https://px", definedInScopes: ["agent:a"], locked: false }]);
  });
});

describe("readAccessSummary", () => {
  const summary: RoleAgentAccessSummaryResult = {
    agentId: "a",
    harness: "claude",
    readOnly: true,
    enforcedNotice: "Set by Nexus at launch.",
    folders: [{ path: "/w", label: "Session folder", mode: "rw", kind: "session_workdir", source: "nexus", locked: true }],
    permissions: { mode: "bypassPermissions", modeLabel: "Bypass permissions", network: "unreported", autoApprove: false, source: "nexus_harness" },
    bridgeHooks: [{ name: "Stop", source: "nexus", locked: true }],
    capabilities: { readOnlyFolders: true, customFolders: false, networkRules: false, permissionModeEdit: false, autoApproveToggle: false },
  };

  it("maps agent_access_summary, read-only, with unreported network as not available", async () => {
    const readAgentAccessSummary = vi.fn(async () => summary);
    const access = await readAccessSummary({ readAgentAccessSummary }, { agentId: "a", harness: "claude", cwd: "/w" }, { cwd: "/w" });
    expect(readAgentAccessSummary).toHaveBeenCalledWith({ agentId: "a", harness: "claude", cwd: "/w" });
    expect(access).toEqual({
      notice: "Set by Nexus at launch.",
      folders: [{ path: "/w", kind: "Session folder", mode: "rw", locked: true }],
      mode: { label: "Permission mode", value: "Bypass permissions", flag: "bypassPermissions" },
      network: null,
      autoApprove: false,
      hooks: { nexus: ["Stop"], own: [] },
      plugins: null,
      rules: null,
    });
  });

  it("shows only the working folder on an older backend", async () => {
    const access = await readAccessSummary({}, { agentId: "a" }, { cwd: "/w" });
    expect(access.folders).toEqual([{ path: "/w", kind: "Working folder", mode: "rw", locked: true }]);
    expect([access.notice, access.mode, access.network, access.autoApprove, access.hooks]).toEqual([null, null, null, null, null]);
  });
});
