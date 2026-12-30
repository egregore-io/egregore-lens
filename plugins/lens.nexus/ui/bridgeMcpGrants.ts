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

export type BridgeMcpGrantsTargetScope =
  | string
  | null
  | undefined
  | Readonly<{
      expectedGatewayUrl?: string | null;
      expectedSourceGeneration?: string | null;
    }>;

function unpackTargetScope(scope?: BridgeMcpGrantsTargetScope): {
  expectedGatewayUrl: string;
  expectedSourceGeneration: string;
} {
  if (typeof scope === "string") {
    return { expectedGatewayUrl: scope.trim(), expectedSourceGeneration: "" };
  }
  return {
    expectedGatewayUrl: scope?.expectedGatewayUrl?.trim() ?? "",
    expectedSourceGeneration: scope?.expectedSourceGeneration?.trim() ?? "",
  };
}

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
  private agentWave: {
    binding: ObjectBinding;
    source: string;
    agents: Set<string>;
    inFlight: Promise<Answer<unknown>> | null;
    activeWrites: number;
  } | null = null;
  private globalWave: {
    binding: ObjectBinding;
    source: string;
    targets: Set<string>;
    inFlight: Promise<Answer<unknown>> | null;
    activeWrites: number;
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

  private isConfirmedLocalAuthority(scope?: BridgeMcpGrantsTargetScope): boolean {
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
    const { expectedGatewayUrl } = unpackTargetScope(scope);
    if (!expectedGatewayUrl) return true;
    const normalizedExpected = normalizeUrl(expectedGatewayUrl);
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

  private matchesPinnedGeneration(scope?: BridgeMcpGrantsTargetScope): boolean {
    const { expectedSourceGeneration } = unpackTargetScope(scope);
    if (!expectedSourceGeneration) return true;
    const liveGeneration = this.getGatewayStatus?.()?.sourceGeneration?.trim() ?? "";
    return Boolean(liveGeneration && liveGeneration === expectedSourceGeneration);
  }

  isReadAvailable(scope?: BridgeMcpGrantsTargetScope): boolean {
    return (
      typeof this.connectNexus === "function" &&
      this.isConfirmedLocalAuthority(scope) &&
      this.matchesPinnedGeneration(scope)
    );
  }

  isWriteAvailable(scope?: BridgeMcpGrantsTargetScope): boolean {
    return (
      this.isReadAvailable(scope) &&
      isBridgeFeatureEnabled("send", this.storage)
    );
  }

  /**
   * Blocks Gateway HTTP fallback whenever this window targets confirmed local
   * Nexus authority (including when a pinned sourceGeneration is stale/missing
   * or bridge sending is disabled) OR authority is mid-transition (even when
   * no SDK connector is mounted yet).
   */
  shouldBlockGatewayFallback(scope?: BridgeMcpGrantsTargetScope): boolean {
    if (this.isReplacingAuthority()) return true;
    return (
      typeof this.connectNexus === "function" &&
      this.isConfirmedLocalAuthority(scope)
    );
  }

  private assertPreDispatchValid(
    startSource: string,
    scope: BridgeMcpGrantsTargetScope,
    mutation: boolean,
  ): void {
    if (
      this.isReplacingAuthority() ||
      this.getSourceSignature() !== startSource ||
      !this.isConfirmedLocalAuthority(scope) ||
      !this.matchesPinnedGeneration(scope)
    ) {
      throw Object.assign(new Error("Nexus source changed while accessing MCP access."), {
        kind: "not_sent",
      });
    }
    if (mutation && !this.isWriteAvailable(scope)) {
      throw Object.assign(
        new Error("Enable bridge sending to change MCP access without the Gateway."),
        { kind: "not_sent" },
      );
    }
  }

  private assertBindingNodeMatches(binding: ObjectBinding): void {
    const selectedNode = this.getGatewayStatus?.()?.nodeId?.trim() ?? "";
    if (!selectedNode) return;
    if (!("nodeId" in binding) || binding.nodeId !== selectedNode) {
      throw Object.assign(
        new Error("Local Nexus node changed before dispatching MCP access request."),
        { kind: "not_sent" },
      );
    }
  }

  private async runSdk<T>(
    label: string,
    op: (binding: ObjectBinding, assertStillValid: () => void) => Promise<Answer<T>>,
    options?: { mutation?: boolean; scope?: BridgeMcpGrantsTargetScope },
  ): Promise<Answer<T>> {
    const scope = options?.scope;
    const mutation = options?.mutation === true;
    if (this.isReplacingAuthority()) {
      throw Object.assign(
        new Error("Nexus source is switching while accessing MCP access."),
        { kind: "not_sent" },
      );
    }
    if (!this.matchesPinnedGeneration(scope)) {
      throw Object.assign(
        new Error("Nexus source generation changed before accessing MCP access."),
        { kind: "not_sent" },
      );
    }
    if (mutation && !this.isWriteAvailable(scope)) {
      throw Object.assign(
        new Error("Enable bridge sending to change MCP access without the Gateway."),
        { kind: "not_sent" },
      );
    }
    if (!this.isReadAvailable(scope) || !this.connectNexus) {
      throw Object.assign(
        new Error(`Local Nexus MCP access is unavailable for ${label}.`),
        { kind: "not_sent" },
      );
    }
    const startSource = this.getSourceSignature();
    const assertStillValid = () => this.assertPreDispatchValid(startSource, scope, mutation);
    const binding = await this.connectNexus();
    assertStillValid();
    this.assertBindingNodeMatches(binding);
    const answer = await op(binding, assertStillValid);
    if (
      this.isReplacingAuthority() ||
      this.getSourceSignature() !== startSource ||
      !this.isConfirmedLocalAuthority(scope) ||
      !this.matchesPinnedGeneration(scope)
    ) {
      throw Object.assign(
        new Error(
          mutation && answer.state !== "not_reached"
            ? "Nexus source changed after submitting MCP access change; outcome is uncertain."
            : "Nexus source changed while accessing MCP access.",
        ),
        { kind: mutation && answer.state !== "not_reached" ? "unknown" : "not_sent" },
      );
    }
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
    scope?: BridgeMcpGrantsTargetScope,
  ): Promise<McpGrantListResponse> {
    const filter: { agent?: string; provider?: string } = {};
    if (args?.agent?.trim()) filter.agent = args.agent.trim();
    if (args?.provider?.trim()) filter.provider = args.provider.trim();
    const answer = await this.runSdk(
      "list",
      (binding) => ToolRight.list(binding, filter),
      { scope },
    );
    return this.requireDone(
      answer,
      "Local Nexus could not list MCP access grants.",
    ) as McpGrantListResponse;
  }

  async effective(
    agent: string,
    scope?: BridgeMcpGrantsTargetScope,
  ): Promise<McpGrantEffectiveResponse> {
    const cleanAgent = agent.trim();
    const answer = await this.runSdk(
      "effective",
      (binding) => ToolRight.effective(binding, cleanAgent),
      { scope },
    );
    return this.requireDone(
      answer,
      "Local Nexus could not read effective MCP access.",
    ) as McpGrantEffectiveResponse;
  }

  async audit(
    limit = 50,
    scope?: BridgeMcpGrantsTargetScope,
  ): Promise<McpGrantAuditResponse> {
    const answer = await this.runSdk(
      "audit",
      (binding) => ToolRight.audit(binding, { limit }),
      { scope },
    );
    return this.requireDone(
      answer,
      "Local Nexus could not read MCP access history.",
    ) as McpGrantAuditResponse;
  }

  private async runWithAgentBound<T>(
    binding: ObjectBinding,
    source: string,
    agentId: string,
    assertStillValid: () => void,
    write: () => Promise<Answer<T>>,
  ): Promise<Answer<T>> {
    let wave = this.agentWave;
    if (
      !wave ||
      wave.binding !== binding ||
      wave.source !== source ||
      (!wave.inFlight && wave.activeWrites === 0)
    ) {
      wave = {
        binding,
        source,
        agents: new Set<string>(),
        inFlight: null,
        activeWrites: 0,
      };
      this.agentWave = wave;
    }
    wave.activeWrites += 1;
    try {
      if (!wave.agents.has(agentId)) {
        const currentWave = wave;
        const pending =
          currentWave.inFlight ??
          (currentWave.inFlight = Agent.list(binding).then((roster) => {
            if (roster.state === "done") {
              for (const row of roster.value.agents) {
                if (typeof row.agentId === "string" && row.agentId.trim()) {
                  currentWave.agents.add(row.agentId.trim());
                }
              }
            }
            currentWave.inFlight = null;
            return roster;
          }));
        const roster = await pending;
        if (roster.state !== "done") {
          if (this.agentWave === wave) this.agentWave = null;
          return roster.state === "refused"
            ? roster
            : { state: "not_reached" as const, callId: roster.callId };
        }
      }
      assertStillValid();
      const result = await write();
      if (result.state === "not_reached" && this.agentWave === wave) {
        this.agentWave = null;
      }
      return result;
    } finally {
      wave.activeWrites = Math.max(0, wave.activeWrites - 1);
      if (wave.activeWrites === 0 && !wave.inFlight && this.agentWave === wave) {
        this.agentWave = null;
      }
    }
  }

  private async runWithGlobalBound<T>(
    binding: ObjectBinding,
    source: string,
    target: string,
    assertStillValid: () => void,
    write: () => Promise<Answer<T>>,
  ): Promise<Answer<T>> {
    const canonical = canonicalToolRightTarget(target);
    let wave = this.globalWave;
    if (
      !wave ||
      wave.binding !== binding ||
      wave.source !== source ||
      (!wave.inFlight && wave.activeWrites === 0)
    ) {
      wave = {
        binding,
        source,
        targets: new Set<string>(),
        inFlight: null,
        activeWrites: 0,
      };
      this.globalWave = wave;
    }
    wave.activeWrites += 1;
    try {
      if (!wave.targets.has(canonical)) {
        const currentWave = wave;
        const pending =
          currentWave.inFlight ??
          (currentWave.inFlight = ToolRight.global(binding).then((snap) => {
            if (snap.state === "done") {
              for (const item of ToolRight.globalTargets(snap.value)) {
                currentWave.targets.add(item);
              }
            }
            currentWave.inFlight = null;
            return snap;
          }));
        const snap = await pending;
        if (snap.state !== "done") {
          if (this.globalWave === wave) this.globalWave = null;
          return snap.state === "refused"
            ? snap
            : { state: "not_reached" as const, callId: snap.callId };
        }
      }
      assertStillValid();
      const result = await write();
      if (result.state === "not_reached" && this.globalWave === wave) {
        this.globalWave = null;
      }
      return result;
    } finally {
      wave.activeWrites = Math.max(0, wave.activeWrites - 1);
      if (wave.activeWrites === 0 && !wave.inFlight && this.globalWave === wave) {
        this.globalWave = null;
      }
    }
  }

  async global(scope?: BridgeMcpGrantsTargetScope): Promise<McpGrantGlobalResponse> {
    const answer = await this.runSdk(
      "global",
      (binding) => ToolRight.global(binding),
      { scope },
    );
    return this.requireDone(
      answer,
      "Local Nexus could not read global MCP switches.",
    ) as McpGrantGlobalResponse;
  }

  async grant(
    callId: string,
    args: { agent: string; target: string; note?: string; expectedRevision?: number },
    scope?: BridgeMcpGrantsTargetScope,
  ): Promise<McpGrantMutationResponse> {
    const cleanAgent = args.agent.trim();
    const cleanTarget = args.target.trim();
    const answer = await this.runSdk(
      "grant",
      (binding, assertStillValid) =>
        this.runWithAgentBound(
          binding,
          this.getSourceSignature(),
          cleanAgent,
          assertStillValid,
          () =>
            new ToolRight(binding, { agentId: cleanAgent }).grant(cleanTarget, {
              ...(args.note?.trim() ? { note: args.note.trim() } : {}),
              ...(args.expectedRevision !== undefined
                ? { expectedRevision: args.expectedRevision }
                : {}),
              callId: callId.trim(),
            }),
        ),
      { mutation: true, scope },
    );
    return this.requireDone(
      answer,
      "Could not grant MCP tool access.",
    ) as McpGrantMutationResponse;
  }

  async revoke(
    callId: string,
    args: { agent: string; target: string; note?: string; expectedRevision?: number },
    scope?: BridgeMcpGrantsTargetScope,
  ): Promise<McpGrantMutationResponse> {
    const cleanAgent = args.agent.trim();
    const cleanTarget = args.target.trim();
    const answer = await this.runSdk(
      "revoke",
      (binding, assertStillValid) =>
        this.runWithAgentBound(
          binding,
          this.getSourceSignature(),
          cleanAgent,
          assertStillValid,
          () =>
            new ToolRight(binding, { agentId: cleanAgent }).revoke(cleanTarget, {
              ...(args.note?.trim() ? { note: args.note.trim() } : {}),
              ...(args.expectedRevision !== undefined
                ? { expectedRevision: args.expectedRevision }
                : {}),
              callId: callId.trim(),
            }),
        ),
      { mutation: true, scope },
    );
    return this.requireDone(
      answer,
      "Could not revoke MCP tool access.",
    ) as McpGrantMutationResponse;
  }

  async reset(
    callId: string,
    args: { agent: string; target?: string; expectedRevision?: number },
    scope?: BridgeMcpGrantsTargetScope,
  ): Promise<McpGrantResetResponse> {
    const cleanAgent = args.agent.trim();
    const answer = await this.runSdk(
      "reset",
      (binding, assertStillValid) =>
        this.runWithAgentBound(
          binding,
          this.getSourceSignature(),
          cleanAgent,
          assertStillValid,
          () =>
            new ToolRight(binding, { agentId: cleanAgent }).reset({
              ...(args.target?.trim() ? { target: args.target.trim() } : {}),
              ...(args.expectedRevision !== undefined
                ? { expectedRevision: args.expectedRevision }
                : {}),
              callId: callId.trim(),
            }),
        ),
      { mutation: true, scope },
    );
    return this.requireDone(
      answer,
      "Could not reset MCP tool access.",
    ) as McpGrantResetResponse;
  }

  async setGlobal(
    callId: string,
    args: { target: string; enabled: boolean; note?: string; expectedRevision?: number },
    scope?: BridgeMcpGrantsTargetScope,
  ): Promise<McpGrantGlobalMutationResponse> {
    const target = args.target.trim();
    if (!target || target === "*") {
      throw new Error("Global toggle target must be a provider or provider/tool (never '*')");
    }
    const answer = await this.runSdk(
      "setGlobal",
      (binding, assertStillValid) =>
        this.runWithGlobalBound(
          binding,
          this.getSourceSignature(),
          target,
          assertStillValid,
          () =>
            ToolRight.setGlobal(binding, target, args.enabled, {
              ...(args.note?.trim() ? { note: args.note.trim() } : {}),
              ...(args.expectedRevision !== undefined
                ? { expectedRevision: args.expectedRevision }
                : {}),
              callId: callId.trim(),
            }),
        ),
      { mutation: true, scope },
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
