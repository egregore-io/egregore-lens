// Fixture data for the Team page's tests and screenshot harness only, in the
// backend's shapes: agent_config_library, agent_access_summary
//, memberInstructions, memberSince/memberAccount. Nothing in the app imports this file.
import type {
  ProjectRolesState,
  RoleAgentAccessSummaryResult,
  RoleAgentConfigReadResult,
  RoleAgentConfigSetScopeInput,
  RoleMcpGrantEffectiveResult,
  RoleMemberAccountSummary,
  RoleSkillWarning,
} from "@/ui/extensions/host";
import type { RolesAgent } from "../roles/RolesAgents";
import type { TeamConfigLibrary, TeamDriver, TeamTicket } from "./teamModel";

export const FIXTURE_PROJECT = "lens";

const skill = (name: string, source: "user" | "plugin", extra: { locked?: boolean; allowedTools?: string[] } = {}) =>
  ({ name, description: "", source, locked: extra.locked ?? false, allowedTools: extra.allowedTools ?? [], requiredMcpServers: [] });
const hub = (id: string) => ({ id, label: id, connected: true, locked: false, tools: [] });

export const FIXTURE_LIBRARY: TeamConfigLibrary = {
  skills: [
    skill("nexus-bus", "plugin", { locked: true }),
    skill("crit", "user"),
    skill("dataviz", "user"),
    skill("mockup-review", "user", { allowedTools: ["mcp__playwright__browser_take_screenshot"] }),
    skill("frontend-design", "plugin"),
    skill("security-review", "user"),
    skill("speak", "user"),
    skill("devtools-marketing", "user"),
  ],
  hubProviders: ["github", "linear", "chrome", "pixellab", "playwright"].map(hub),
  customMcpServers: [],
};

export const FIXTURE_ROLES_STATE: ProjectRolesState = {
  baseSkills: ["nexus-bus", "lens-commands"],
  roles: {
    "builder-backend": { skills: ["security-review"], jobs: [{ name: "nightly-test-sweep", run: "each" }] },
    "builder-ui": { skills: ["frontend-design"], jobs: [] },
    pm: { skills: [], jobs: [] },
    designer: { skills: ["frontend-design"], jobs: [] },
    reviewer: { skills: ["crit"], jobs: [] },
  },
  jobs: [],
  changes: [],
};

const codex = { id: "codex", label: "Codex", tooltip: "Codex", emphasis: "muted" as const };
const claude = { id: "claude", label: "Claude Code", tooltip: "Claude Code", emphasis: "muted" as const };

export const FIXTURE_AGENTS: RolesAgent[] = [
  { agentId: "a_s_7f3c2e91", name: "translator", gatewayUrl: "ws://gw", jobRole: "pm", activity: "idle", online: true, harness: "Claude Code", harnessMark: claude },
  { agentId: "a_s_19d0b4aa", name: "Steward", gatewayUrl: "ws://gw", jobRole: "builder-ui", activity: "working", online: true, harness: "Codex", harnessMark: codex },
  { agentId: "a_s_8e21c4f0", name: "Journalist", gatewayUrl: "ws://gw", jobRole: "builder-backend", activity: "working", online: true, harness: "Codex", harnessMark: codex, sessionId: "s1" },
  { agentId: "a_s_c3a91e02", name: "Clerk", gatewayUrl: "ws://gw", jobRole: "designer", activity: null, online: false, harness: "Hermes" },
  { agentId: "a_s_5be2c07d", name: "Smith", gatewayUrl: "ws://gw", jobRole: "reviewer", activity: "idle", online: true, harness: "OpenCode", harnessMark: { id: "opencode", label: "OpenCode", tooltip: "OpenCode", emphasis: "muted" } },
  { agentId: "a_s_0d4e7b19", name: "Sentry", gatewayUrl: "ws://gw", jobRole: null, activity: "idle", online: true, harness: "Claude Code", harnessMark: claude },
];

type Entry = { source: string; sourceKind: string; state: string; on: boolean; pre?: string; origin?: string };
const here = (aid: string) => `project:${FIXTURE_PROJECT}/agent:${aid}`;
const role = (r: string) => `project:${FIXTURE_PROJECT}/role:${r}`;

/** Per member: skills and MCP tools as the cascade would report them. */
const LAYERS: Record<string, { skills: Record<string, Entry>; tools: Record<string, Entry> }> = {
  a_s_7f3c2e91: {
    skills: { "mockup-review": { source: "agent:a_s_7f3c2e91", sourceKind: "agent", state: "inherited", on: true } },
    tools: { linear: { source: role("pm"), sourceKind: "project_role", state: "inherited", on: true } },
  },
  a_s_19d0b4aa: {
    skills: {
      "mockup-review": { source: "agent:a_s_19d0b4aa", sourceKind: "agent", state: "inherited", on: true },
      speak: { source: "agent:a_s_19d0b4aa", sourceKind: "agent", state: "inherited", on: true },
    },
    tools: {
      playwright: { source: role("builder-ui"), sourceKind: "project_role", state: "inherited", on: true },
      chrome: { source: "agent:a_s_19d0b4aa", sourceKind: "agent", state: "agent_off", on: false, origin: role("builder-ui") },
      github: { source: here("a_s_19d0b4aa"), sourceKind: "project_agent", state: "added_here", on: true },
    },
  },
  a_s_8e21c4f0: {
    skills: {
      dataviz: { source: "agent:a_s_8e21c4f0", sourceKind: "agent", state: "inherited", on: true },
      crit: { source: here("a_s_8e21c4f0"), sourceKind: "project_agent", state: "added_here", on: true },
    },
    tools: {
      playwright: { source: here("a_s_8e21c4f0"), sourceKind: "project_agent", state: "removed_here", on: false, pre: role("builder-backend") },
      github: { source: role("builder-backend"), sourceKind: "project_role", state: "inherited", on: true },
      linear: { source: "agent:a_s_8e21c4f0", sourceKind: "agent", state: "inherited", on: true },
    },
  },
  a_s_c3a91e02: {
    skills: {},
    tools: {
      pixellab: { source: here("a_s_c3a91e02"), sourceKind: "project_agent", state: "removed_here", on: false, pre: role("designer") },
      playwright: { source: role("designer"), sourceKind: "project_role", state: "inherited", on: true },
    },
  },
  a_s_5be2c07d: {
    skills: { "security-review": { source: here("a_s_5be2c07d"), sourceKind: "project_agent", state: "added_here", on: true } },
    tools: { github: { source: role("reviewer"), sourceKind: "project_role", state: "inherited", on: true } },
  },
  a_s_0d4e7b19: { skills: {}, tools: {} },
};

/** What the backend's skillWarnings report: manager's mockup-review needs playwright. */
const WARNINGS: Record<string, RoleSkillWarning[]> = {
  a_s_7f3c2e91: [{
    skill: "mockup-review", server: "playwright", kind: "hub_provider", reason: "not_enabled",
    action: { scope: here("a_s_7f3c2e91"), field: "hubGrants", target: "playwright", value: "allow" },
  }],
};

/** Extra instructions per member in this project (memberInstructions). */
export const FIXTURE_INSTRUCTIONS: Record<string, string> = {
  a_s_8e21c4f0: "When you change how accounts attach, test with two accounts from the same provider. Include the before and after readings in your handoff.",
  a_s_19d0b4aa: "Include phone and desktop screenshots in each design review. Use the same width for the mock-up and the build.",
};

/** Join date and attached account per member, as team design draws them.
 * Reviewer joined before join dates were kept (null); Reviewer has no account (null). */
const acct = (id: string, label: string, harness: string): RoleMemberAccountSummary =>
  ({ id, label, harness, profileMode: "isolated", status: "ok" });
export const FIXTURE_IDENTITY: Record<string, { memberSince: number | null; memberAccount: RoleMemberAccountSummary | null }> = {
  a_s_7f3c2e91: { memberSince: Date.UTC(2026, 10, 2, 12), memberAccount: acct("acct_work_max", "Work account · Max", "claude") },
  a_s_19d0b4aa: { memberSince: Date.UTC(2026, 10, 14, 12), memberAccount: acct("acct_work_pro", "Work account · Pro", "codex") },
  a_s_8e21c4f0: { memberSince: Date.UTC(2026, 10, 18, 12), memberAccount: acct("acct_work_pro", "Work account · Pro", "codex") },
  a_s_c3a91e02: { memberSince: null, memberAccount: acct("acct_work", "Work account", "hermes") },
  a_s_5be2c07d: { memberSince: Date.UTC(2026, 10, 20, 12), memberAccount: acct("acct_go", "OpenCode Go", "opencode") },
  a_s_0d4e7b19: { memberSince: Date.UTC(2026, 11, 15, 12), memberAccount: null },
};

type Version = { id: string; seq: number; at: number; by: string; size: number; body: string };

/** The saved versions behind FIXTURE_INSTRUCTIONS: revision 1 by Operator, yesterday (team design). */
function fixtureHistory(agentId: string, now = Date.now()): Version[] {
  const body = FIXTURE_INSTRUCTIONS[agentId];
  return body ? [{ id: `v1-${agentId}`, seq: 1, at: now - 86_400_000, by: "Director", size: body.length, body }] : [];
}

/** memberInstructions, memberInstructionsMeta and memberInstructionsHistory
 * for a newest-first history. */
function instructionFields(history: readonly Version[]) {
  const latest = history[0];
  return {
    memberInstructions: latest?.body || null,
    memberInstructionsMeta: latest
      ? { versionId: latest.id, seq: latest.seq, at: latest.at, by: latest.by, size: latest.size, versionCount: history.length }
      : null,
    memberInstructionsHistory: history,
  };
}

/** The cascade read; `oldBackend` drops the + fields an older backend lacks. */
export function fixtureRead(agentId: string, oldBackend = false): RoleAgentConfigReadResult {
  const layers = LAYERS[agentId] ?? { skills: {}, tools: {} };
  const overrides = [...Object.values(layers.skills), ...Object.values(layers.tools)].some((e) => e.sourceKind === "project_agent");
  const prov = (e: Entry) => ({
    source: e.source, sourceKind: e.sourceKind as never, overridden: false, state: e.state as never,
    ...(e.pre ? { preProjectSource: e.pre } : {}),
    ...(e.origin ? { originSource: e.origin } : {}),
  });
  return {
    version: 2, multiGroupMode: false, groups: {}, agentGroups: {}, scopes: {},
    effective: {
      harness: "codex", cascade: [], launchConfig: null,
      ...(oldBackend ? {} : {
        hasMemberOverrides: overrides,
        skillWarnings: WARNINGS[agentId] ?? [],
        ...instructionFields(fixtureHistory(agentId)),
        ...(FIXTURE_IDENTITY[agentId] ?? {}),
      }),
      provenance: {
        skills: Object.fromEntries(Object.entries(layers.skills).map(([k, e]) => [k, { ...prov(e), enabled: e.on }])),
        hubGrants: Object.fromEntries(Object.entries(layers.tools).map(([k, e]) => [k, { ...prov(e), effect: e.on ? "allow" as const : "deny" as const }])),
      },
    },
  };
}

export function fixtureAccess(agentId: string): RoleAgentAccessSummaryResult {
  const analyst = agentId === "a_s_8e21c4f0";
  return {
    agentId, harness: analyst ? "codex" : "claude", readOnly: true,
    enforcedNotice: "Set by the harness at launch. Lens shows it; it cannot change it.",
    folders: [
      { path: "~/Projects/egregore-project/egregore-lens", label: "Workspace", mode: "rw", kind: "workspace", source: "runtime", locked: true },
      { path: `~/.nexus/agents/${agentId}/sessions`, label: "Session folder", mode: "rw", kind: "session_workdir", source: "nexus", locked: true },
      ...(analyst ? [{ path: "~/Projects/egregore-project/egregore-nexus", label: "Extra folder", mode: "r" as const, kind: "additional_dir" as const, source: "agent_config" as const, locked: true }] : []),
    ],
    permissions: {
      mode: analyst ? "danger-full-access" : "bypassPermissions", modeLabel: analyst ? "Full access" : "Bypass permissions",
      network: analyst ? "sandboxed" : "unrestricted", autoApprove: !analyst, source: "nexus_harness",
    },
    bridgeHooks: [{ name: "SessionStart", source: "nexus", locked: true }, { name: "Stop", source: "nexus", locked: true }],
    capabilities: { readOnlyFolders: true, customFolders: false, networkRules: false, permissionModeEdit: false, autoApproveToggle: false },
  };
}

const DAY = 86_400_000;
export function fixtureTickets(now = Date.now()): TeamTicket[] {
  const k = { id: "a_s_8e21c4f0" };
  return [
    { id: "t1", title: "Check account identity on attach", status: "in_progress", assignee: k, updatedAt: now, sessionId: "s1", lastAgentEventAt: now - 2 * 3_600_000 },
    { id: "t2", title: "Detach account when a harness is removed", status: "in_review", assignee: k, updatedAt: now - 1, sessionId: "s2", lastAgentEventAt: now - DAY },
    { id: "t3", title: "Rotate expired Codex tokens", status: "todo", assignee: k, updatedAt: now - 2, sessionId: "s4", lastAgentError: "exit 1", lastAgentEventAt: now - 3 * DAY },
    { id: "t4", title: "Gateway reconnect after sleep", status: "done", assignee: k, updatedAt: now - 3, sessionId: "s3", lastAgentEventAt: now - 2 * DAY },
    { id: "t5", title: "Restore account meters on the rail", status: "in_progress", assignee: { id: "a_s_19d0b4aa" }, updatedAt: now },
  ];
}

/** A driver over the fixtures that records its writes. Saved or cleared
 *  extra instructions become a new version, read back on the next read; a
 * stale expectedInstructionsVersion is refused as the backend does.
 * `oldBackend` reads without the fields. */
export function fixtureHubEffective(agentId: string): RoleMcpGrantEffectiveResult {
  const layers = LAYERS[agentId] ?? { skills: {}, tools: {} };
  const overrides = Object.entries(layers.tools).map(([target, e]) => ({
    agentId,
    agentName: agentId,
    target,
    effect: (e.on ? "allow" : "deny") as "allow" | "deny",
    updatedAt: 1797600000,
    updatedBy: "operator:Lens:director",
  }));
  return {
    revision: 5,
    agentId,
    agentName: agentId,
    origin: "local",
    defaultPolicy: "deny_all",
    overrides,
    providers: FIXTURE_LIBRARY.hubProviders.map((p) => {
      const entry = layers.tools[p.id];
      const allowed = Boolean(entry?.on);
      return {
        providerId: p.id,
        displayName: p.label ?? p.id,
        online: p.connected,
        allowed,
        effect: allowed ? "allow" : "deny",
        reason: entry ? (allowed ? "Explicit allow" : "Explicit deny") : "Denied by default policy",
        matchedTarget: entry ? p.id : null,
        isOverride: Boolean(entry),
        globalEnabled: true,
        blockedBy: null,
        canGrantForAgent: true,
        tools: p.tools.map((t) => ({
          toolId: t.name,
          wireName: `${p.id}__${t.name}`,
          allowed,
          effect: allowed ? "allow" : "deny",
          reason: allowed ? "Allowed" : "Denied",
          matchedTarget: entry ? p.id : null,
          isOverride: false,
          globalEnabled: true,
          blockedBy: null,
          canGrantForAgent: true,
        })),
      };
    }),
  };
}

export function fixtureTeamDriver(
  writes: RoleAgentConfigSetScopeInput[] = [],
  oldBackend = false,
  hubWrites: Array<{ op: "grant" | "revoke" | "reset"; agent: string; target?: string }> = [],
): TeamDriver & {
  /** Save a version as if another Lens had, for conflict tests. */
  saveElsewhere(agentId: string, body: string, by?: string): void;
} {
  const now = Date.now();
  const history: Record<string, Version[]> = Object.fromEntries(
    Object.keys(FIXTURE_INSTRUCTIONS).map((id) => [id, fixtureHistory(id, now).slice().reverse()]));
  const save = (agentId: string, body: string, by: string) => {
    const log = history[agentId] ??= [];
    const seq = log.length + 1;
    log.unshift({ id: `v${seq}-${agentId}`, seq, at: Date.now(), by, size: body.length, body });
  };
  const notes: Record<string, string | null> = { ...FIXTURE_INSTRUCTIONS };
  return {
    saveElsewhere(agentId, body, by = "Steward") { save(agentId, body, by); },
    async setJobRole() {},
    async sendNote() { return { status: "accepted" }; },
    async readMcpGrantsEffective(agentId) {
      return fixtureHubEffective(agentId);
    },
    async grantMcpAccess(args) {
      hubWrites.push({ op: "grant", agent: args.agent, target: args.target });
      return { revision: 6, changed: true };
    },
    async revokeMcpAccess(args) {
      hubWrites.push({ op: "revoke", agent: args.agent, target: args.target });
      return { revision: 6, changed: true };
    },
    async resetMcpAccess(args) {
      hubWrites.push({ op: "reset", agent: args.agent, target: args.target });
      return { revision: 6, removedCount: 1 };
    },
    async readAgentConfig(args) {
      const agentId = args.agentId ?? "";
      const read = fixtureRead(agentId, oldBackend);
      if (oldBackend) return { ...read, effective: { ...read.effective, memberInstructions: notes[agentId] ?? null } };
      return { ...read, effective: { ...read.effective, ...instructionFields(history[agentId] ?? []) } };
    },
    async setAgentConfigScope(input) {
      const agentId = /\/agent:(.+)$/.exec(input.scope)?.[1];
      const body = input.clearInstructions ? "" : input.instructions;
      if (agentId && typeof body === "string" && input.expectedInstructionsVersion !== undefined && !oldBackend) {
        const latest = history[agentId]?.[0]?.id ?? null;
        if ((input.expectedInstructionsVersion || null) !== latest) {
          throw new Error("instructions changed since you opened them; reload and save again");
        }
      }
      writes.push(input);
      if (agentId && typeof body === "string") {
        notes[agentId] = body || null;
        if (!oldBackend) save(agentId, body, input.instructionsAuthor ?? "operator");
      }
      return {};
    },
    async readAgentConfigLibrary(args) { return { harness: args?.harness ?? "claude", ...FIXTURE_LIBRARY }; },
    async readAgentAccessSummary(args) { return fixtureAccess(args.agentId); },
  };
}
