/**
 * Thin typed client and pure presentation helpers for Nexus-owned MCP Hub
 * access grants.
 *
 * Grants live strictly in the Nexus daemon (`GET/POST /api/v1/mcp/grants*`);
 * Lens stores zero grant state and evaluates zero policy locally.
 */

import { humanAgentName, humanProviderName } from "@/lib/humanLabels";
import { generateMcpGrantCallId, getMcpGrantsBridgeUi } from "./bridgeMcpGrants";

export type McpGrantEffect = "allow" | "deny";
export type McpGrantControlState = "allow" | "deny" | "default";
export type McpGrantBlockedBy =
  | "global_provider"
  | "global_tool"
  | "agent_wildcard"
  | "agent_provider"
  | "agent_tool";

export type McpHubChangedDetail = Readonly<{
  scope?: "global" | "grants" | "tools" | string;
  revision?: number;
  agentId?: string;
  op?: string;
  keys?: readonly string[];
  resync?: boolean;
}>;

const mcpHubListeners = new Set<(detail: McpHubChangedDetail) => void>();

/** Notify mounted MCP Hub & Agents UI views of a live `mcp_hub.changed` push. */
export function notifyMcpHubChanged(detail: McpHubChangedDetail = {}): void {
  for (const listener of [...mcpHubListeners]) {
    try {
      listener(detail);
    } catch {
      // Isolate listener errors.
    }
  }
}

/** Subscribe to live `mcp_hub.changed` push updates (zero polling). */
export function subscribeMcpHubChanged(
  listener: (detail: McpHubChangedDetail) => void,
): () => void {
  mcpHubListeners.add(listener);
  return () => {
    mcpHubListeners.delete(listener);
  };
}

export type McpGrantsBackend = {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
};

export type McpGrantsScope = Readonly<{
  expectedGatewayUrl?: string | null;
  expectedSourceGeneration?: string | null;
}>;

export type McpGrantEntry = Readonly<{
  agentId: string;
  agentName?: string | null;
  target: string;
  effect: McpGrantEffect;
  updatedAt: number;
  updatedBy: string;
  note?: string | null;
}>;

export type McpGrantListResponse = Readonly<{
  revision: number;
  defaultPolicy: string;
  updatedAt?: number | null;
  grants: readonly McpGrantEntry[];
}>;

export type McpGrantMutationResponse = Readonly<{
  revision: number;
  entry: McpGrantEntry;
  changed: boolean;
}>;

export type McpGrantResetResponse = Readonly<{
  revision: number;
  agentId: string;
  agentName?: string | null;
  removedCount: number;
}>;

export type McpGrantEffectiveTool = Readonly<{
  toolId: string;
  wireName: string;
  allowed: boolean;
  effect: McpGrantEffect;
  reason: string;
  matchedTarget?: string | null;
  isOverride: boolean;
  globalEnabled?: boolean;
  blockedBy?: McpGrantBlockedBy | string | null;
  canGrantForAgent?: boolean;
}>;

export type McpGrantEffectiveProvider = Readonly<{
  providerId: string;
  displayName: string;
  online: boolean;
  allowed: boolean;
  effect: McpGrantEffect;
  reason: string;
  matchedTarget?: string | null;
  isOverride: boolean;
  globalEnabled?: boolean;
  blockedBy?: McpGrantBlockedBy | string | null;
  canGrantForAgent?: boolean;
  tools: readonly McpGrantEffectiveTool[];
}>;

export type McpGrantGlobalTool = Readonly<{
  toolId: string;
  wireName: string;
  enabled: boolean;
}>;

export type McpGrantGlobalProvider = Readonly<{
  providerId: string;
  displayName: string;
  online: boolean;
  enabled: boolean;
  source?: string | null;
  pluginId?: string | null;
  pluginDisplayName?: string | null;
  tools: readonly McpGrantGlobalTool[];
}>;

export type McpGrantGlobalResponse = Readonly<{
  revision: number;
  defaultPolicy: string;
  migrationVersion?: number;
  enforceDenyAll?: boolean;
  disabledProviders?: readonly string[];
  disabledTools?: readonly string[];
  providers: readonly McpGrantGlobalProvider[];
}>;

export type McpGrantGlobalMutationResponse = Readonly<{
  revision: number;
  target: string;
  enabled: boolean;
  changed: boolean;
  notifiedSessions: number;
}>;

export type AgentToolRequirementSource = Readonly<{
  kind: "role" | "skill";
  id: string;
  label: string;
}>;

export type AgentToolRequirement = Readonly<{
  target: string;
  providerId: string;
  toolId?: string | null;
  sources: readonly AgentToolRequirementSource[];
}>;

export type AgentToolRequirementsResponse = Readonly<{
  agentId: string;
  requirements: readonly AgentToolRequirement[];
}>;

export type McpGrantEffectiveResponse = Readonly<{
  revision: number;
  agentId: string;
  agentName?: string | null;
  origin: string;
  defaultPolicy: string;
  overrides: readonly McpGrantEntry[];
  providers: readonly McpGrantEffectiveProvider[];
}>;

export type McpGrantAuditEntry = Readonly<{
  revision: number;
  at: number;
  actor: string;
  op: string;
  agentId: string;
  agentName?: string | null;
  target?: string | null;
  effect?: McpGrantEffect | null;
  removedCount?: number | null;
  note?: string | null;
}>;

export type McpGrantAuditResponse = Readonly<{
  revision: number;
  entries: readonly McpGrantAuditEntry[];
}>;

export type McpGrantsClient = Readonly<{
  list(args?: Readonly<{ agent?: string; provider?: string }>): Promise<McpGrantListResponse>;
  grant(
    args: Readonly<{ agent: string; target: string; note?: string; expectedRevision?: number }>,
  ): Promise<McpGrantMutationResponse>;
  revoke(
    args: Readonly<{ agent: string; target: string; note?: string; expectedRevision?: number }>,
  ): Promise<McpGrantMutationResponse>;
  reset(
    args: Readonly<{ agent: string; target?: string; expectedRevision?: number }>,
  ): Promise<McpGrantResetResponse>;
  effective(agent: string): Promise<McpGrantEffectiveResponse>;
  audit(limit?: number): Promise<McpGrantAuditResponse>;
  global(): Promise<McpGrantGlobalResponse>;
  setGlobal(
    args: Readonly<{
      target: string;
      enabled: boolean;
      note?: string;
      expectedRevision?: number;
    }>,
  ): Promise<McpGrantGlobalMutationResponse>;
  toolRequirements(
    args: Readonly<{
      agentId: string;
      projectId?: string | null;
      harness?: string | null;
      cwd?: string | null;
      role?: string | null;
    }>,
  ): Promise<AgentToolRequirementsResponse>;
}>;

function scopePayload(scope?: McpGrantsScope): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (scope?.expectedGatewayUrl?.trim()) {
    out.expectedGatewayUrl = scope.expectedGatewayUrl.trim();
  }
  if (scope?.expectedSourceGeneration?.trim()) {
    out.expectedSourceGeneration = scope.expectedSourceGeneration.trim();
  }
  return out;
}

export function createMcpGrantsClient(
  backend: McpGrantsBackend,
  scope?: McpGrantsScope,
): McpGrantsClient {
  const base = scopePayload(scope);
  const bridgeUi = () => getMcpGrantsBridgeUi(backend);
  return {
    list(args) {
      const ui = bridgeUi();
      if (ui?.isLocalBridgeMcpGrantsReadReady?.(scope)) {
        return ui.bridgeMcpGrants.list(args, scope);
      }
      if (ui?.shouldBlockGatewayMcpGrantsFallback?.(scope)) {
        return Promise.reject(
          Object.assign(
            new Error("Local Nexus MCP access is unavailable for this source."),
            { kind: "not_sent" },
          ),
        );
      }
      return backend.invoke<McpGrantListResponse>("mcp_grants_list", {
        ...base,
        ...(args?.agent ? { agent: args.agent } : {}),
        ...(args?.provider ? { provider: args.provider } : {}),
      });
    },
    grant(args) {
      const ui = bridgeUi();
      if (ui?.isLocalBridgeMcpGrantsWriteReady?.(scope)) {
        return ui.bridgeMcpGrants.grant(
          generateMcpGrantCallId("mcp-grant"),
          args,
          scope,
        );
      }
      if (ui?.shouldBlockGatewayMcpGrantsFallback?.(scope)) {
        return Promise.reject(
          Object.assign(
            new Error("Enable bridge sending to change MCP access without the Gateway."),
            { kind: "not_sent" },
          ),
        );
      }
      return backend.invoke<McpGrantMutationResponse>("mcp_grants_grant", {
        ...base,
        agent: args.agent,
        target: args.target,
        ...(args.note?.trim() ? { note: args.note.trim() } : {}),
        ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
      });
    },
    revoke(args) {
      const ui = bridgeUi();
      if (ui?.isLocalBridgeMcpGrantsWriteReady?.(scope)) {
        return ui.bridgeMcpGrants.revoke(
          generateMcpGrantCallId("mcp-revoke"),
          args,
          scope,
        );
      }
      if (ui?.shouldBlockGatewayMcpGrantsFallback?.(scope)) {
        return Promise.reject(
          Object.assign(
            new Error("Enable bridge sending to change MCP access without the Gateway."),
            { kind: "not_sent" },
          ),
        );
      }
      return backend.invoke<McpGrantMutationResponse>("mcp_grants_revoke", {
        ...base,
        agent: args.agent,
        target: args.target,
        ...(args.note?.trim() ? { note: args.note.trim() } : {}),
        ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
      });
    },
    reset(args) {
      const ui = bridgeUi();
      if (ui?.isLocalBridgeMcpGrantsWriteReady?.(scope)) {
        return ui.bridgeMcpGrants.reset(
          generateMcpGrantCallId("mcp-reset"),
          args,
          scope,
        );
      }
      if (ui?.shouldBlockGatewayMcpGrantsFallback?.(scope)) {
        return Promise.reject(
          Object.assign(
            new Error("Enable bridge sending to change MCP access without the Gateway."),
            { kind: "not_sent" },
          ),
        );
      }
      return backend.invoke<McpGrantResetResponse>("mcp_grants_reset", {
        ...base,
        agent: args.agent,
        ...(args.target ? { target: args.target } : {}),
        ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
      });
    },
    effective(agent) {
      const ui = bridgeUi();
      if (ui?.isLocalBridgeMcpGrantsReadReady?.(scope)) {
        return ui.bridgeMcpGrants.effective(agent, scope);
      }
      if (ui?.shouldBlockGatewayMcpGrantsFallback?.(scope)) {
        return Promise.reject(
          Object.assign(
            new Error("Local Nexus MCP access is unavailable for this source."),
            { kind: "not_sent" },
          ),
        );
      }
      return backend.invoke<McpGrantEffectiveResponse>("mcp_grants_effective", {
        ...base,
        agent,
      });
    },
    audit(limit = 50) {
      const ui = bridgeUi();
      if (ui?.isLocalBridgeMcpGrantsReadReady?.(scope)) {
        return ui.bridgeMcpGrants.audit(limit, scope);
      }
      if (ui?.shouldBlockGatewayMcpGrantsFallback?.(scope)) {
        return Promise.reject(
          Object.assign(
            new Error("Local Nexus MCP access is unavailable for this source."),
            { kind: "not_sent" },
          ),
        );
      }
      return backend.invoke<McpGrantAuditResponse>("mcp_grants_audit", {
        ...base,
        limit,
      });
    },
    global() {
      const ui = bridgeUi();
      if (ui?.isLocalBridgeMcpGrantsReadReady?.(scope)) {
        return ui.bridgeMcpGrants.global(scope);
      }
      if (ui?.shouldBlockGatewayMcpGrantsFallback?.(scope)) {
        return Promise.reject(
          Object.assign(
            new Error("Local Nexus MCP access is unavailable for this source."),
            { kind: "not_sent" },
          ),
        );
      }
      return backend.invoke<McpGrantGlobalResponse>("mcp_grants_global", {
        ...base,
      });
    },
    setGlobal(args) {
      const target = args.target.trim();
      if (!target || target === "*") {
        return Promise.reject(
          new Error("Global toggle target must be a provider or provider/tool (never '*')"),
        );
      }
      const ui = bridgeUi();
      if (ui?.isLocalBridgeMcpGrantsWriteReady?.(scope)) {
        return ui.bridgeMcpGrants.setGlobal(
          generateMcpGrantCallId("mcp-global"),
          { ...args, target },
          scope,
        );
      }
      if (ui?.shouldBlockGatewayMcpGrantsFallback?.(scope)) {
        return Promise.reject(
          Object.assign(
            new Error("Enable bridge sending to change MCP access without the Gateway."),
            { kind: "not_sent" },
          ),
        );
      }
      return backend.invoke<McpGrantGlobalMutationResponse>("mcp_grants_set_global", {
        ...base,
        target,
        enabled: args.enabled,
        ...(args.note?.trim() ? { note: args.note.trim() } : {}),
        ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
      });
    },
    toolRequirements(args) {
      return backend.invoke<AgentToolRequirementsResponse>("agent_tool_requirements", {
        agentId: args.agentId,
        ...(args.projectId?.trim() ? { projectId: args.projectId.trim() } : {}),
        ...(args.harness?.trim() ? { harness: args.harness.trim() } : {}),
        ...(args.cwd?.trim() ? { cwd: args.cwd.trim() } : {}),
        ...(args.role?.trim() ? { role: args.role.trim() } : {}),
        ...(scope?.expectedGatewayUrl?.trim()
          ? { expectedGatewayUrl: scope.expectedGatewayUrl.trim() }
          : {}),
      });
    },
  };
}

export function isEffectiveGrantLocked(
  item: Readonly<{ globalEnabled?: boolean; canGrantForAgent?: boolean }> | null | undefined,
): boolean {
  if (!item) return false;
  return item.globalEnabled === false || item.canGrantForAgent === false;
}

export function formatBlockedByReason(
  blockedBy?: string | null,
  globalEnabled?: boolean,
): string | null {
  if (globalEnabled === false || blockedBy === "global_provider") {
    return "Disabled globally in MCP Hub";
  }
  if (blockedBy === "global_tool") {
    return "Tool disabled globally in MCP Hub";
  }
  if (blockedBy === "agent_wildcard") {
    return "Blocked by agent wildcard deny (*)";
  }
  if (blockedBy === "agent_provider") {
    return "Blocked by server-level deny for this agent";
  }
  if (blockedBy === "agent_tool") {
    return "Denied for this agent";
  }
  return null;
}

export function formatDefaultPolicy(policy: string | null | undefined): string {
  if (policy === "allow_local") return "Allow local agents by default";
  if (policy === "deny_all") return "Deny all by default";
  return policy?.trim() || "Default policy";
}

export function overrideEffectForTarget(
  overrides: readonly McpGrantEntry[],
  target: string,
): McpGrantEffect | null {
  const found = overrides.find((entry) => entry.target === target);
  return found ? found.effect : null;
}

export function controlStateForTarget(
  overrides: readonly McpGrantEntry[],
  target: string,
): McpGrantControlState {
  return overrideEffectForTarget(overrides, target) ?? "default";
}

export type EffectiveAccessAnswer = Readonly<{
  allowed: boolean | null;
  verdict: "allow" | "deny" | "unknown";
  headline: string;
  detail: string;
  online: boolean | null;
  isOverride: boolean;
  matchedTarget: string | null;
  target: string;
  globalEnabled: boolean;
  blockedBy: string | null;
  canGrantForAgent: boolean;
}>;

/**
 * Format Nexus's authoritative `mcp_grants_effective` report into the
 * "Can X call Y?" explanation line without inventing local access rules.
 */
export function explainEffectiveAccess(
  effective: McpGrantEffectiveResponse,
  agentLabel: string,
  providerId: string,
  toolId?: string | null,
): EffectiveAccessAnswer {
  const cleanProvider = providerId.trim();
  const cleanTool = toolId?.trim() || "";
  const target = cleanTool ? `${cleanProvider}/${cleanTool}` : cleanProvider;
  const who = humanAgentName(agentLabel.trim() || effective.agentName, effective.agentId);
  const provider = effective.providers.find((p) => p.providerId === cleanProvider);

  if (provider) {
    if (cleanTool) {
      const tool = provider.tools.find((t) => t.toolId === cleanTool);
      if (tool) {
        const offlineNote = provider.online ? "" : " · provider offline";
        const matchedNote = tool.matchedTarget ? ` (${tool.matchedTarget})` : "";
        return {
          allowed: tool.allowed,
          verdict: tool.allowed ? "allow" : "deny",
          headline: tool.allowed
            ? `Yes — ${who} can call ${target}`
            : `No — ${who} cannot call ${target}`,
          detail: `${tool.reason}${matchedNote}${offlineNote}`,
          online: provider.online,
          isOverride: tool.isOverride,
          matchedTarget: tool.matchedTarget ?? null,
          target,
          globalEnabled: tool.globalEnabled ?? true,
          blockedBy: tool.blockedBy ?? null,
          canGrantForAgent: tool.canGrantForAgent ?? (tool.globalEnabled ?? true),
        };
      }
      return {
        allowed: null,
        verdict: "unknown",
        headline: `${target} is not reported on ${provider.displayName || cleanProvider}`,
        detail: provider.online
          ? "Nexus Hub did not report this tool for the provider."
          : "Provider is currently offline; tool list unavailable.",
        online: provider.online,
        isOverride: false,
        matchedTarget: null,
        target,
        globalEnabled: provider.globalEnabled ?? true,
        blockedBy: provider.blockedBy ?? null,
        canGrantForAgent: provider.canGrantForAgent ?? (provider.globalEnabled ?? true),
      };
    }

    const offlineNote = provider.online ? "" : " · provider offline";
    const matchedNote = provider.matchedTarget ? ` (${provider.matchedTarget})` : "";
    return {
      allowed: provider.allowed,
      verdict: provider.allowed ? "allow" : "deny",
      headline: provider.allowed
        ? `Yes — ${who} can access ${provider.displayName || cleanProvider}`
        : `No — ${who} cannot access ${provider.displayName || cleanProvider}`,
      detail: `${provider.reason}${matchedNote}${offlineNote}`,
      online: provider.online,
      isOverride: provider.isOverride,
      matchedTarget: provider.matchedTarget ?? null,
      target,
      globalEnabled: provider.globalEnabled ?? true,
      blockedBy: provider.blockedBy ?? null,
      canGrantForAgent: provider.canGrantForAgent ?? (provider.globalEnabled ?? true),
    };
  }

  // Hub offline or provider not currently registered: report honestly without inventing policy.
  const exact = effective.overrides.find((o) => o.target === target);
  if (exact) {
    return {
      allowed: exact.effect === "allow",
      verdict: exact.effect,
      headline:
        exact.effect === "allow"
          ? `Override allows ${who} on ${target} (provider not online)`
          : `Override denies ${who} on ${target} (provider not online)`,
      detail: `Explicit ${exact.effect} rule saved in Nexus (${exact.target}). Hub did not report this provider as connected.`,
      online: false,
      isOverride: true,
      matchedTarget: exact.target,
      target,
      globalEnabled: true,
      blockedBy: null,
      canGrantForAgent: true,
    };
  }
  return {
    allowed: null,
    verdict: "unknown",
    headline: `No live Hub report for ${target}`,
    detail: `Default policy is ${formatDefaultPolicy(effective.defaultPolicy).toLowerCase()}; start or connect the provider in Nexus MCP Hub to inspect live tools.`,
    online: null,
    isOverride: false,
    matchedTarget: null,
    target,
    globalEnabled: true,
    blockedBy: null,
    canGrantForAgent: true,
  };
}

export type ToolCatalogProvider = Readonly<{
  providerId: string;
  displayName: string;
  online: boolean;
  tools: readonly string[];
}>;

/** Merge live Hub providers with any targets referenced in explicit Nexus grants. */
export function buildToolCatalog(
  effectiveReports: readonly McpGrantEffectiveResponse[],
  grants: readonly McpGrantEntry[],
): readonly ToolCatalogProvider[] {
  const map = new Map<string, { displayName: string | null; online: boolean; tools: Set<string> }>();
  const ensure = (providerId: string, displayName?: string, online = false) => {
    const cleanName = typeof displayName === "string" && displayName.trim().length > 0 ? displayName.trim() : null;
    const existing = map.get(providerId);
    if (existing) {
      if (cleanName && existing.displayName === null) existing.displayName = cleanName;
      if (online) existing.online = true;
      return existing;
    }
    const next = { displayName: cleanName, online, tools: new Set<string>() };
    map.set(providerId, next);
    return next;
  };

  for (const report of effectiveReports) {
    for (const provider of report.providers) {
      const entry = ensure(provider.providerId, provider.displayName, provider.online);
      for (const tool of provider.tools) {
        if (tool.toolId) entry.tools.add(tool.toolId);
      }
    }
    for (const ov of report.overrides) {
      addTargetToCatalog(ensure, ov.target);
    }
  }
  for (const grant of grants) {
    addTargetToCatalog(ensure, grant.target);
  }

  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([providerId, item]) => ({
      providerId,
      displayName: humanProviderName(item.displayName, providerId),
      online: item.online,
      tools: [...item.tools].sort((a, b) => a.localeCompare(b)),
    }));
}

function addTargetToCatalog(
  ensure: (providerId: string, displayName?: string, online?: boolean) => { tools: Set<string> },
  target: string,
) {
  const clean = target.trim();
  if (!clean || clean === "*") return;
  const slash = clean.indexOf("/");
  if (slash > 0) {
    const providerId = clean.slice(0, slash).trim();
    const toolId = clean.slice(slash + 1).trim();
    if (providerId) {
      const entry = ensure(providerId);
      if (toolId) entry.tools.add(toolId);
    }
    return;
  }
  ensure(clean);
}

export function formatAuditOp(entry: McpGrantAuditEntry): {
  label: string;
  tone: "good" | "warning" | "default";
} {
  if (entry.op === "grant") return { label: "Allowed", tone: "good" };
  if (entry.op === "revoke") return { label: "Denied", tone: "warning" };
  if (entry.op === "reset") return { label: "Reset", tone: "default" };
  return { label: entry.op, tone: "default" };
}

export function formatAuditTarget(entry: McpGrantAuditEntry): string {
  if (entry.target) return entry.target;
  if (entry.op === "reset") {
    const count = entry.removedCount ?? 0;
    return count === 1 ? "All overrides (1 removed)" : `All overrides (${count} removed)`;
  }
  return "All providers";
}

export function formatAuditTimestamp(stamp: number): string {
  if (!Number.isFinite(stamp) || stamp <= 0) return "";
  const ms = stamp < 1e11 ? stamp * 1000 : stamp;
  return new Date(ms).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatMcpGrantsError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const clean = raw.trim();
  if (!clean) return "MCP access is unavailable right now.";
  if (/403|local operator authority|local human operator/i.test(clean)) {
    return "MCP access grants require local operator authority on this machine.";
  }
  if (/409|revision|conflict/i.test(clean)) {
    return "Grants changed elsewhere. Refreshed to the latest revision — please retry.";
  }
  if (/unreachable|ECONNREFUSED|offline/i.test(clean)) {
    return "Nexus Gateway is unreachable. Reconnect to inspect or edit MCP access.";
  }
  return clean;
}
