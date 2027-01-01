// Local bridge reverse command & session queue client.
// Wraps the allowlisted `live.command` inner commands (`chat.send`, `chat.stop`,
// `chat.steer`, `question.answer`, `agent.model`, `agent.effort`),
// `live.command.status`, `session.compact`, `core.query "local.sessionQueue.read"`,
// and event-driven `live.queue` updates.
//
// Command safety invariants:
// - Never queues commands while disconnected (`status: "not_sent"`).
// - Timeout or transport close after write returns `status: "unknown"`, NEVER
//   `"failed"` and NEVER auto-retried.
// - `chat.send` uses `clientMessageId` as `callId` / `idempotencyKey`.

import { Agent, type Answer, type ObjectBinding } from "@egregore/nexus-sdk/objects";
import { BridgeLiveHub, type BridgeLiveHubEvent } from "./bridgeChatReader";

export type BridgeCommandOutcome<T = unknown> =
  | { status: "done"; callId: string; result: T }
  | { status: "checking"; callId: string; message?: string }
  | { status: "rejected"; callId: string; code?: string | number; message: string }
  | {
      status: "turn_ended";
      callId: string;
      code: "already_ended";
      message: string;
      requestedTurnId?: string;
      activeTurnId?: string | null;
    }
  | {
      status: "turn_mismatch";
      callId: string;
      code: "turn_mismatch";
      message: string;
      requestedTurnId?: string;
      activeTurnId?: string | null;
    }
  | { status: "already_settled"; callId: string; result?: unknown }
  | { status: "detached"; callId: string; result?: unknown }
  | { status: "not_sent"; callId: string; message: string }
  | { status: "unknown"; callId: string; message: string };

export type BridgeCommandStatusResult =
  | { ok: true; callId: string; found: boolean; outcome: BridgeCommandOutcome | null }
  | { ok: false; callId: string; status: "not_sent" | "unknown"; message: string };

export type BridgeChatPromptInput = {
  clientMessageId: string;
  text: string;
  name: string;
  agentId?: string | null;
  expectedSessionId?: string | null;
};

export type BridgeChatSendInput = {
  clientMessageId: string;
  text: string;
  agentId?: string | null;
  name?: string | null;
  threadId?: string | null;
  metadata?: Record<string, unknown>;
  /** False for a comment, a notice or words on a card: they go the same way. */
  fromChat?: boolean;
};

/** A message to an agent that Nexus has taken. */
export type BridgeArrivedMessage = Readonly<{
  /** The Gateway it was sent to, not the one connected by now. */
  gatewayUrl: string;
  text: string;
  sentAtMs: number;
  agentId?: string;
  name?: string;
  sessionId?: string;
  fromChat: boolean;
}>;

export type BridgeChatStopInput = {
  callId: string;
  sessionId?: string | null;
  agentId?: string | null;
  name?: string | null;
  turnId?: string | null;
};

export type BridgeChatSteerInput = {
  clientMessageId: string;
  name: string;
  text: string;
  agentId?: string | null;
  expectedSessionId?: string | null;
};

export type BridgeLiveQuestionEvent = Readonly<{
  agentId: string | null;
  sessionId: string | null;
  item: Record<string, unknown>;
}>;

export type BridgeLiveSettledEvent = Readonly<{
  agentId: string | null;
  sessionId: string | null;
  questionId: string | null;
  payload: Record<string, unknown>;
}>;

export type BridgeAgentModelInput = {
  callId: string;
  name: string;
  model: string;
  agentId?: string | null;
  expectedSessionId?: string | null;
  effort?: string | null;
  configId?: string | null;
};

export type BridgeAgentEffortInput = {
  callId: string;
  agentId: string;
  expectedSessionId: string;
  effort: string;
  configId?: string | null;
};

export type BridgeAgentSpawnInput = {
  callId: string;
  kind: string;
  name?: string | null;
  cwd?: string | null;
  project?: string | null;
  role?: string | null;
  initialPrompt?: string | null;
  headless?: boolean;
  returnWhenStarting?: boolean;
  model?: string | null;
  effort?: string | null;
  launchConfig?: Record<string, unknown> | null;
};

export type BridgeAgentLifecycleInput = {
  callId: string;
  sessionId: string;
  agentId?: string | null;
  name?: string | null;
};

export type BridgeAgentDeleteInput = {
  callId: string;
  name: string;
  confirm: true;
  confirmName: string;
  agentId?: string | null;
};

export type BridgeCompactSessionInput = {
  callId: string;
  sessionId: string;
  agentId?: string | null;
  name?: string | null;
  instructions?: string | null;
};

export type BridgeSessionQueueReadInput = {
  dismissalScope?: { nodeId: string; name: string; project: string; gateway: string };
  agentId?: string | null;
  name?: string | null;
  expectedSessionId?: string | null;
  clientMessageId?: string | null;
};

export type BridgeLiveQueueEvent = Readonly<{
  agentId: string | null;
  sessionId: string | null;
  pending: number | null;
  data: Record<string, unknown>;
}>;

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

function asNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

const NOT_SENT_ERROR_KINDS = new Set([
  "not_sent",
  "forbidden",
  "unavailable",
  "bridge_stopped",
  "bridge_endpoint_missing",
  "operator_token_unavailable",
]);

const REJECTED_ERROR_KINDS = new Set([
  "invalid_params",
  "invalid",
  "refused",
  "rejected",
  "not_found",
  "unauthorized",
]);

export function classifyBridgeCommandError(callId: string, error: unknown): BridgeCommandOutcome {
  const errObj = error as { message?: unknown; kind?: unknown } | null | undefined;
  const message =
    typeof errObj?.message === "string" && errObj.message.trim()
      ? errObj.message.trim()
      : error instanceof Error && error.message
        ? error.message
        : "Outcome is not known";
  const kind = typeof errObj?.kind === "string" ? errObj.kind.trim() : "";

  if (NOT_SENT_ERROR_KINDS.has(kind) || message === "bridge_request_unavailable") {
    return { status: "not_sent", callId, message };
  }
  if (REJECTED_ERROR_KINDS.has(kind)) {
    return { status: "rejected", callId, code: kind, message };
  }
  // Timeout, socket drop, or any unclassified transport error after write:
  // outcome is strictly "unknown", never "failed".
  return { status: "unknown", callId, message };
}

export function parseBridgeCommandOutcome(callId: string, raw: unknown): BridgeCommandOutcome {
  const obj = asRecord(raw);
  if (!obj) {
    return { status: "done", callId, result: raw };
  }
  const resolvedCallId = asNonEmptyString(obj.callId) ?? callId;
  const status = asNonEmptyString(obj.status);
  const message = asNonEmptyString(obj.message);
  const code =
    typeof obj.code === "string" || typeof obj.code === "number" ? obj.code : undefined;

  if (status === "checking" || status === "running") {
    return {
      status: "checking",
      callId: resolvedCallId,
      ...(message ? { message } : {}),
    };
  }
  if (status === "unknown") {
    return { status: "unknown", callId: resolvedCallId, message: message ?? "Outcome is not known" };
  }
  if (status === "done") {
    return {
      status: "done",
      callId: resolvedCallId,
      result: "result" in obj ? obj.result : obj,
    };
  }
  if (status === "turn_ended") {
    return {
      status: "turn_ended",
      callId: resolvedCallId,
      code: "already_ended",
      message: message ?? "Turn already ended",
      requestedTurnId: asNonEmptyString(obj.requestedTurnId) ?? undefined,
      activeTurnId:
        obj.activeTurnId === null ? null : (asNonEmptyString(obj.activeTurnId) ?? undefined),
    };
  }
  if (status === "turn_mismatch") {
    return {
      status: "turn_mismatch",
      callId: resolvedCallId,
      code: "turn_mismatch",
      message: message ?? "Another turn is now active",
      requestedTurnId: asNonEmptyString(obj.requestedTurnId) ?? undefined,
      activeTurnId:
        obj.activeTurnId === null ? null : (asNonEmptyString(obj.activeTurnId) ?? undefined),
    };
  }
  if (status === "already_settled") {
    return { status: "already_settled", callId: resolvedCallId, result: obj.result };
  }
  if (status === "detached") {
    return { status: "detached", callId: resolvedCallId, result: obj.result };
  }
  if (status === "rejected" || status === "failed" || obj.ok === false) {
    return {
      status: "rejected",
      callId: resolvedCallId,
      ...(code !== undefined ? { code } : {}),
      message: message ?? "Command rejected by Nexus",
    };
  }
  return {
    status: "done",
    callId: resolvedCallId,
    result: "result" in obj ? obj.result : obj,
  };
}

const MAX_CHECKED_MESSAGES = 64;

export class BridgeCommandsClient {
  private readonly hub: BridgeLiveHub;
  private readonly queueListeners = new Set<(event: BridgeLiveQueueEvent) => void>();
  private readonly questionListeners = new Set<(event: BridgeLiveQuestionEvent) => void>();
  private readonly settledListeners = new Set<(event: BridgeLiveSettledEvent) => void>();
  private readonly arrivedListeners = new Set<(message: BridgeArrivedMessage) => void>();
  /** Taken by Nexus but not settled yet, by call id. */
  private readonly checkedMessages = new Map<string, BridgeArrivedMessage>();
  private settlingArrivals = false;
  private settleArrivalsAgain = false;
  private unsubscribeHub: (() => void) | null = null;

  constructor(hub: BridgeLiveHub, private readonly nexus?: { connect(): Promise<ObjectBinding> },
    private readonly captureAgentScope: () => () => boolean = () => () => true,
    private readonly phone = false) {
    this.hub = hub;
  }

  isAvailable(): boolean {
    return (
      this.hub.isAvailable() &&
      this.hub.hasCapability("send") &&
      this.hub.hasCapability("operator_proof")
    );
  }

  isAgentsQueryAvailable(): boolean {
    return this.hub.isAvailable() && this.hub.hasCapability("agents");
  }

  isLifecycleAvailable(): boolean {
    return this.isAvailable() && this.hub.hasCapability("agent_lifecycle");
  }

  isAgentOpsAvailable(): boolean {
    return this.isAvailable() && this.hub.hasCapability("agent_ops");
  }

  isAgentOpsReadAvailable(): boolean {
    return this.hub.isAvailable() && this.hub.hasCapability("agent_ops");
  }

  isMessagingAvailable(): boolean {
    return this.hub.isAvailable() && this.hub.hasCapability("messaging");
  }

  private hasAnyListeners(): boolean {
    return (
      this.queueListeners.size > 0 ||
      this.questionListeners.size > 0 ||
      this.settledListeners.size > 0 ||
      this.arrivedListeners.size > 0
    );
  }

  private maybeUnsubscribeHub(): void {
    if (!this.hasAnyListeners() && this.unsubscribeHub) {
      this.unsubscribeHub();
      this.unsubscribeHub = null;
    }
  }

  private ensureHubSubscribed(): void {
    if (this.unsubscribeHub) return;
    this.unsubscribeHub = this.hub.onBridgeEvent((event: BridgeLiveHubEvent) => {
      // Something moved in Nexus, or it is back: a message that was being checked may be settled.
      void this.settleArrivals();
      if (event.type !== "event") return;
      const frame = event.data;
      const inner = asRecord(frame.data) ?? frame;
      if (event.event === "live.queue") {
        const parsed: BridgeLiveQueueEvent = {
          agentId: asNonEmptyString(frame.agentId) ?? asNonEmptyString(inner.agentId),
          sessionId: asNonEmptyString(frame.sessionId) ?? asNonEmptyString(inner.sessionId),
          pending: asNumberOrNull(inner.pending),
          data: inner,
        };
        for (const listener of [...this.queueListeners]) {
          try {
            listener(parsed);
          } catch {
            // Isolate queue listener errors.
          }
        }
        return;
      }
      if (event.event === "live.question") {
        const parsed: BridgeLiveQuestionEvent = {
          agentId: asNonEmptyString(frame.agentId) ?? asNonEmptyString(inner.agentId),
          sessionId: asNonEmptyString(frame.sessionId) ?? asNonEmptyString(inner.sessionId),
          item: inner,
        };
        for (const listener of [...this.questionListeners]) {
          try {
            listener(parsed);
          } catch {
            // Isolate question listener errors.
          }
        }
        return;
      }
      if (event.event === "live.settled") {
        const payloadObj = asRecord(inner.payload) ?? inner;
        const parsed: BridgeLiveSettledEvent = {
          agentId:
            asNonEmptyString(frame.agentId) ??
            asNonEmptyString(payloadObj.agentId) ??
            asNonEmptyString(inner.agentId),
          sessionId:
            asNonEmptyString(frame.sessionId) ??
            asNonEmptyString(payloadObj.sessionId) ??
            asNonEmptyString(inner.sessionId),
          questionId:
            asNonEmptyString(inner.questionId) ?? asNonEmptyString(payloadObj.requestId),
          payload: payloadObj,
        };
        for (const listener of [...this.settledListeners]) {
          try {
            listener(parsed);
          } catch {
            // Isolate settled listener errors.
          }
        }
      }
    });
  }

  onQueueEvent(listener: (event: BridgeLiveQueueEvent) => void): () => void {
    this.queueListeners.add(listener);
    this.ensureHubSubscribed();
    return () => {
      this.queueListeners.delete(listener);
      this.maybeUnsubscribeHub();
    };
  }

  onQuestionEvent(listener: (event: BridgeLiveQuestionEvent) => void): () => void {
    this.questionListeners.add(listener);
    this.ensureHubSubscribed();
    return () => {
      this.questionListeners.delete(listener);
      this.maybeUnsubscribeHub();
    };
  }

  onSettledEvent(listener: (event: BridgeLiveSettledEvent) => void): () => void {
    this.settledListeners.add(listener);
    this.ensureHubSubscribed();
    return () => {
      this.settledListeners.delete(listener);
      this.maybeUnsubscribeHub();
    };
  }

  dispose(): void {
    this.queueListeners.clear();
    this.questionListeners.clear();
    this.settledListeners.clear();
    this.arrivedListeners.clear();
    this.checkedMessages.clear();
    if (this.unsubscribeHub) {
      this.unsubscribeHub();
      this.unsubscribeHub = null;
    }
  }

  private async runLiveCommand(
    callId: string,
    innerMethod: string,
    innerParams: Record<string, unknown>,
    requireReceipt = false,
  ): Promise<BridgeCommandOutcome> {
    if (!this.isAvailable()) {
      return {
        status: "not_sent",
        callId,
        message: "The local Nexus bridge is not connected; the command was not sent",
      };
    }
    try {
      const raw = await this.hub.request("live.command", {
        callId,
        method: innerMethod,
        params: innerParams,
      });
      if (requireReceipt) {
        const reply = asRecord(raw);
        if (reply?.callId !== callId || typeof reply.status !== "string" ||
            !["checking", "running", "done", "rejected", "failed", "unknown"].includes(reply.status) ||
            (reply.status === "done" && reply.ok !== true)) {
          return { status: "unknown", callId, message: "No matching send receipt from Nexus" };
        }
      }
      return parseBridgeCommandOutcome(callId, raw);
    } catch (error) {
      return classifyBridgeCommandError(callId, error);
    }
  }

  /** Every message to an agent this window sends itself, once it is certain that it arrived. */
  onMessageArrived(listener: (message: BridgeArrivedMessage) => void): () => void {
    this.arrivedListeners.add(listener);
    this.ensureHubSubscribed();
    return () => {
      this.arrivedListeners.delete(listener);
      this.maybeUnsubscribeHub();
    };
  }

  /** The Gateway a message goes to at this moment. Set by the owner. */
  gatewayNow: () => string | null = () => null;

  private async tellArrival(
    input: { text: string; agentId?: string | null; name?: string | null; expectedSessionId?: string | null; fromChat?: boolean },
    callId: string,
    send: () => Promise<BridgeCommandOutcome>,
  ): Promise<BridgeCommandOutcome> {
    const gatewayUrl = this.gatewayNow();
    const agentId = input.agentId?.trim(), name = input.name?.trim(), sessionId = input.expectedSessionId?.trim();
    const message = gatewayUrl && this.arrivedListeners.size > 0 ? {
      text: input.text, sentAtMs: Date.now(), gatewayUrl, fromChat: input.fromChat ?? true,
      ...(agentId ? { agentId } : {}), ...(name ? { name } : {}), ...(sessionId ? { sessionId } : {}),
    } : null;
    const outcome = await send();
    if (!message) return outcome;
    if (outcome.status === "done") this.messageArrived(callId, message);
    else if (outcome.status === "checking") {
      // Nexus settles it later and does not say so by itself.
      this.checkedMessages.set(callId, message);
      if (this.checkedMessages.size > MAX_CHECKED_MESSAGES) this.checkedMessages.delete(this.checkedMessages.keys().next().value!);
      void this.settleArrivals();
    }
    return outcome;
  }

  private messageArrived(callId: string, message: BridgeArrivedMessage): void {
    this.checkedMessages.delete(callId);
    for (const listener of [...this.arrivedListeners]) {
      try {
        listener(message);
      } catch {
        // One listener never keeps the message from the others.
      }
    }
  }

  /** Asks what became of the messages that were being checked. Sends nothing again. */
  private async settleArrivals(): Promise<void> {
    if (this.settlingArrivals) {
      this.settleArrivalsAgain = true;
      return;
    }
    if (this.checkedMessages.size === 0) return;
    this.settlingArrivals = true;
    try {
      do {
        this.settleArrivalsAgain = false;
        for (const [callId, message] of [...this.checkedMessages]) {
          // One that belongs to another Gateway cannot be asked for here.
          if (message.gatewayUrl !== this.gatewayNow()) continue;
          const status = await this.commandStatus(callId);
          if (!status.ok || !this.checkedMessages.has(callId)) continue;
          if (status.outcome?.status === "done") this.messageArrived(callId, message);
          else if (!status.found || (status.outcome && status.outcome.status !== "checking")) this.checkedMessages.delete(callId);
        }
      } while (this.settleArrivalsAgain && this.checkedMessages.size > 0);
    } finally {
      this.settlingArrivals = false;
    }
  }

  private async agentCall(callId: string, lifecycle: boolean, run: (binding: ObjectBinding) => Promise<Answer<unknown>>): Promise<BridgeCommandOutcome> {
    const unavailable = { status: "not_sent" as const, callId, message: "The local agent is unavailable." };
    const current = this.captureAgentScope();
    const canSend = () => current() && (lifecycle ? this.isLifecycleAvailable() : this.isAvailable());
    if (!this.nexus || !canSend()) return unavailable;
    let binding: ObjectBinding;
    try { binding = await this.nexus.connect(); } catch { return unavailable; }
    if (!binding.current() || !canSend()) return unavailable;
    try {
      const answer = await run({ ...binding, current: () => binding.current() && canSend() });
      const result = answer.state === "accepted" ? await answer.completion : answer;
      if (result.state === "done") return { status: "done", callId, result: result.value };
      if (result.state === "refused") return { status: "rejected", callId, message: result.reason };
      if (result.state === "not_reached") return unavailable;
    } catch { /* A thrown transport error cannot prove non-delivery. */ }
    return { status: "unknown", callId, message: "Nexus couldn’t confirm delivery." };
  }

  promptChat(input: BridgeChatPromptInput): Promise<BridgeCommandOutcome> {
    const callId = input.clientMessageId.trim();
    const agentId = input.agentId?.trim(), sessionId = input.expectedSessionId?.trim();
    const { name, text } = input;
    if (!agentId || !sessionId) return Promise.resolve({ status: "not_sent", callId, message: "Select a current agent session." });
    if (this.phone) {
      return this.tellArrival(input, callId, () => this.runLiveCommand(callId, "chat.prompt", {
        agentId, expectedSessionId: sessionId, name, text, clientMessageId: callId,
      }, true));
    }
    return this.tellArrival(input, callId, () => this.agentCall(callId, false, binding =>
      new Agent(binding, { agentId, name, sessionId }).send(text, callId)));
  }

  sendChat(input: BridgeChatSendInput, receiptCurrent?: () => boolean): Promise<BridgeCommandOutcome> {
    const callId = input.clientMessageId.trim();
    const params: Record<string, unknown> = {
      text: input.text,
      clientMessageId: callId,
    };
    if (input.agentId?.trim()) params.agentId = input.agentId.trim();
    if (input.name?.trim()) params.name = input.name.trim();
    if (input.threadId?.trim()) params.threadId = input.threadId.trim();
    if (input.metadata && Object.keys(input.metadata).length > 0) {
      params.metadata = input.metadata;
    }
    const send = async (): Promise<BridgeCommandOutcome> => {
      const sent = await this.runLiveCommand(callId, "chat.send", params, !!receiptCurrent);
      if (!receiptCurrent) return sent;
      const uncertain = { status: "unknown" as const, callId, message: "Nexus has not confirmed delivery." };
      if (sent.callId !== callId || !receiptCurrent()) return uncertain;
      if (sent.status !== "checking" && sent.status !== "unknown") return sent;
      // Cards and comments need a receipt before closing. Read the original
      // command only. Losing a status request says nothing about the send.
      for (const delay of [100, 200, 250, 500, 1000, 2000, 4000]) {
        await new Promise(resolve => setTimeout(resolve, delay));
        if (!receiptCurrent() || !this.isAvailable()) break;
        const status = await this.commandStatus(callId);
        if (!receiptCurrent() || !status.ok) break;
        const reply = status.outcome;
        if (reply?.status === "done" || reply?.status === "rejected") return reply;
      }
      return uncertain;
    };
    // A post in a thread goes to no agent in particular.
    return params.threadId ? send() : this.tellArrival(input, callId, send);
  }

  stopChat(input: BridgeChatStopInput): Promise<BridgeCommandOutcome> {
    const callId = input.callId.trim();
    const params: Record<string, unknown> = {
      clientMessageId: callId,
    };
    if (input.sessionId?.trim()) {
      params.sessionId = input.sessionId.trim();
      params.expectedSessionId = input.sessionId.trim();
    }
    if (input.agentId?.trim()) params.agentId = input.agentId.trim();
    if (input.name?.trim()) params.name = input.name.trim();
    if (input.turnId?.trim()) params.turnId = input.turnId.trim();
    return this.runLiveCommand(callId, "chat.stop", params);
  }

  steerChat(input: BridgeChatSteerInput): Promise<BridgeCommandOutcome> {
    const callId = input.clientMessageId.trim();
    const params: Record<string, unknown> = {
      name: input.name,
      text: input.text,
      clientMessageId: callId,
    };
    if (input.agentId?.trim()) params.agentId = input.agentId.trim();
    if (input.expectedSessionId?.trim()) params.expectedSessionId = input.expectedSessionId.trim();
    return this.tellArrival(input, callId, () => this.runLiveCommand(callId, "chat.steer", params));
  }

  setAgentModel(input: BridgeAgentModelInput): Promise<BridgeCommandOutcome> {
    const callId = input.callId.trim();
    const params: Record<string, unknown> = {
      name: input.name,
      model: input.model,
    };
    if (input.agentId?.trim()) params.agentId = input.agentId.trim();
    if (input.expectedSessionId?.trim()) params.expectedSessionId = input.expectedSessionId.trim();
    if (input.effort?.trim()) params.effort = input.effort.trim();
    if (input.configId?.trim()) params.configId = input.configId.trim();
    return this.runLiveCommand(callId, "agent.model", params);
  }

  setAgentEffort(input: BridgeAgentEffortInput): Promise<BridgeCommandOutcome> {
    const callId = input.callId.trim();
    const params: Record<string, unknown> = {
      agentId: input.agentId,
      expectedSessionId: input.expectedSessionId,
      effort: input.effort,
    };
    if (input.configId?.trim()) params.configId = input.configId.trim();
    return this.runLiveCommand(callId, "agent.effort", params);
  }

  private runLifecycleCommand(
    callId: string,
    innerMethod: string,
    innerParams: Record<string, unknown>,
  ): Promise<BridgeCommandOutcome> {
    if (!this.isLifecycleAvailable()) {
      return Promise.resolve({
        status: "not_sent",
        callId,
        message: "The local Nexus bridge does not advertise agent lifecycle support; the command was not sent",
      });
    }
    return this.runLiveCommand(callId, innerMethod, innerParams);
  }

  spawnAgent(input: BridgeAgentSpawnInput): Promise<BridgeCommandOutcome> {
    const callId = input.callId.trim();
    const params: import("@egregore/nexus-sdk/objects").AgentStart = {
      kind: input.kind,
    };
    if (input.name?.trim()) params.name = input.name.trim();
    if (input.cwd?.trim()) params.cwd = input.cwd.trim();
    if (input.project?.trim()) params.project = input.project.trim();
    if (input.role?.trim()) params.role = input.role.trim();
    if (typeof input.initialPrompt === "string" && input.initialPrompt.length > 0) {
      params.initialPrompt = input.initialPrompt;
    }
    if (input.headless === true) params.headless = true;
    if (input.returnWhenStarting === true) params.returnWhenStarting = true;
    if (input.model?.trim()) params.model = input.model.trim();
    if (input.effort?.trim()) params.effort = input.effort.trim();
    if (input.launchConfig && Object.keys(input.launchConfig).length > 0) {
      params.launchConfig = structuredClone(input.launchConfig);
    }
    return this.agentCall(callId, true, binding => Agent.start(binding, params, callId));
  }

  private changeAgent(input: BridgeAgentLifecycleInput, resume: boolean): Promise<BridgeCommandOutcome> {
    const callId = input.callId.trim(), sessionId = input.sessionId.trim(), agentId = input.agentId?.trim();
    const name = input.name?.trim() ?? "";
    if (!agentId || !sessionId) return Promise.resolve({ status: "not_sent", callId, message: "Select a current agent session." });
    return this.agentCall(callId, true, binding => {
      const agent = new Agent(binding, { agentId, sessionId, name });
      return resume ? agent.resume(callId) : agent.stop(callId);
    });
  }

  stopAgent(input: BridgeAgentLifecycleInput) { return this.changeAgent(input, false); }
  resumeAgent(input: BridgeAgentLifecycleInput) { return this.changeAgent(input, true); }

  restartAgent(input: BridgeAgentLifecycleInput): Promise<BridgeCommandOutcome> {
    const callId = input.callId.trim();
    return this.runLifecycleCommand(callId, "agent.restart", {
      sessionId: input.sessionId.trim(),
    });
  }

  evictAgent(input: { callId: string; agentId?: string | null; name?: string | null }): Promise<BridgeCommandOutcome> {
    const callId = input.callId.trim();
    const params: Record<string, unknown> = {};
    if (input.agentId?.trim()) params.agentId = input.agentId.trim();
    if (input.name?.trim()) params.name = input.name.trim();
    return this.runLifecycleCommand(callId, "agent.evict", params);
  }

  deleteAgent(input: BridgeAgentDeleteInput): Promise<BridgeCommandOutcome> {
    const callId = input.callId.trim();
    const params: Record<string, unknown> = {
      name: input.name.trim(),
      confirm: input.confirm,
      confirmName: input.confirmName.trim(),
    };
    if (input.agentId?.trim()) params.agentId = input.agentId.trim();
    return this.runLifecycleCommand(callId, "agent.delete", params);
  }

  async readSessionAcpState(agentId: string, expectedSessionId: string): Promise<unknown> {
    if (!this.isAgentsQueryAvailable()) {
      throw Object.assign(new Error("The local Nexus bridge is not connected"), {
        kind: "not_sent",
      });
    }
    return this.hub.request("core.query", {
      method: "agent.acp.state",
      params: { agentId, expectedSessionId },
    });
  }

  async readAgentDoctor(
    input?: string | { name?: string | null; includeStopped?: boolean } | null,
  ): Promise<unknown> {
    if (!this.isAgentsQueryAvailable()) {
      throw Object.assign(new Error("The local Nexus bridge is not connected"), {
        kind: "not_sent",
      });
    }
    const params: Record<string, unknown> = {};
    if (typeof input === "string") {
      if (input.trim()) params.name = input.trim();
    } else if (input && typeof input === "object") {
      if (input.name?.trim()) params.name = input.name.trim();
      if (typeof input.includeStopped === "boolean") {
        params.includeStopped = input.includeStopped;
      }
    }
    return this.hub.request("core.query", {
      method: "agent.doctor",
      params,
    });
  }

  async readAgentRuntimes(input: {
    agentId?: string | null;
    name?: string | null;
    includeStopped?: boolean;
  } = {}): Promise<unknown> {
    if (!this.isAgentsQueryAvailable()) {
      throw Object.assign(new Error("The local Nexus bridge is not connected"), {
        kind: "not_sent",
      });
    }
    const params: Record<string, unknown> = {};
    if (input.agentId?.trim()) params.agentId = input.agentId.trim();
    if (input.name?.trim()) params.name = input.name.trim();
    if (typeof input.includeStopped === "boolean") {
      params.includeStopped = input.includeStopped;
    }
    return this.hub.request("core.query", {
      method: "agent.runtime.list",
      params,
    });
  }

  async readRecentSubagents(input: {
    agentId?: string | null;
    runtimeId?: string | null;
    limit?: number;
  } = {}): Promise<unknown> {
    if (!this.isAgentsQueryAvailable()) {
      throw Object.assign(new Error("The local Nexus bridge is not connected"), {
        kind: "not_sent",
      });
    }
    const params: Record<string, unknown> = {};
    if (input.agentId?.trim()) params.agentId = input.agentId.trim();
    if (input.runtimeId?.trim()) params.runtimeId = input.runtimeId.trim();
    if (typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0) {
      params.limit = Math.floor(input.limit);
    }
    return this.hub.request("core.query", {
      method: "local.runtime.subagentsRecent",
      params,
    });
  }

  async queryAgentOps(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.isAgentOpsReadAvailable()) {
      throw Object.assign(new Error("The local Nexus bridge does not support agent operations"), {
        kind: "not_sent",
      });
    }
    return this.hub.request("core.query", { method, params });
  }

  async runAgentOpsCommand(
    callId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<BridgeCommandOutcome> {
    const cleanCallId = callId.trim();
    if (!this.isAgentOpsAvailable()) {
      return {
        status: "not_sent",
        callId: cleanCallId,
        message: "The local Nexus bridge does not support agent operations",
      };
    }
    try {
      const raw = await this.hub.request("live.command", {
        callId: cleanCallId,
        method,
        params,
      });
      return parseBridgeCommandOutcome(cleanCallId, raw);
    } catch (error) {
      return classifyBridgeCommandError(cleanCallId, error);
    }
  }

  async compactSession(input: BridgeCompactSessionInput): Promise<BridgeCommandOutcome> {
    const callId = input.callId.trim();
    if (!this.isAvailable()) {
      return {
        status: "not_sent",
        callId,
        message: "The local Nexus bridge is not connected; compact was not sent",
      };
    }
    const params: Record<string, unknown> = {
      callId,
      sessionId: input.sessionId,
    };
    if (input.agentId?.trim()) params.agentId = input.agentId.trim();
    if (input.name?.trim()) params.name = input.name.trim();
    if (input.instructions?.trim()) params.instructions = input.instructions.trim();
    try {
      const raw = await this.hub.request("session.compact", params);
      return parseBridgeCommandOutcome(callId, raw);
    } catch (error) {
      return classifyBridgeCommandError(callId, error);
    }
  }

  async commandStatus(callId: string): Promise<BridgeCommandStatusResult> {
    const trimmed = callId.trim();
    if (!this.isAvailable()) {
      return {
        ok: false,
        callId: trimmed,
        status: "not_sent",
        message: "The local Nexus bridge is not connected",
      };
    }
    try {
      const raw = await this.hub.request("live.command.status", { callId: trimmed });
      const obj = asRecord(raw);
      // A status read cannot borrow the requested ID or the permissive
      // defaults used by older direct mutation replies.
      const wire = asRecord(obj?.outcome);
      if (obj?.callId === trimmed && obj.found === false && obj.ok !== false) {
        return { ok: true, callId: trimmed, found: false, outcome: null };
      }
      if (obj?.callId !== trimmed || obj.ok === false || obj.found !== true ||
          wire?.callId !== trimmed || typeof wire.status !== "string" ||
          !["checking", "running", "done", "failed", "rejected", "unknown", "turn_ended",
            "turn_mismatch", "already_settled", "detached"].includes(wire.status) ||
          (wire.status === "done" && wire.ok !== true)) {
        return { ok: false, callId: trimmed, status: "unknown", message: "No matching command status from Nexus" };
      }
      return { ok: true, callId: trimmed, found: true, outcome: parseBridgeCommandOutcome(trimmed, wire) };
    } catch (error) {
      const classified = classifyBridgeCommandError(trimmed, error);
      return {
        ok: false,
        callId: trimmed,
        status: classified.status === "not_sent" ? "not_sent" : "unknown",
        message: "message" in classified && classified.message ? classified.message : "Status unknown",
      };
    }
  }

  async sendNowAvailable(): Promise<boolean> {
    if (!this.isAvailable()) return false;
    const result = await this.hub.request("core.query", {
      method: "local.daemon.sendNowCapability", params: {},
    });
    return asRecord(result)?.available === true && this.isAvailable();
  }

  async sendQueuedNow(name: string, agentId: string, expectedSessionId: string): Promise<void> {
    if (!this.isAvailable()) throw new Error("The local Nexus bridge is not connected");
    const result = asRecord(await this.hub.request("core.query", {
      method: "send_now", params: { name, agentId, expectedSessionId },
    }));
    if (result?.sessionId !== expectedSessionId || typeof result.sent !== "boolean") {
      throw new Error("Nexus did not confirm Send now for this session");
    }
  }

  async changeSessionQueue(request: {
    agentId: string; expectedSessionId: string; clientMutationId: string;
    action: "edit" | "cancel" | "redirect_now" | "reorder";
    commandId?: string; expectedRevision?: number; text?: string;
    commandIds?: string[]; expectedRevisions?: { commandId: string; revision: number }[];
  }) {
    if (!this.isAvailable()) throw new Error("The local Nexus bridge is not connected");
    const result = asRecord(await this.hub.request("core.query", {
      method: "local.sessionQueue.mutate", params: { request },
    }));
    const body = asRecord(result?.body);
    if (!body || body.clientMutationId !== request.clientMutationId ||
        body.commandId !== request.commandId) {
      throw new Error("Nexus did not confirm this queue change");
    }
    if (result?.status !== 200) {
      throw new Error(asNonEmptyString(body.error) || "Nexus refused this queue change");
    }
    return body;
  }

  async readSessionQueue(input: BridgeSessionQueueReadInput): Promise<unknown> {
    if (!this.isAvailable()) {
      throw Object.assign(new Error("The local Nexus bridge is not connected"), {
        kind: "not_sent",
      });
    }
    const params: Record<string, unknown> = {};
    if (input.agentId?.trim()) params.agentId = input.agentId.trim();
    if (input.name?.trim()) params.name = input.name.trim();
    if (input.expectedSessionId?.trim()) params.expectedSessionId = input.expectedSessionId.trim();
    if (input.clientMessageId?.trim()) params.clientMessageId = input.clientMessageId.trim();
    return this.hub.request("core.query", {
      ...(input.dismissalScope ? { dismissalScope: input.dismissalScope } : {}),
      method: "local.sessionQueue.read",
      params,
    });
  }
}
