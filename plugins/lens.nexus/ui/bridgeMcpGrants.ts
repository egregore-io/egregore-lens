// Local bridge MCP Hub access grants data path (reads + signed mutations + live
// refresh) without Gateway.
// Reads `core.query "mcp_hub.list"`, `"mcp_hub.effective"`, `"mcp_hub.audit"`,
// and `"mcp_hub.global"`, sends operator-signed `live.command` `"mcp_hub.grant"`,
// `"mcp_hub.revoke"`, `"mcp_hub.reset"`, and `"mcp_hub.set_global"`, and renews
// strictly on pushed `live.mcp_grants` bridge events (coalesced, zero timers).

import type { BridgeLiveHub, BridgeLiveHubEvent } from "./bridgeChatReader";
import {
  classifyBridgeCommandError,
  parseBridgeCommandOutcome,
  type BridgeCommandOutcome,
} from "./bridgeCommands";
import type {
  McpGrantAuditResponse,
  McpGrantEffectiveResponse,
  McpGrantGlobalMutationResponse,
  McpGrantGlobalResponse,
  McpGrantListResponse,
  McpGrantMutationResponse,
  McpGrantResetResponse,
  McpGrantsBackend,
  McpHubChangedDetail,
} from "./mcpGrantsApi";
import type { NexusUi } from "./runtime";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function assertBridgeGrantCommandOk(
  outcome: BridgeCommandOutcome,
  fallbackMessage: string,
): unknown {
  if (outcome.status === "done" || outcome.status === "already_settled") {
    return outcome.result;
  }
  const message =
    "message" in outcome && typeof outcome.message === "string" && outcome.message.trim()
      ? outcome.message
      : fallbackMessage;
  const err = new Error(message);
  (err as { kind?: string }).kind = outcome.status;
  throw err;
}

let grantCallCounter = 0;

export function generateMcpGrantCallId(prefix: string): string {
  grantCallCounter += 1;
  const rand =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${grantCallCounter}-${rand}`;
}

export function isLocalOrBridgeGatewayUrl(url?: string | null): boolean {
  const clean = url?.trim();
  if (!clean) return true;
  if (clean === "bridge://local") return true;
  try {
    const parsed = new URL(clean);
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

const uiByBackend = new WeakMap<McpGrantsBackend, NexusUi>();

export function registerMcpGrantsBridgeUi(
  backend: McpGrantsBackend,
  ui: NexusUi,
): void {
  uiByBackend.set(backend, ui);
}

export function getMcpGrantsBridgeUi(
  backend: McpGrantsBackend,
): NexusUi | undefined {
  return uiByBackend.get(backend);
}

export class BridgeMcpGrantsClient {
  constructor(private readonly hub: BridgeLiveHub) {}

  isReadAvailable(): boolean {
    return this.hub.isAvailable() && this.hub.hasCapability("mcp_grants");
  }

  isWriteAvailable(): boolean {
    return (
      this.isReadAvailable() &&
      this.hub.hasCapability("send") &&
      this.hub.hasCapability("operator_proof")
    );
  }

  async list(args?: { agent?: string; provider?: string }): Promise<McpGrantListResponse> {
    if (!this.isReadAvailable()) {
      throw Object.assign(new Error("The local Nexus bridge MCP grants view is not connected"), {
        kind: "not_sent",
      });
    }
    const params: Record<string, unknown> = {};
    if (args?.agent?.trim()) params.agent = args.agent.trim();
    if (args?.provider?.trim()) params.provider = args.provider.trim();
    const raw = await this.hub.request("core.query", {
      method: "mcp_hub.list",
      params,
    });
    const obj = asRecord(raw);
    if (!obj || !Array.isArray(obj.grants)) {
      throw new Error("Unexpected MCP grants list response from local Nexus bridge.");
    }
    return raw as McpGrantListResponse;
  }

  async effective(agent: string): Promise<McpGrantEffectiveResponse> {
    if (!this.isReadAvailable()) {
      throw Object.assign(new Error("The local Nexus bridge MCP grants view is not connected"), {
        kind: "not_sent",
      });
    }
    const raw = await this.hub.request("core.query", {
      method: "mcp_hub.effective",
      params: { agent: agent.trim() },
    });
    const obj = asRecord(raw);
    if (!obj || !Array.isArray(obj.providers)) {
      throw new Error("Unexpected MCP effective grants response from local Nexus bridge.");
    }
    return raw as McpGrantEffectiveResponse;
  }

  async audit(limit = 50): Promise<McpGrantAuditResponse> {
    if (!this.isReadAvailable()) {
      throw Object.assign(new Error("The local Nexus bridge MCP grants view is not connected"), {
        kind: "not_sent",
      });
    }
    const raw = await this.hub.request("core.query", {
      method: "mcp_hub.audit",
      params: { limit },
    });
    const obj = asRecord(raw);
    if (!obj || !Array.isArray(obj.entries)) {
      throw new Error("Unexpected MCP grants audit response from local Nexus bridge.");
    }
    return raw as McpGrantAuditResponse;
  }

  async global(): Promise<McpGrantGlobalResponse> {
    if (!this.isReadAvailable()) {
      throw Object.assign(new Error("The local Nexus bridge MCP grants view is not connected"), {
        kind: "not_sent",
      });
    }
    const raw = await this.hub.request("core.query", {
      method: "mcp_hub.global",
      params: {},
    });
    const obj = asRecord(raw);
    if (!obj || !Array.isArray(obj.providers)) {
      throw new Error("Unexpected MCP global grants response from local Nexus bridge.");
    }
    return raw as McpGrantGlobalResponse;
  }

  private async runSignedCommand(
    callId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<BridgeCommandOutcome> {
    if (!this.isWriteAvailable()) {
      return {
        status: "not_sent",
        callId,
        message: "The local Nexus bridge is not connected for MCP grant changes; the command was not sent",
      };
    }
    try {
      const raw = await this.hub.request("live.command", {
        callId,
        method,
        params,
      });
      return parseBridgeCommandOutcome(callId, raw);
    } catch (error) {
      return classifyBridgeCommandError(callId, error);
    }
  }

  async grant(
    callId: string,
    args: { agent: string; target: string; note?: string; expectedRevision?: number },
  ): Promise<McpGrantMutationResponse> {
    const params: Record<string, unknown> = {
      agent: args.agent.trim(),
      target: args.target.trim(),
    };
    if (args.note?.trim()) params.note = args.note.trim();
    if (args.expectedRevision !== undefined) params.expectedRevision = args.expectedRevision;
    const outcome = await this.runSignedCommand(callId.trim(), "mcp_hub.grant", params);
    return assertBridgeGrantCommandOk(
      outcome,
      "Could not grant MCP tool access.",
    ) as McpGrantMutationResponse;
  }

  async revoke(
    callId: string,
    args: { agent: string; target: string; note?: string; expectedRevision?: number },
  ): Promise<McpGrantMutationResponse> {
    const params: Record<string, unknown> = {
      agent: args.agent.trim(),
      target: args.target.trim(),
    };
    if (args.note?.trim()) params.note = args.note.trim();
    if (args.expectedRevision !== undefined) params.expectedRevision = args.expectedRevision;
    const outcome = await this.runSignedCommand(callId.trim(), "mcp_hub.revoke", params);
    return assertBridgeGrantCommandOk(
      outcome,
      "Could not revoke MCP tool access.",
    ) as McpGrantMutationResponse;
  }

  async reset(
    callId: string,
    args: { agent: string; target?: string; expectedRevision?: number },
  ): Promise<McpGrantResetResponse> {
    const params: Record<string, unknown> = {
      agent: args.agent.trim(),
    };
    if (args.target?.trim()) params.target = args.target.trim();
    if (args.expectedRevision !== undefined) params.expectedRevision = args.expectedRevision;
    const outcome = await this.runSignedCommand(callId.trim(), "mcp_hub.reset", params);
    return assertBridgeGrantCommandOk(
      outcome,
      "Could not reset MCP tool access.",
    ) as McpGrantResetResponse;
  }

  async setGlobal(
    callId: string,
    args: { target: string; enabled: boolean; note?: string; expectedRevision?: number },
  ): Promise<McpGrantGlobalMutationResponse> {
    const target = args.target.trim();
    if (!target || target === "*") {
      throw new Error("Global toggle target must be a provider or provider/tool (never '*')");
    }
    const params: Record<string, unknown> = {
      target,
      enabled: args.enabled,
    };
    if (args.note?.trim()) params.note = args.note.trim();
    if (args.expectedRevision !== undefined) params.expectedRevision = args.expectedRevision;
    const outcome = await this.runSignedCommand(callId.trim(), "mcp_hub.set_global", params);
    return assertBridgeGrantCommandOk(
      outcome,
      "Could not update global MCP switch.",
    ) as McpGrantGlobalMutationResponse;
  }

  subscribeChanged(listener: (detail: McpHubChangedDetail) => void): () => void {
    let pending: McpHubChangedDetail | null = null;
    const schedule = (detail: McpHubChangedDetail) => {
      const first = pending === null;
      pending = detail;
      if (!first) return;
      queueMicrotask(() => {
        const next = pending;
        pending = null;
        if (next) listener(next);
      });
    };
    return this.hub.onBridgeEvent((event: BridgeLiveHubEvent) => {
      if (event.type === "gap") {
        schedule({ scope: "grants", resync: true });
        return;
      }
      if (event.type === "event" && event.event === "live.mcp_grants") {
        const frame = asRecord(event.data);
        const obj = asRecord(frame?.data) ?? frame;
        schedule({
          scope: asNonEmptyString(obj?.scope) ?? "grants",
          revision: typeof obj?.revision === "number" ? obj.revision : undefined,
          agentId: asNonEmptyString(obj?.agentId) ?? undefined,
          op: asNonEmptyString(obj?.op) ?? undefined,
        });
      }
    });
  }
}
