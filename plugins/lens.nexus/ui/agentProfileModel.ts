// Agent profile data (profile design): the skill and MCP library an agent can be
// granted, its grants on the `agent:<id>` scope, and its read-only access.
// readAgentLibrary → agent_config_library
// readAccessSummary → agent_access_summary
// avatarWrite → set_agent_avatar
// On an older backend without those calls, each falls back to what exists.
import {
  skillWarningWrite,
  type RoleAgentAccessSummaryResult,
  type RoleAgentAvatarMetadata,
  type RoleAgentDriver,
  type RoleAgentConfigReadResult,
  type RoleAgentConfigSetScopeInput,
  type RoleLibraryCustomMcpEntry,
  type RoleLibraryHubProviderEntry,
  type RoleLibrarySkillEntry,
  type RoleSkillEntry,
} from "@/stores/roles";
import type { NexusRuntime } from "./model";
import type { NexusAvatar } from "./store";
import type {
  AgentToolRequirementSource,
  AgentToolRequirementsResponse,
  McpGrantEffectiveProvider,
  McpGrantEffectiveResponse,
} from "./mcpGrantsApi";

export const NEXUS_BUS = "nexus-bus";

/** The nexus-bus tools Nexus gives every agent. */
export const NEXUS_BUS_TOOLS: readonly string[] = [
  "post",
  "reply",
  "dm",
  "inbox",
  "read",
  "threads",
  "history",
  "search",
  "members",
  "publish",
  "rename",
  "memory__get",
  "memory__search",
];

/* ---------- library ---------- */

export type LibrarySkillSource = RoleLibrarySkillEntry["source"] | "nexus";
export type LibrarySkill = Readonly<Omit<RoleLibrarySkillEntry, "source"> & { source: LibrarySkillSource }>;
export type AgentLibrary = Readonly<{
  skills: readonly LibrarySkill[];
  hubProviders: readonly RoleLibraryHubProviderEntry[];
  customMcpServers: readonly RoleLibraryCustomMcpEntry[];
}>;

const NEXUS_BUS_SKILL: LibrarySkill = {
  name: NEXUS_BUS,
  description: "Nexus messaging",
  source: "nexus",
  locked: true,
  allowedTools: [],
  requiredMcpServers: [NEXUS_BUS],
};

const NEXUS_BUS_PROVIDER: RoleLibraryHubProviderEntry = {
  id: NEXUS_BUS,
  tools: NEXUS_BUS_TOOLS.map((name) => ({ name })),
  connected: true,
  locked: true,
};

function skillSource(raw: string | undefined): LibrarySkillSource {
  return raw === "project" || raw === "plugin" || raw === "scope" || raw === "role" ? raw : "user";
}

/** nexus-bus is always in the library, locked and shown as Nexus's own. */
function withNexusBus(skills: readonly LibrarySkill[]): LibrarySkill[] {
  const rest = skills.filter((s) => s.name !== NEXUS_BUS);
  return [NEXUS_BUS_SKILL, ...rest];
}

/**
 * The whole library for one agent: agent_config_library. An older
 * backend without it gets a library assembled from what exists: the
 * session_skills discovery and the servers and Hub grants named in the
 * config scopes.
 */
export async function readAgentLibrary(
  driver: Pick<RoleAgentDriver, "listSkills" | "readAgentConfigLibrary"> | null,
  args: Readonly<{ harness: string; cwd?: string | null; agentId?: string | null }>,
  config: RoleAgentConfigReadResult | null,
): Promise<AgentLibrary> {
  if (driver?.readAgentConfigLibrary) {
    const lib = await driver.readAgentConfigLibrary(args);
    return { skills: withNexusBus(lib.skills), hubProviders: lib.hubProviders, customMcpServers: lib.customMcpServers };
  }
  const disk: readonly RoleSkillEntry[] = driver?.listSkills ? await driver.listSkills().catch(() => []) : [];
  const skills = withNexusBus(
    disk.map((s) => ({
      name: s.name,
      description: s.description,
      source: skillSource(s.source),
      locked: false,
      allowedTools: s.allowedTools ?? [],
      requiredMcpServers: s.requiredMcpServers ?? [],
    })),
  );
  const custom = new Map<string, RoleLibraryCustomMcpEntry>();
  const hub = new Map<string, Set<string>>();
  for (const [scope, layer] of Object.entries(config?.scopes ?? {})) {
    for (const [name, entry] of Object.entries(layer.mcpServers ?? {})) {
      if (name === NEXUS_BUS) continue;
      const prior = custom.get(name);
      const type = entry.spec?.type === "http" ? "http" : prior?.type ?? "stdio";
      const summary =
        typeof entry.spec?.url === "string"
          ? entry.spec.url
          : typeof entry.spec?.command === "string"
            ? entry.spec.command
            : prior?.summary ?? "";
      custom.set(name, {
        name,
        type,
        summary,
        definedInScopes: [...(prior?.definedInScopes ?? []), scope],
        locked: false,
      });
    }
    for (const target of Object.keys(layer.hubGrants ?? {})) {
      const [provider, tool] = target.split("/");
      if (!provider || provider === "*" || provider === NEXUS_BUS) continue;
      const tools = hub.get(provider) ?? new Set<string>();
      if (tool) tools.add(tool);
      hub.set(provider, tools);
    }
  }
  return {
    skills,
    hubProviders: [
      NEXUS_BUS_PROVIDER,
      ...[...hub].map(([id, tools]) => ({
        id,
        connected: false,
        locked: false,
        tools: [...tools].sort().map((name) => ({ name })),
      })),
    ],
    customMcpServers: [...custom.values()],
  };
}

/* ---------- Grants on the agent scope ---------- */

export type ServerKind = "nexus" | "hub" | "stdio" | "http";

export type ServerTool = Readonly<{
  name: string;
  description?: string;
  allowed?: boolean;
  globalEnabled?: boolean;
  blockedBy?: string | null;
  canGrantForAgent?: boolean;
  isOverride?: boolean;
  reason?: string;
}>;

export type ServerView = Readonly<{
  name: string;
  kind: ServerKind;
  locked: boolean;
  on: boolean;
  tools: readonly ServerTool[];
  /** Tools denied by live MCP Hub grants. */
  offTools: ReadonlySet<string>;
  /** True when live MCP Hub holds an explicit per-agent override for this server. */
  hasAgentOverride: boolean;
  /** Tool names with an explicit `<provider>/<tool>` override in live MCP Hub. */
  overriddenTools: ReadonlySet<string>;
  /** Live Hub global enablement (true for non-Hub / older Gateways). */
  globalEnabled: boolean;
  /** Blocking layer reported by live MCP Hub (`global_provider`, `agent_wildcard`, etc.). */
  blockedBy: string | null;
  /** Whether a per-agent grant toggle is allowed by live MCP Hub. */
  canGrantForAgent: boolean;
  /** Effective reason reported by live MCP Hub. */
  reason?: string;
  /** Read-only roles/skills requiring this provider (`nexus.agent_tool_requirements`). */
  requiredBy: readonly AgentToolRequirementSource[];
  /** The muted subtitle: a custom server's command or URL, a Hub label. */
  summary: string;
}>;

/** A server an on skill needs that is off; custom servers write via agentConfig,
 *  while Hub servers grant live via `nexus.mcp_grants_grant`. */
export type SkillNeed = Readonly<{
  server: string;
  write: RoleAgentConfigSetScopeInput | null;
  hubGrantTarget?: string;
  canGrantForAgent?: boolean;
  blockedBy?: string | null;
}>;

export type SkillView = Readonly<{
  name: string;
  description: string;
  source: LibrarySkillSource;
  locked: boolean;
  on: boolean;
  tools: readonly string[];
  needs: readonly string[];
  missing: readonly SkillNeed[];
}>;

export type GrantsView = Readonly<{
  skills: readonly SkillView[];
  servers: readonly ServerView[];
  /** Granted skills whose MCP server is off, one entry per missing server. */
  warnings: number;
}>;

function requirementsByProvider(
  toolRequirements: AgentToolRequirementsResponse | null | undefined,
): Map<string, AgentToolRequirementSource[]> {
  const byProvider = new Map<string, AgentToolRequirementSource[]>();
  const seenKey = new Map<string, Set<string>>();
  for (const req of toolRequirements?.requirements ?? []) {
    const pid = req.providerId?.trim();
    if (!pid) continue;
    let list = byProvider.get(pid);
    let seen = seenKey.get(pid);
    if (!list) {
      list = [];
      byProvider.set(pid, list);
    }
    if (!seen) {
      seen = new Set();
      seenKey.set(pid, seen);
    }
    for (const src of req.sources ?? []) {
      const k = `${src.kind}:${src.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      list.push(src);
    }
  }
  return byProvider;
}

export function grantsView(
  library: AgentLibrary,
  config: RoleAgentConfigReadResult | null,
  agentId: string,
  liveEffective?: McpGrantEffectiveResponse | null,
  toolRequirements?: AgentToolRequirementsResponse | null,
): GrantsView {
  // An older or partial config read may omit `effective`: show nothing granted, never crash.
  const p = config?.effective?.provenance;
  const reqsByProvider = requirementsByProvider(toolRequirements);

  const liveProviderById = new Map<string, McpGrantEffectiveProvider>();
  for (const prov of liveEffective?.providers ?? []) {
    liveProviderById.set(prov.providerId, prov);
  }
  const liveOverrideTargets = new Set((liveEffective?.overrides ?? []).map((o) => o.target));

  // Merge library Hub providers with any live providers reported by MCP Hub.
  const hubProviderIds: RoleLibraryHubProviderEntry[] = [...library.hubProviders];
  const seenHubIds = new Set(hubProviderIds.map((h) => h.id));
  for (const liveProv of liveEffective?.providers ?? []) {
    if (seenHubIds.has(liveProv.providerId)) continue;
    seenHubIds.add(liveProv.providerId);
    hubProviderIds.push({
      id: liveProv.providerId,
      label: liveProv.displayName,
      connected: liveProv.online,
      locked: liveProv.providerId === NEXUS_BUS,
      tools: liveProv.tools.map((t) => ({ name: t.toolId })),
    });
  }

  const servers: ServerView[] = [
    ...hubProviderIds.map((h): ServerView => {
      const locked = h.id === NEXUS_BUS || Boolean(h.locked);
      const liveProv = liveProviderById.get(h.id) ?? null;
      const prefix = `${h.id}/`;
      const descByTool = new Map(h.tools.map((t) => [t.name, t.description]));

      const tools: ServerTool[] = locked
        ? h.tools.map((t) => ({ name: t.name, description: t.description, allowed: true, globalEnabled: true, canGrantForAgent: true }))
        : liveProv && liveProv.tools.length > 0
          ? liveProv.tools.map((t) => ({
              name: t.toolId,
              description: descByTool.get(t.toolId),
              allowed: t.allowed,
              globalEnabled: t.globalEnabled ?? liveProv.globalEnabled ?? true,
              blockedBy: t.blockedBy ?? null,
              canGrantForAgent: t.canGrantForAgent ?? (t.globalEnabled ?? liveProv.globalEnabled ?? true),
              isOverride: t.isOverride || liveOverrideTargets.has(`${h.id}/${t.toolId}`),
              reason: t.reason,
            }))
          : h.tools.map((t) => ({
              name: t.name,
              description: t.description,
              allowed: liveProv ? liveProv.allowed : false,
              globalEnabled: liveProv ? (liveProv.globalEnabled ?? true) : true,
              blockedBy: liveProv?.blockedBy ?? null,
              canGrantForAgent: liveProv ? (liveProv.canGrantForAgent ?? (liveProv.globalEnabled ?? true)) : false,
              isOverride: liveOverrideTargets.has(`${h.id}/${t.name}`),
            }));

      const overriddenTools = new Set(
        locked
          ? []
          : [
              ...[...liveOverrideTargets]
                .filter((k) => k.startsWith(prefix))
                .map((k) => k.slice(prefix.length))
                .filter(Boolean),
              ...tools.filter((t) => t.isOverride).map((t) => t.name),
            ],
      );

      const globalEnabled = locked ? true : (liveProv?.globalEnabled ?? true);
      const blockedBy = locked ? null : (liveProv?.blockedBy ?? null);
      const canGrantForAgent = locked
        ? false
        : liveProv
          ? (liveProv.canGrantForAgent ?? globalEnabled)
          : Boolean(liveEffective);
      const on = locked ? true : Boolean(liveProv?.allowed);
      const offTools = new Set(
        locked ? [] : tools.filter((t) => t.allowed === false).map((t) => t.name),
      );
      const hasAgentOverride =
        !locked && (Boolean(liveProv?.isOverride) || liveOverrideTargets.has(h.id));

      return {
        name: h.id,
        kind: locked ? "nexus" : "hub",
        locked,
        on,
        tools,
        offTools,
        hasAgentOverride,
        overriddenTools,
        globalEnabled,
        blockedBy,
        canGrantForAgent,
        reason: liveProv?.reason,
        requiredBy: reqsByProvider.get(h.id) ?? [],
        summary:
          liveProv?.displayName && liveProv.displayName !== h.id
            ? liveProv.displayName
            : h.label && h.label !== h.id
              ? h.label
              : "",
      };
    }),
    // A custom server lists its probed tools read-only: custom
    // stdio/http servers are server-level only, and per-tool grants exist
    // only for Hub servers.
    ...library.customMcpServers.map((s): ServerView => {
      const tools = s.tools ?? [];
      return {
        name: s.name,
        kind: s.type,
        locked: Boolean(s.locked),
        on: Boolean(s.locked) || p?.mcpServers?.[s.name]?.enabled === true,
        tools,
        offTools: new Set(),
        hasAgentOverride: false,
        overriddenTools: new Set(),
        globalEnabled: true,
        blockedBy: null,
        canGrantForAgent: true,
        requiredBy: reqsByProvider.get(s.name) ?? [],
        summary: s.summary,
      };
    }),
  ];
  const onServers = new Set(servers.filter((s) => s.on).map((s) => s.name));
  const serverByName = new Map(servers.map((s) => [s.name, s]));
  const reported = config?.effective?.skillWarnings;
  const skills = library.skills.map((s): SkillView => {
    const locked = s.name === NEXUS_BUS || Boolean(s.locked);
    const on = locked || p?.skills?.[s.name]?.enabled === true;
    const needs = s.requiredMcpServers;
    const missing: SkillNeed[] = [];
    const seenMissing = new Set<string>();
    const addMissing = (serverName: string, actionWrite: RoleAgentConfigSetScopeInput | null) => {
      if (seenMissing.has(serverName) || onServers.has(serverName)) return;
      seenMissing.add(serverName);
      const server = serverByName.get(serverName);
      if (server?.kind === "hub") {
        missing.push({
          server: serverName,
          write: null,
          hubGrantTarget: server.name,
          canGrantForAgent: server.canGrantForAgent && server.globalEnabled,
          blockedBy: server.blockedBy,
        });
      } else {
        missing.push({
          server: serverName,
          write: actionWrite ?? (server ? customServerPatch(agentId, server.name, true) : null),
        });
      }
    };
    if (on) {
      for (const n of needs) {
        addMissing(n, null);
      }
    }
    if (reported) {
      for (const w of reported) {
        if (w.skill !== s.name) continue;
        addMissing(w.server, w.action ? skillWarningWrite(w.action) : null);
      }
    }
    return {
      name: s.name,
      description: s.description,
      source: s.name === NEXUS_BUS ? "nexus" : s.source,
      locked,
      on,
      tools: s.allowedTools,
      needs,
      missing,
    };
  });
  const warnings = skills.reduce((n, s) => n + s.missing.length, 0);
  return { skills, servers, warnings };
}

export function skillUsers(server: string, skills: readonly SkillView[]) {
  return skills.filter((s) => s.on && s.name !== server && s.needs.includes(server)).map((s) => s.name);
}

/** The `agent:<id>` scope write for one skill switch. */
export function skillPatch(agentId: string, name: string, on: boolean): RoleAgentConfigSetScopeInput {
  return { scope: `agent:${agentId}`, skills: { [name]: { enabled: on } } };
}

/** The `agent:<id>` scope write for one custom stdio/http MCP server switch.
 *  Hub servers MUST use live `nexus.mcp_grants_*`, never `agentConfig`. */
export function customServerPatch(
  agentId: string,
  serverName: string,
  on: boolean,
): RoleAgentConfigSetScopeInput {
  return { scope: `agent:${agentId}`, mcpServers: { [serverName]: { enabled: on } } };
}

export function serverPatch(agentId: string, server: ServerView, on: boolean): RoleAgentConfigSetScopeInput | null {
  if (server.kind === "hub" || server.kind === "nexus") return null;
  return customServerPatch(agentId, server.name, on);
}

/* ---------- read-only access ---------- */

export type AccessFolder = Readonly<{ path: string; kind: string; mode: "r" | "rw"; locked: boolean; note?: string }>;

/** Each null field is not available: the backend does not report it. */
export type AccessSummary = Readonly<{
  /** What enforces this access, as the backend says it (null on an older backend). */
  notice: string | null;
  folders: readonly AccessFolder[];
  mode: Readonly<{ label: string; value: string; flag: string | null }> | null;
  network: readonly Readonly<{ name: string; on: boolean; note?: string }>[] | null;
  autoApprove: boolean | null;
  hooks: Readonly<{ nexus: readonly string[]; own: readonly string[] }> | null;
  plugins: readonly string[] | null;
  rules: Readonly<{ allow: readonly string[]; deny: readonly string[] }> | null;
}>;

/** Only the runtime's working folder: what an older backend can still show. */
export function fallbackAccessSummary(runtime: Pick<NexusRuntime, "cwd"> | null): AccessSummary {
  return {
    notice: null,
    folders: runtime?.cwd ? [{ path: runtime.cwd, kind: "Working folder", mode: "rw", locked: true }] : [],
    mode: null,
    network: null,
    autoApprove: null,
    hooks: null,
    plugins: null,
    rules: null,
  };
}

export function accessFromSummary(result: RoleAgentAccessSummaryResult): AccessSummary {
  const p = result.permissions;
  const reported = p.source !== "unreported";
  return {
    notice: result.enforcedNotice || null,
    folders: result.folders.map((f) => ({
      path: f.path,
      kind: f.label,
      mode: f.mode,
      // Read-only unless the backend says folders can be edited.
      locked: f.locked || !result.capabilities.customFolders,
      ...(f.note ? { note: f.note } : {}),
    })),
    mode: reported ? { label: "Permission mode", value: p.modeLabel, flag: p.mode || null } : null,
    network:
      p.network === "unreported"
        ? null
        : [
            {
              name: p.network === "unrestricted" ? "Unrestricted" : "Sandboxed",
              on: p.network === "unrestricted",
              ...(p.networkNote ? { note: p.networkNote } : {}),
            },
          ],
    autoApprove: p.autoApprove,
    hooks: result.bridgeHooks.length ? { nexus: result.bridgeHooks.map((h) => h.name), own: [] } : null,
    plugins: null,
    rules: null,
  };
}

/**
 * The agent's access, read-only: agent_access_summary. An older
 * backend without it shows only the runtime's working folder; nothing is
 * assumed from the harness.
 */
export async function readAccessSummary(
  driver: Pick<RoleAgentDriver, "readAgentAccessSummary"> | null,
  args: Readonly<{ agentId: string; harness?: string | null; cwd?: string | null }>,
  runtime: Pick<NexusRuntime, "cwd"> | null,
): Promise<AccessSummary> {
  if (!driver?.readAgentAccessSummary || !args.agentId) return fallbackAccessSummary(runtime);
  return accessFromSummary(await driver.readAgentAccessSummary(args));
}

/* ---------- avatar ---------- */

/** The picker shows the default mark and seven variants of it. */
export const AVATAR_VARIANTS = 8;

/** The identicon seed of variant `index`; variant 0 is the default mark. */
export function avatarVariantSeed(identity: string, index: number): string {
  return index ? `${identity}#${index}` : identity;
}

/** Which variant the stored avatar is, or null (an image, or a seed from elsewhere). */
export function avatarVariantIndex(avatar: NexusAvatar, identity: string): number | null {
  if (avatar.kind !== "identicon") return null;
  for (let i = 0; i < AVATAR_VARIANTS; i += 1) if (avatarVariantSeed(identity, i) === avatar.seed) return i;
  return null;
}

/** The set_agent_avatar value for a variant: the default mark clears the custom avatar. */
export function avatarWrite(identity: string, index: number): RoleAgentAvatarMetadata | null {
  return index ? { kind: "identicon", seed: avatarVariantSeed(identity, index) } : null;
}

/**
 * True when the Gateway has no agent metadata route yet: the Nexus half of
 * set_agent_avatar ships in a later Nexus release, so the write comes back
 * as a 404, 405 or 501 on `/metadata`.
 */
export function avatarUnsupported(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return /\b(404|405|501)\b[^\n]*\/metadata/.test(text);
}
