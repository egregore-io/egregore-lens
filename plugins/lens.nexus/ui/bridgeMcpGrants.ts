// Local Nexus SDK MCP Hub access grants data path (reads + durable operator
// commands + live refresh) without Gateway.
// Reads and writes go exclusively through the local Nexus SDK `ToolRight`
// object over `ctx.nexus.connect()`, while live refresh hints stay on pushed
// `live.mcp_grants` bridge events (coalesced, zero timers).

import {
  Agent,
  ToolRight,
  canonicalToolRightTarget,
  type Answer,
  type ObjectBinding,
} from "@egregore/nexus-sdk/objects";
import type { BridgeLiveHub, BridgeLiveHubEvent } from "./bridgeChatReader";
import { isBridgeFeatureEnabled } from "./bridgeSwitches";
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

const LOCAL_BRIDGE_AUTHORITY = "bridge://local";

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

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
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
  if (clean === LOCAL_BRIDGE_AUTHORITY) return true;
  try {
    const parsed = new URL(clean);
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export type BridgeMcpGrantsGatewayStatus = Readonly<{
  configured?: boolean;
  connected?: boolean;
  gatewayUrl?: string | null;
  localGatewayUrl?: string | null;
  recordingMode?: string | null;
  nodeId?: string | null;
  sourceGeneration?: string | null;
}>;

export type BridgeMcpGrantsOptions = Readonly<{
  connectNexus?: () => Promise<ObjectBinding>;
  storage?: Storage | null;
  isReplacingAuthority?: () => boolean;
  getSourceSignature?: () => string;
}>;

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
  private readonly connectNexus?: () => Promise<ObjectBinding>;
  private readonly storage: Storage | null | undefined;
  private readonly isReplacingAuthority: () => boolean;
  private readonly getSourceSignature: () => string;
  private agentBindState: {
    binding: ObjectBinding;
    source: string;
    agents: Set<string>;
    inFlight: Promise<Answer<unknown>> | null;
  } | null = null;
  private globalBindState: {
    binding: ObjectBinding;
    source: string;
    targets: Set<string>;
    inFlight: Promise<Answer<unknown>> | null;
  } | null = null;

  constructor(
    private readonly hub: BridgeLiveHub,
    private readonly getGatewayStatus?: () => BridgeMcpGrantsGatewayStatus | null | undefined,
    private readonly getBridgeNodeId?: () => string | null | undefined,
    options?: BridgeMcpGrantsOptions,
  ) {
    this.connectNexus = options?.connectNexus;
    this.storage = options?.storage;
    this.isReplacingAuthority = options?.isReplacingAuthority ?? (() => false);
    this.getSourceSignature =
      options?.getSourceSignature ?? (() => this.defaultSourceSignature());
  }

  private defaultSourceSignature(): string {
    const status = this.getGatewayStatus?.();
    return [
      this.isReplacingAuthority() ? "1" : "0",
      status?.connected ? "1" : "0",
      status?.recordingMode ?? "",
      status?.gatewayUrl?.trim() ?? "",
      status?.localGatewayUrl?.trim() ?? "",
      status?.nodeId?.trim() ?? "",
      status?.sourceGeneration?.trim() ?? "",
    ].join("\0");
  }

  private isConfirmedLocalAuthority(expectedGatewayUrl?: string | null): boolean {
    if (this.isReplacingAuthority()) return false;
    const status = this.getGatewayStatus?.();
    if (!status) return false;
    const gatewayUrl = status.gatewayUrl?.trim() ?? "";
    const localGatewayUrl = status.localGatewayUrl?.trim() ?? "";
    const bridgeMode =
      status.recordingMode === "bridge" || gatewayUrl === LOCAL_BRIDGE_AUTHORITY;
    const bridgeNodeId = this.getBridgeNodeId?.()?.trim() ?? "";
    const statusNodeId = status.nodeId?.trim() ?? "";
    const activeLocal =
      bridgeMode ||
      Boolean(
        gatewayUrl &&
          localGatewayUrl &&
          normalizeUrl(gatewayUrl) === normalizeUrl(localGatewayUrl),
      ) ||
      Boolean(bridgeNodeId && statusNodeId && bridgeNodeId === statusNodeId);
    if (!activeLocal) return false;
    const expected = expectedGatewayUrl?.trim() ?? "";
    if (!expected) return true;
    const normalizedExpected = normalizeUrl(expected);
    if (normalizedExpected === LOCAL_BRIDGE_AUTHORITY) {
      return bridgeMode;
    }
    if (localGatewayUrl && normalizedExpected === normalizeUrl(localGatewayUrl)) {
      return true;
    }
    if (gatewayUrl && normalizedExpected === normalizeUrl(gatewayUrl)) {
      return true;
    }
    return false;
  }

  isReadAvailable(expectedGatewayUrl?: string | null): boolean {
    return (
      typeof this.connectNexus === "function" &&
      this.isConfirmedLocalAuthority(expectedGatewayUrl)
    );
  }

  isWriteAvailable(expectedGatewayUrl?: string | null): boolean {
    return (
      this.isReadAvailable(expectedGatewayUrl) &&
      isBridgeFeatureEnabled("send", this.storage)
    );
  }

  /**
   * Blocks Gateway HTTP fallback whenever this window targets confirmed local
   * Nexus authority OR authority is mid-transition (even when no SDK connector
   * is mounted yet).
   */
  shouldBlockGatewayFallback(expectedGatewayUrl?: string | null): boolean {
    if (this.isReplacingAuthority()) return true;
    return this.isReadAvailable(expectedGatewayUrl);
  }

  private assertSourceUnchanged(
    startSource: string,
    expectedGatewayUrl?: string | null,
  ): void {
    if (
      this.isReplacingAuthority() ||
      this.getSourceSignature() !== startSource ||
      !this.isConfirmedLocalAuthority(expectedGatewayUrl)
    ) {
      throw Object.assign(new Error("Nexus source changed while accessing MCP access."), {
        kind: "not_sent",
      });
    }
  }

  private async runSdk<T>(
    label: string,
    op: (binding: ObjectBinding, assertStillValid: () => void) => Promise<Answer<T>>,
    options?: { mutation?: boolean; expectedGatewayUrl?: string | null },
  ): Promise<Answer<T>> {
    const expectedGatewayUrl = options?.expectedGatewayUrl;
    if (this.isReplacingAuthority()) {
      throw Object.assign(
        new Error("Nexus source is switching while accessing MCP access."),
        { kind: "not_sent" },
      );
    }
    if (options?.mutation && !this.isWriteAvailable(expectedGatewayUrl)) {
      throw Object.assign(
        new Error("Enable bridge sending to change MCP access without the Gateway."),
        { kind: "not_sent" },
      );
    }
    if (!this.isReadAvailable(expectedGatewayUrl) || !this.connectNexus) {
      throw Object.assign(
        new Error(`Local Nexus MCP access is unavailable for ${label}.`),
        { kind: "not_sent" },
      );
    }
    const startSource = this.getSourceSignature();
    const assertStillValid = () => {
      this.assertSourceUnchanged(startSource, expectedGatewayUrl);
      if (options?.mutation && !this.isWriteAvailable(expectedGatewayUrl)) {
        throw Object.assign(
          new Error("Enable bridge sending to change MCP access without the Gateway."),
          { kind: "not_sent" },
        );
      }
    };
    const binding = await this.connectNexus();
    assertStillValid();
    const answer = await op(binding, assertStillValid);
    this.assertSourceUnchanged(startSource, expectedGatewayUrl);
    return answer;
  }

  private requireDone<T>(answer: Answer<T>, fallbackMessage: string): T {
    if (answer.state === "done") return answer.value;
    if (answer.state === "refused") {
      throw Object.assign(new Error(answer.reason || fallbackMessage), { kind: "refused" });
    }
    if (answer.state === "unknown") {
      throw Object.assign(new Error(fallbackMessage), { kind: "unknown" });
    }
    throw Object.assign(new Error(fallbackMessage), { kind: "not_sent" });
  }

  async list(
    args?: { agent?: string; provider?: string },
    expectedGatewayUrl?: string | null,
  ): Promise<McpGrantListResponse> {
    const filter: { agent?: string; provider?: string } = {};
    if (args?.agent?.trim()) filter.agent = args.agent.trim();
    if (args?.provider?.trim()) filter.provider = args.provider.trim();
    const answer = await this.runSdk(
      "list",
      (binding) => ToolRight.list(binding, filter),
      { expectedGatewayUrl },
    );
    return this.requireDone(
      answer,
      "Local Nexus could not list MCP access grants.",
    ) as McpGrantListResponse;
  }

  async effective(
    agent: string,
    expectedGatewayUrl?: string | null,
  ): Promise<McpGrantEffectiveResponse> {
    const cleanAgent = agent.trim();
    const answer = await this.runSdk(
      "effective",
      (binding) => ToolRight.effective(binding, cleanAgent),
      { expectedGatewayUrl },
    );
    return this.requireDone(
      answer,
      "Local Nexus could not read effective MCP access.",
    ) as McpGrantEffectiveResponse;
  }

  async audit(
    limit = 50,
    expectedGatewayUrl?: string | null,
  ): Promise<McpGrantAuditResponse> {
    const answer = await this.runSdk(
      "audit",
      (binding) => ToolRight.audit(binding, { limit }),
      { expectedGatewayUrl },
    );
    return this.requireDone(
      answer,
      "Local Nexus could not read MCP access history.",
    ) as McpGrantAuditResponse;
  }

  private async ensureAgentBound(
    binding: ObjectBinding,
    source: string,
    agentId: string,
  ): Promise<Answer<unknown>> {
    if (
      this.agentBindState &&
      this.agentBindState.binding === binding &&
      this.agentBindState.source === source
    ) {
      if (this.agentBindState.agents.has(agentId)) {
        return { state: "done", callId: "bound-agent", value: undefined };
      }
      if (this.agentBindState.inFlight) {
        const res = await this.agentBindState.inFlight;
        if (res.state !== "done" || this.agentBindState?.agents.has(agentId)) {
          return res;
        }
      }
    }
    const state = {
      binding,
      source,
      agents: new Set<string>(),
      inFlight: null as Promise<Answer<unknown>> | null,
    };
    const run = Agent.list(binding).then((roster) => {
      if (roster.state === "done") {
        for (const row of roster.value.agents) {
          if (typeof row.agentId === "string" && row.agentId.trim()) {
            state.agents.add(row.agentId.trim());
          }
        }
      } else if (this.agentBindState === state) {
        this.agentBindState = null;
      }
      state.inFlight = null;
      return roster;
    });
    state.inFlight = run;
    this.agentBindState = state;
    return run;
  }

  private async ensureGlobalBound(
    binding: ObjectBinding,
    source: string,
    target: string,
  ): Promise<Answer<unknown>> {
    const canonical = canonicalToolRightTarget(target);
    if (
      this.globalBindState &&
      this.globalBindState.binding === binding &&
      this.globalBindState.source === source
    ) {
      if (this.globalBindState.targets.has(canonical)) {
        return { state: "done", callId: "bound-global", value: undefined };
      }
      if (this.globalBindState.inFlight) {
        const res = await this.globalBindState.inFlight;
        if (res.state !== "done" || this.globalBindState?.targets.has(canonical)) {
          return res;
        }
      }
    }
    const state = {
      binding,
      source,
      targets: new Set<string>(),
      inFlight: null as Promise<Answer<unknown>> | null,
    };
    const run = ToolRight.global(binding).then((snap) => {
      if (snap.state === "done") {
        for (const item of ToolRight.globalTargets(snap.value)) {
          state.targets.add(item);
        }
      } else if (this.globalBindState === state) {
        this.globalBindState = null;
      }
      state.inFlight = null;
      return snap;
    });
    state.inFlight = run;
    this.globalBindState = state;
    return run;
  }

  async global(expectedGatewayUrl?: string | null): Promise<McpGrantGlobalResponse> {
    const answer = await this.runSdk(
      "global",
      async (binding) => {
        const source = this.getSourceSignature();
        const snap = await ToolRight.global(binding);
        if (snap.state === "done") {
          this.globalBindState = {
            binding,
            source,
            targets: new Set(ToolRight.globalTargets(snap.value)),
            inFlight: null,
          };
        } else if (this.globalBindState?.binding === binding) {
          this.globalBindState = null;
        }
        return snap;
      },
      { expectedGatewayUrl },
    );
    return this.requireDone(
      answer,
      "Local Nexus could not read global MCP switches.",
    ) as McpGrantGlobalResponse;
  }

  async grant(
    callId: string,
    args: { agent: string; target: string; note?: string; expectedRevision?: number },
    expectedGatewayUrl?: string | null,
  ): Promise<McpGrantMutationResponse> {
    const cleanAgent = args.agent.trim();
    const cleanTarget = args.target.trim();
    const answer = await this.runSdk(
      "grant",
      async (binding, assertStillValid) => {
        const roster = await this.ensureAgentBound(binding, this.getSourceSignature(), cleanAgent);
        if (roster.state !== "done") {
          return roster.state === "refused"
            ? roster
            : { state: "not_reached" as const, callId: roster.callId };
        }
        assertStillValid();
        return new ToolRight(binding, { agentId: cleanAgent }).grant(cleanTarget, {
          ...(args.note?.trim() ? { note: args.note.trim() } : {}),
          ...(args.expectedRevision !== undefined
            ? { expectedRevision: args.expectedRevision }
            : {}),
          callId: callId.trim(),
        });
      },
      { mutation: true, expectedGatewayUrl },
    );
    return this.requireDone(
      answer,
      "Could not grant MCP tool access.",
    ) as McpGrantMutationResponse;
  }

  async revoke(
    callId: string,
    args: { agent: string; target: string; note?: string; expectedRevision?: number },
    expectedGatewayUrl?: string | null,
  ): Promise<McpGrantMutationResponse> {
    const cleanAgent = args.agent.trim();
    const cleanTarget = args.target.trim();
    const answer = await this.runSdk(
      "revoke",
      async (binding, assertStillValid) => {
        const roster = await this.ensureAgentBound(binding, this.getSourceSignature(), cleanAgent);
        if (roster.state !== "done") {
          return roster.state === "refused"
            ? roster
            : { state: "not_reached" as const, callId: roster.callId };
        }
        assertStillValid();
        return new ToolRight(binding, { agentId: cleanAgent }).revoke(cleanTarget, {
          ...(args.note?.trim() ? { note: args.note.trim() } : {}),
          ...(args.expectedRevision !== undefined
            ? { expectedRevision: args.expectedRevision }
            : {}),
          callId: callId.trim(),
        });
      },
      { mutation: true, expectedGatewayUrl },
    );
    return this.requireDone(
      answer,
      "Could not revoke MCP tool access.",
    ) as McpGrantMutationResponse;
  }

  async reset(
    callId: string,
    args: { agent: string; target?: string; expectedRevision?: number },
    expectedGatewayUrl?: string | null,
  ): Promise<McpGrantResetResponse> {
    const cleanAgent = args.agent.trim();
    const answer = await this.runSdk(
      "reset",
      async (binding, assertStillValid) => {
        const roster = await this.ensureAgentBound(binding, this.getSourceSignature(), cleanAgent);
        if (roster.state !== "done") {
          return roster.state === "refused"
            ? roster
            : { state: "not_reached" as const, callId: roster.callId };
        }
        assertStillValid();
        return new ToolRight(binding, { agentId: cleanAgent }).reset({
          ...(args.target?.trim() ? { target: args.target.trim() } : {}),
          ...(args.expectedRevision !== undefined
            ? { expectedRevision: args.expectedRevision }
            : {}),
          callId: callId.trim(),
        });
      },
      { mutation: true, expectedGatewayUrl },
    );
    return this.requireDone(
      answer,
      "Could not reset MCP tool access.",
    ) as McpGrantResetResponse;
  }

  async setGlobal(
    callId: string,
    args: { target: string; enabled: boolean; note?: string; expectedRevision?: number },
    expectedGatewayUrl?: string | null,
  ): Promise<McpGrantGlobalMutationResponse> {
    const target = args.target.trim();
    if (!target || target === "*") {
      throw new Error("Global toggle target must be a provider or provider/tool (never '*')");
    }
    const answer = await this.runSdk(
      "setGlobal",
      async (binding, assertStillValid) => {
        const globalSnap = await this.ensureGlobalBound(binding, this.getSourceSignature(), target);
        if (globalSnap.state !== "done") {
          return globalSnap.state === "refused"
            ? globalSnap
            : { state: "not_reached" as const, callId: globalSnap.callId };
        }
        assertStillValid();
        return ToolRight.setGlobal(binding, target, args.enabled, {
          ...(args.note?.trim() ? { note: args.note.trim() } : {}),
          ...(args.expectedRevision !== undefined
            ? { expectedRevision: args.expectedRevision }
            : {}),
          callId: callId.trim(),
        });
      },
      { mutation: true, expectedGatewayUrl },
    );
    return this.requireDone(
      answer,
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
