/**
 * Thin typed client and pure presentation helpers for Nexus-owned MCP Hub
 * access grants (T-921 / T-1156).
 *
 * Grants live strictly in the Nexus daemon (`GET/POST /api/v1/mcp/grants*`);
 * Lens stores zero grant state and evaluates zero policy locally.
 */

export type McpGrantEffect = "allow" | "deny";
export type McpGrantControlState = "allow" | "deny" | "default";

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
  tools: readonly McpGrantEffectiveTool[];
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
  return {
    list(args) {
      return backend.invoke<McpGrantListResponse>("mcp_grants_list", {
        ...base,
        ...(args?.agent ? { agent: args.agent } : {}),
        ...(args?.provider ? { provider: args.provider } : {}),
      });
    },
    grant(args) {
      return backend.invoke<McpGrantMutationResponse>("mcp_grants_grant", {
        ...base,
        agent: args.agent,
        target: args.target,
        ...(args.note?.trim() ? { note: args.note.trim() } : {}),
        ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
      });
    },
    revoke(args) {
      return backend.invoke<McpGrantMutationResponse>("mcp_grants_revoke", {
        ...base,
        agent: args.agent,
        target: args.target,
        ...(args.note?.trim() ? { note: args.note.trim() } : {}),
        ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
      });
    },
    reset(args) {
      return backend.invoke<McpGrantResetResponse>("mcp_grants_reset", {
        ...base,
        agent: args.agent,
        ...(args.target ? { target: args.target } : {}),
        ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
      });
    },
    effective(agent) {
      return backend.invoke<McpGrantEffectiveResponse>("mcp_grants_effective", {
        ...base,
        agent,
      });
    },
    audit(limit = 50) {
      return backend.invoke<McpGrantAuditResponse>("mcp_grants_audit", {
        ...base,
        limit,
      });
    },
  };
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
  const who = agentLabel.trim() || effective.agentName || effective.agentId;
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
  const map = new Map<string, { displayName: string; online: boolean; tools: Set<string> }>();
  const ensure = (providerId: string, displayName?: string, online = false) => {
    const existing = map.get(providerId);
    if (existing) {
      if (displayName && existing.displayName === providerId) existing.displayName = displayName;
      if (online) existing.online = true;
      return existing;
    }
    const next = { displayName: displayName || providerId, online, tools: new Set<string>() };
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
      displayName: item.displayName,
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
