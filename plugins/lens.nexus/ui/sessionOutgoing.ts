import { inputsOnce } from "./answerOnce";
import type { NexusConversationRow, NexusRowOrder } from "./chatContract";
import {
  deliveryStatusStage,
  extractNormalizedOrderKey,
  hasPactOrder,
  isNexusDeliveryConfirmed,
  isNexusDeliveryQueuedInHarness,
  isNexusDeliveryRecorded,
  nexusConfirmationTier,
  pactOrderOf,
  sameRowOrder,
  type NexusNativeDeliveryPosition,
} from "./deliveryStatus";
import {
  helperPartitionOf,
  orderConversationRows,
} from "./conversationOrder";
import {
  operatorInput,
  type NexusQueueCommand,
  type NexusSessionStreamStore,
} from "./sessionStreamStore";

export type OutgoingDeliveryTier = "proxy" | "transcript" | "hook" | "pact" | "acp";

export type OutgoingDeliveryCheckContext = {
  currentTier?: OutgoingDeliveryTier;
  failedReason?: string;
};

export type OutgoingDeliveryCheckResult =
  | { delivered: false }
  | {
      delivered: true;
      status: "sent" | "in_context";
      tier?: OutgoingDeliveryTier;
      orderKey?: Extract<NexusRowOrder, { kind: "proxy" | "transcript" }>;
      provider?: string;
    };

type Submission = {
  key: string;
  clientMessageId: string;
  traceId: string;
  retiredClients: Set<string>;
  gateway: string;
  agentId: string;
  sessionId: string;
  text: string;
  when: number;
  sentAt?: number;
  turnEndRevisionAtSent?: number;
  /** Primary normalized order key (`proxy` or `transcript`) assigned by Nexus; immutable once `proxy` is set. */
  orderKey?: Extract<NexusRowOrder, { kind: "proxy" | "transcript" }>;
  anchors: readonly string[];
  status: NonNullable<NexusConversationRow["outgoingStatus"]>;
  waitingState?: "busy" | "compacting" | "harness_queued";
  /** True once Nexus proved the prompt entered the harness's own TUI queue. */
  harnessQueued?: boolean;
  /** Set when a runtime restart discarded an unsettled/harness-queued item. */
  restartedFromSessionId?: string;
  /** Exact upstream request exchangeId proved for this message by Nexus. */
  exchangeId?: string;
  /** Exact per-message proof stage (`queued` -> `in_request` -> `answered` -> `recorded`). */
  deliveryStage?: "queued" | "in_request" | "answered" | "recorded";
  /** True only once Nexus explicitly proved THIS message (by clientMessageId or exchangeId) was answered. */
  answered?: boolean;
  // A completed write can assign a hook tier before the harness sees the input.
  inputConfirmed?: boolean;
  recordingOverdue?: boolean;
  hasBridgeInput?: (id: string) => boolean;
  tier?: OutgoingDeliveryTier;
  reason?: string;
  retryAfterMs?: number;
  retryable: boolean;
  /** Nexus's answer to a steer is out: what fails now may still go as a prompt. */
  undecided?: boolean;
  /** No record of it came in time. That does not prove that it never arrived, and neither does a refused retry. */
  unrecorded?: boolean;
  /** Known, not guessed: it never got as far as the computer. */
  neverCame?: boolean;
  /** True while an async pre-retry delivery check or retry dispatch is in flight (prevents double-tap resends). */
  retrying?: boolean;
  settleTimer?: ReturnType<typeof setTimeout>;
  /** Only an explicit pre-dispatch or post-send failure allows this action. */
  retry?: (clientId: string) => Promise<void>;
  /** Explicit post-restart one-click Resend callback targeting the current live session. */
  retryAfterRestart?: (clientId: string) => Promise<void>;
  /** pre-retry delivery guard: checks Nexus delivery status, live transcript, and PACT by clientMessageId. */
  checkDelivered?: (
    clientMessageIds: readonly string[],
    context?: OutgoingDeliveryCheckContext,
  ) => Promise<OutgoingDeliveryCheckResult>;
  activityState?: () => "idle" | "busy" | "compacting";
  /** Nothing has been heard of this chat since the line broke: silence says nothing about the message. */
  unheard?: () => boolean;
  isCurrent(): boolean;
};

type Pointer = { lane: string; row: Submission };
const MAX_ROWS = 256;
export const DEFAULT_SENT_SETTLE_TIMEOUT_MS = 30_000;
const UNKNOWN: NonNullable<NexusConversationRow["outgoingStatus"]> = "unconfirmed";

const TIER_RANK: Record<OutgoingDeliveryTier, number> = {
  acp: 0,
  hook: 1,
  transcript: 2,
  proxy: 2,
  pact: 3,
};

const isSettled = (status: NonNullable<NexusConversationRow["outgoingStatus"]>) =>
  status === "in_context" || status === "delivered";

const marker = (row: NexusConversationRow) => row.messageId || row.occurrenceId || row.key;
function rowMarkers(row: NexusConversationRow): string[] {
  const out: string[] = [];
  const add = (value: string | null | undefined) => {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };
  add(row.clientMessageId);
  add(row.messageId);
  add(row.tool?.id);
  add(row.occurrenceId);
  add(row.key);
  if (!out.length) out.push(marker(row));
  return out;
}
function lastIndex<T>(rows: readonly T[], matches: (row: T) => boolean) {
  for (let index = rows.length - 1; index >= 0; index -= 1) if (matches(rows[index]!)) return index;
  return -1;
}
const owned = (command: NexusQueueCommand) => command.correlationOwned === true ||
  (!command.sequence && command.correlationOwned !== false && !command.localProjectionId &&
    (command.state === "saving" || command.state === "failed"));

const pendingDeliveryLogs: Array<Record<string, unknown>> = [];
let deliveryLogFlushTimer: ReturnType<typeof setTimeout> | null = null;

function flushDeliveryLogs() {
  deliveryLogFlushTimer = null;
  if (pendingDeliveryLogs.length === 0) return;
  const batch = pendingDeliveryLogs.splice(0, 50);
  try {
    const bridge = (globalThis as { lensElectron?: { invoke?: (cmd: string, args: unknown) => Promise<unknown> } }).lensElectron;
    if (bridge && typeof bridge.invoke === "function") {
      void bridge.invoke("logs.append_nexus_events", { entries: batch }).catch((err) => {
        console.warn("[lens:delivery] append_nexus_events failed:", err);
      });
    }
  } catch {
    // Logging must never disrupt UI state transitions.
  }
}

function mintDeliveryTraceId(): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 18)
      : `${Date.now().toString(16)}${Math.random().toString(16).slice(2, 12)}`.slice(0, 18);
  return `tr_${rand}`;
}

function logDeliveryTransition(
  row: Submission,
  fromState: string,
  toState: string,
  confirmedBy?: OutgoingDeliveryTier,
  extra?: { provider?: string; status?: number; errorKind?: string; retryAfterMs?: number; reason?: string },
) {
  if (fromState === toState) return;
  const elapsedMs = Math.max(0, Date.now() - row.when);
  const payload = {
    traceId: row.traceId,
    clientMessageId: row.clientMessageId,
    sessionId: row.sessionId,
    fromState,
    toState,
    confirmedBy: confirmedBy ?? row.tier ?? null,
    elapsedMs,
    ...(extra?.provider ? { provider: extra.provider } : {}),
    ...(typeof extra?.status === "number" ? { status: extra.status } : {}),
    ...(extra?.errorKind ? { errorKind: extra.errorKind } : {}),
    ...(typeof extra?.retryAfterMs === "number" ? { retryAfterMs: extra.retryAfterMs } : {}),
    ...(extra?.reason ? { reason: extra.reason } : {}),
  };
  try {
    pendingDeliveryLogs.push({
      event: "lens.delivery.transition",
      level: toState === "failed" ? "warn" : "info",
      component: "lens.delivery",
      summary: `delivery ${fromState} -> ${toState} (${elapsedMs}ms)${extra?.reason ? ` (${extra.reason})` : ""}`,
      outcome: toState === "failed" ? "fail" : toState === "confirmed" || toState === "sent" || toState === "in_context" || toState === "delivered" ? "ok" : "held",
      trace_id: row.traceId,
      agent: row.agentId || undefined,
      session_id: row.sessionId,
      client_message_id: row.clientMessageId,
      duration_ms: elapsedMs,
      data: payload,
    });
    if (pendingDeliveryLogs.length > 200) {
      pendingDeliveryLogs.splice(0, pendingDeliveryLogs.length - 200);
    }
    if (!deliveryLogFlushTimer) {
      deliveryLogFlushTimer = setTimeout(flushDeliveryLogs, 250);
    }
  } catch {
    // Logging must never disrupt UI state transitions.
  }
}

export interface SessionOutgoingOptions {
  /** Timeout after Tier 1/2 `sent` before missing PACT recording flips to `failed` (D-84: 30s). */
  settleTimeoutMs?: number;
  now?: () => number;
}

/** Local submitted rows, not history or another execution queue. Nothing here
 * is kept, exported, or written back to the canonical session stream. */
export class SessionOutgoingRows {
  private readonly rows = new Map<string, Pointer>();
  private readonly exchangeClients = new Map<string, Set<string>>();
  private readonly listeners = new Set<() => void>();
  private readonly settleTimeoutMs: number;
  private readonly now: () => number;
  private revision = 0;

  constructor(options: SessionOutgoingOptions = {}) {
    this.settleTimeoutMs = options.settleTimeoutMs ?? DEFAULT_SENT_SETTLE_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  readonly getRevision = () => this.revision;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private change() {
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }

  private clearTimer(row: Submission) {
    if (row.settleTimer !== undefined) {
      clearTimeout(row.settleTimer);
      row.settleTimer = undefined;
    }
  }

  /** Messages the agent has, but the saved history does not show in time. */
  lateRecordings(lane: string, history: readonly NexusConversationRow[] = []): string[] {
    const late: string[] = [];
    for (const item of this.rows.values()) {
      if (item.lane === lane && item.row.status === "sent" &&
          item.row.inputConfirmed && item.row.recordingOverdue &&
          !history.some(row => row.mine && row.rowSource === "pact" && !helperPartitionOf(row) &&
            row.bridgeAgentId === item.row.agentId && row.sessionId === item.row.sessionId &&
            row.clientMessageId === item.row.clientMessageId)) late.push(item.row.clientMessageId);
    }
    return late;
  }

  private armSettleTimer(row: Submission) {
    if (row.inputConfirmed && row.recordingOverdue) return;
    if (row.settleTimer !== undefined || this.settleTimeoutMs <= 0 || row.harnessQueued || row.answered) return;
    row.settleTimer = setTimeout(() => {
      row.settleTimer = undefined;
      if (row.status !== "sent" || row.answered || row.harnessQueued) return;
      if (row.inputConfirmed || row.hasBridgeInput?.(row.clientMessageId)) {
        row.inputConfirmed = true;
        row.recordingOverdue = true;
        row.waitingState = undefined;
        this.change();
        return;
      }
      if (row.unheard?.()) {
        this.armSettleTimer(row);
        return;
      }
      // while the agent is actively compacting or busy on a turn,
      // PACT cannot record the queued prompt yet — defer the watchdog and
      // show a neutral waiting state instead of falsely failing the message.
      let activity: "idle" | "busy" | "compacting" = "idle";
      try {
        activity = row.activityState?.() ?? "idle";
      } catch {
        activity = "idle";
      }
      if (activity === "compacting" || activity === "busy") {
        if (row.waitingState !== activity) {
          row.waitingState = activity;
          this.change();
        }
        this.armSettleTimer(row);
        return;
      }
      const from = row.status;
      const secs = Math.max(1, Math.round(this.settleTimeoutMs / 1000));
      row.waitingState = undefined;
      row.status = "failed";
      row.reason = `Not recorded in agent context after ${secs}s`;
      row.recordingOverdue = true;
      row.unrecorded = true;
      row.retryable = row.retry !== undefined;
      logDeliveryTransition(row, from, "failed", row.tier, { reason: row.reason });
      this.change();
    }, this.settleTimeoutMs);
  }

  clear() {
    if (!this.rows.size && !this.exchangeClients.size) return;
    for (const { row } of this.rows.values()) this.clearTimer(row);
    this.rows.clear();
    this.exchangeClients.clear();
    this.change();
  }

  private rememberExchangeClient(
    lane: string,
    sessionId: string,
    exchangeId: string,
    clientMessageId: string,
  ): void {
    const cleanSid = sessionId.trim();
    const cleanEx = exchangeId.trim();
    const cleanId = clientMessageId.trim();
    if (!cleanSid || !cleanEx || !cleanId) return;
    const key = `${lane}\u0000${cleanSid}\u0000${cleanEx}`;
    let ids = this.exchangeClients.get(key);
    if (!ids) {
      ids = new Set();
      this.exchangeClients.set(key, ids);
    }
    ids.add(cleanId);
    while (this.exchangeClients.size > 256) {
      const oldest = this.exchangeClients.keys().next().value;
      if (oldest === undefined) break;
      this.exchangeClients.delete(oldest);
    }
  }

  begin(lane: string, options: {
    clientMessageId: string; traceId?: string; gateway: string; agentId: string; sessionId: string; text: string;
    canonical: readonly NexusConversationRow[]; isCurrent(): boolean;
    hasBridgeInput?: (id: string) => boolean;
    activityState?: () => "idle" | "busy" | "compacting";
    unheard?: () => boolean;
    retry?: (clientId: string) => Promise<void>;
    retryAfterRestart?: (clientId: string) => Promise<void>;
    checkDelivered?: (
      clientMessageIds: readonly string[],
      context?: OutgoingDeliveryCheckContext,
    ) => Promise<OutgoingDeliveryCheckResult>;
  }) {
    for (const { lane: key, row } of this.rows.values()) {
      if (key === lane && row.clientMessageId === options.clientMessageId) return;
    }
    const key = `outgoing:${options.clientMessageId}`;
    const anchors = [...new Set(
      options.canonical.filter((row) => !row.evidence).slice(-8).flatMap(rowMarkers),
    )];
    if (this.rows.size >= MAX_ROWS) {
      const oldestSettled = [...this.rows].find(([, item]) => isSettled(item.row.status))?.[0];
      const victimKey = oldestSettled ?? this.rows.keys().next().value!;
      const victim = this.rows.get(victimKey);
      if (victim) this.clearTimer(victim.row);
      this.rows.delete(victimKey);
    }
    const row: Submission = {
      key,
      clientMessageId: options.clientMessageId,
      traceId: options.traceId?.trim() || mintDeliveryTraceId(),
      retiredClients: new Set(),
      gateway: options.gateway,
      agentId: options.agentId,
      sessionId: options.sessionId,
      text: options.text,
      when: this.now(),
      anchors,
      status: "sending",
      retryable: false,
      retry: options.retry,
      retryAfterRestart: options.retryAfterRestart,
      checkDelivered: options.checkDelivered,
      hasBridgeInput: options.hasBridgeInput,
      activityState: options.activityState,
      unheard: options.unheard,
      isCurrent: options.isCurrent,
    };
    this.rows.set(key, { lane, row });
    logDeliveryTransition(row, "init", "sending");
    this.change();
  }

  /** Tier 1 (proxy) or Tier 2 (hook) fast confirmation: transitions `sending -> sent`,
   * never downgrading `proxy` to `hook` or `in_context` to `sent`. Arms the 30s PACT settle timer. */
  confirmTier(
    lane: string,
    clientMessageId: string,
    tier: "proxy" | "transcript" | "hook",
    extra?: { provider?: string; turnEndRevision?: number; nativePosition?: NexusNativeDeliveryPosition },
  ): boolean {
    const item = [...this.rows.values()].find((entry) => entry.lane === lane &&
      entry.row.clientMessageId === clientMessageId);
    if (!item || isSettled(item.row.status)) return false;
    const row = item.row;
    const from = row.status;
    let changed = false;
    if (!row.tier || TIER_RANK[tier] > TIER_RANK[row.tier]) {
      row.tier = tier;
      changed = true;
    }
    if (extra?.nativePosition && (tier === "proxy" || tier === "transcript")) {
      const nextKey: Extract<NexusRowOrder, { kind: "proxy" | "transcript" }> = {
        kind: tier,
        ...(extra.nativePosition.index !== undefined ? { index: extra.nativePosition.index } : {}),
        ...(extra.nativePosition.tsMs !== undefined ? { tsMs: extra.nativePosition.tsMs } : {}),
      };
      // Once a proxy position is assigned for this clientMessageId, never overwrite or downgrade it
      // (e.g. after compaction shrinks a later request).
      if (row.orderKey?.kind !== "proxy" && !sameRowOrder(row.orderKey, nextKey)) {
        row.orderKey = nextKey;
        changed = true;
      }
    }
    if (row.status === "sending") {
      row.status = "sent";
      row.sentAt = this.now();
      if (typeof extra?.turnEndRevision === "number") {
        row.turnEndRevisionAtSent = extra.turnEndRevision;
      }
      row.reason = undefined;
      row.retryAfterMs = undefined;
      row.retryable = false;
      this.armSettleTimer(row);
      logDeliveryTransition(row, from, "sent", row.tier, { provider: extra?.provider });
      changed = true;
    }
    if (changed) this.change();
    return changed;
  }

  /** Structured post-send error from proxy or ACP turn. Never overrides PACT `in_context`. */
  reportError(
    lane: string,
    clientMessageId: string,
    error: {
      reason: string;
      tier?: OutgoingDeliveryTier;
      provider?: string;
      status?: number;
      errorKind?: string;
      retryAfterMs?: number;
    },
  ): boolean {
    const item = [...this.rows.values()].find((entry) => entry.lane === lane &&
      entry.row.clientMessageId === clientMessageId);
    if (!item || isSettled(item.row.status)) return false;
    const row = item.row;
    const from = row.status;
    this.clearTimer(row);
    row.waitingState = undefined;
    row.status = "failed";
    row.recordingOverdue = undefined;
    row.reason = error.reason;
    row.retryAfterMs = error.retryAfterMs;
    if (error.tier) row.tier = error.tier;
    row.retryable = row.retry !== undefined;
    logDeliveryTransition(row, from, "failed", row.tier, error);
    this.change();
    return true;
  }

  /** While a steer is undecided its row stays "sending", whatever arrives first. */
  setUndecided(lane: string, clientMessageId: string, undecided: boolean): void {
    for (const { lane: key, row } of this.rows.values()) {
      if (key === lane && row.clientMessageId === clientMessageId) row.undecided = undecided || undefined;
    }
  }

  /** The same message goes out once more under `nextId`: one row, not two. */
  resendAs(lane: string, clientMessageId: string, nextId: string, retry: (clientId: string) => Promise<void>): void {
    const row = [...this.rows.values()].find((item) => item.lane === lane &&
      item.row.clientMessageId === clientMessageId)?.row;
    if (!row || isSettled(row.status)) return;
    this.clearTimer(row);
    row.retiredClients.add(clientMessageId);
    row.clientMessageId = nextId;
    row.inputConfirmed = row.recordingOverdue = undefined;
    row.undecided = undefined;
    row.status = "sending";
    row.tier = undefined;
    row.reason = undefined;
    row.retryAfterMs = undefined;
    row.retryable = false;
    row.retry = retry;
    this.change();
  }

  rowOf(lane: string, rowId: string): Readonly<Pick<Submission, "clientMessageId" | "sessionId" | "text" | "unrecorded" | "restartedFromSessionId">> | undefined {
    const item = this.rows.get(rowId);
    return item?.lane === lane ? item.row : undefined;
  }

  /** The computer never got it. It may be offered again, and goes under the same ID: it can never arrive twice.
   * The break that lost it also ended what the row was bound to; `isCurrent` is the same chat after it. */
  neverArrived(lane: string, clientMessageId: string, isCurrent: () => boolean): boolean {
    const row = [...this.rows.values()].find((item) => item.lane === lane && item.row.clientMessageId === clientMessageId)?.row;
    if (!row || isSettled(row.status)) return false;
    row.isCurrent = isCurrent;
    if (!this.refuse(lane, clientMessageId, "It did not reach your computer", true)) return false;
    row.unrecorded = true;
    row.neverCame = true;
    return true;
  }

  /** Nobody can say whether it arrived. It is not sent again until Nexus says that it did not. */
  markUnknown(lane: string, clientMessageId: string): void {
    const row = [...this.rows.values()].find((item) => item.lane === lane &&
      item.row.clientMessageId === clientMessageId)?.row;
    if (!row || isSettled(row.status)) return;
    this.clearTimer(row);
    row.status = UNKNOWN;
    row.reason = "It is not known whether this message arrived";
    row.retryable = false;
    this.change();
  }

  /** Remove a local outgoing bubble when a pre-submission rejection restores the draft
   * to the composer (e.g. stale native steer rejected with no active turn). */
  discard(lane: string, clientMessageId: string): boolean {
    for (const [key, item] of this.rows.entries()) {
      if (item.lane === lane && item.row.clientMessageId === clientMessageId && !isSettled(item.row.status)) {
        this.clearTimer(item.row);
        this.rows.delete(key);
        this.change();
        return true;
      }
    }
    return false;
  }

  /** Explicitly dismiss a failed or unconfirmed local outgoing bubble. */
  dismiss(lane: string, rowId: string): boolean {
    for (const [key, item] of this.rows.entries()) {
      if (
        item.lane === lane &&
        (item.row.key === rowId || item.row.clientMessageId === rowId) &&
        (item.row.status === "failed" || item.row.status === "unconfirmed")
      ) {
        this.clearTimer(item.row);
        this.rows.delete(key);
        this.change();
        return true;
      }
    }
    return false;
  }

  refuse(lane: string, clientMessageId: string, error: string, retryable: boolean): boolean {
    const item = [...this.rows.values()].find((item) => item.lane === lane &&
      item.row.clientMessageId === clientMessageId && item.row.isCurrent());
    if (!item || isSettled(item.row.status)) return false;
    const from = item.row.status;
    this.clearTimer(item.row);
    item.row.waitingState = undefined;
    item.row.status = "failed";
    item.row.recordingOverdue = undefined;
    item.row.reason = error;
    item.row.retryable = retryable && item.row.retry !== undefined;
    logDeliveryTransition(item.row, from, "failed", item.row.tier, { reason: error });
    this.change();
    return true;
  }

  /** Tier 3 (PACT recording) final authority: transitions ANY state (including `failed`
   * after a transient proxy error where the harness auto-retried) to `in_context`. */
  confirmRecorded(lane: string, clientMessageId: string, text: string): void {
    const item = [...this.rows.values()].find((item) => item.lane === lane &&
      item.row.clientMessageId === clientMessageId && item.row.text === text);
    if (!item || isSettled(item.row.status)) return;
    const from = item.row.status;
    this.clearTimer(item.row);
    item.row.status = "in_context";
    item.row.waitingState = undefined;
    item.row.tier = "pact";
    item.row.reason = undefined;
    item.row.retryAfterMs = undefined;
    item.row.retryable = false;
    logDeliveryTransition(item.row, from, "in_context", "pact");
    this.change();
  }

  private applyDeliveredProof(row: Submission, proof: Extract<OutgoingDeliveryCheckResult, { delivered: true }>): void {
    const from = row.status;
    this.clearTimer(row);
    row.waitingState = undefined;
    row.reason = undefined;
    row.retryAfterMs = undefined;
    row.retryable = false;
    if (
      proof.orderKey &&
      (row.orderKey?.kind !== "proxy" || proof.orderKey.kind === "proxy") &&
      !(row.orderKey?.kind === "proxy" && row.orderKey.index !== undefined)
    ) {
      row.orderKey = proof.orderKey;
    }
    if (proof.status === "in_context") {
      row.status = "in_context";
      row.tier = "pact";
      logDeliveryTransition(row, from, "in_context", "pact");
    } else {
      const tier = proof.tier ?? "transcript";
      if (!row.tier || TIER_RANK[tier] > TIER_RANK[row.tier]) {
        row.tier = tier;
      }
      row.status = "sent";
      row.sentAt = this.now();
      this.armSettleTimer(row);
      logDeliveryTransition(row, from, "sent", row.tier, {
        ...(proof.provider ? { provider: proof.provider } : {}),
      });
    }
  }

  /** Repair a local outgoing row whose delivery was already proven elsewhere. */
  repairDelivered(
    lane: string,
    clientMessageId: string,
    proof: Extract<OutgoingDeliveryCheckResult, { delivered: true }>,
  ): boolean {
    const item = [...this.rows.values()].find((entry) => entry.lane === lane &&
      (entry.row.clientMessageId === clientMessageId || entry.row.retiredClients.has(clientMessageId)));
    if (!item || isSettled(item.row.status)) return false;
    this.applyDeliveredProof(item.row, proof);
    this.change();
    return true;
  }

  /** Items admitted into a harness's own queue are lost when the runtime restarts.
   * Match strictly by explicit `clientMessageIds` or exact `previousSessionId`
   * (never by comparing wall-clock timestamps). */
  markRuntimeRestarted(
    lane: string,
    options?: {
      previousSessionId?: string | null;
      agentId?: string | null;
      clientMessageIds?: readonly string[];
      reason?: string;
      onlyHarnessQueued?: boolean;
    },
  ): number {
    const previousSessionId = options?.previousSessionId?.trim() || null;
    const agentId = options?.agentId?.trim() || null;
    const explicitIds =
      Array.isArray(options?.clientMessageIds) && options.clientMessageIds.length > 0
        ? new Set(
            options.clientMessageIds
              .map((id) => (typeof id === "string" ? id.trim() : ""))
              .filter(Boolean),
          )
        : null;
    if (!explicitIds && !previousSessionId) return 0;
    const reason = options?.reason?.trim() || "not delivered, the agent restarted";
    const onlyHarnessQueued = options?.onlyHarnessQueued === true;
    let marked = 0;
    for (const item of this.rows.values()) {
      if (item.lane !== lane) continue;
      const row = item.row;
      if (isSettled(row.status) || row.inputConfirmed) continue;
      if (row.status === "failed") {
        // A message confirmed failed before the restart can be resent onto the
        // agent's new session with a fresh clientMessageId; an unrecorded
        // timeout remains uncertain and must not be duplicated across restarts.
        if (row.unrecorded) continue;
        if (previousSessionId && row.sessionId !== previousSessionId) continue;
        if (agentId && row.agentId && row.agentId !== agentId) continue;
        if (explicitIds && !explicitIds.has(row.clientMessageId)) continue;
        row.restartedFromSessionId = previousSessionId ?? row.sessionId;
        row.retryable = row.retryAfterRestart !== undefined || row.retry !== undefined;
        marked += 1;
        continue;
      }
      if (previousSessionId && row.sessionId !== previousSessionId) continue;
      if (agentId && row.agentId && row.agentId !== agentId) continue;
      if (explicitIds && !explicitIds.has(row.clientMessageId)) continue;
      if (onlyHarnessQueued && !row.harnessQueued && row.status !== "sending") continue;
      const from = row.status;
      this.clearTimer(row);
      row.harnessQueued = false;
      row.waitingState = undefined;
      row.status = "failed";
      row.reason = reason;
      row.retryAfterMs = undefined;
      row.restartedFromSessionId = previousSessionId ?? row.sessionId;
      row.retryable = row.retryAfterRestart !== undefined || row.retry !== undefined;
      logDeliveryTransition(row, from, "failed", row.tier, { reason });
      marked += 1;
    }
    if (marked > 0) this.change();
    return marked;
  }

  async retry(lane: string, rowId: string, nextClientMessageId?: (current: string) => string,
    send?: (clientId: string) => Promise<void>) {
    const item = this.rows.get(rowId);
    const isRestartedRetry = Boolean(item?.row.restartedFromSessionId);
    const retryFn = send ?? (isRestartedRetry
      ? (item?.row.retryAfterRestart ?? item?.row.retry)
      : item?.row.retry);
    if (!item || item.lane !== lane || (!isRestartedRetry && !item.row.isCurrent()) ||
        (item.row.status !== "failed" && item.row.status !== UNKNOWN) || !item.row.retryable || !retryFn ||
        item.row.retrying) {
      throw new Error("This message can no longer be retried in this conversation.");
    }
    const row = item.row;
    row.retrying = true;
    row.retryable = false;
    this.clearTimer(row);
    this.change();
    try {
      // pre-retry delivery guard: before resending, verify by clientMessageId
      // (current and any retired prior attempts) whether Nexus delivery status,
      // live transcript, in-flight queue, or PACT already recorded it.
      // Skip checking the dead pre-restart session when explicitly resending after restart.
      const neverCame = row.neverCame;
      row.neverCame = undefined;
      if (!isRestartedRetry && !neverCame && row.checkDelivered) {
        const candidateIds = [row.clientMessageId, ...row.retiredClients];
        let proof: OutgoingDeliveryCheckResult = { delivered: false };
        try {
          proof = await row.checkDelivered(candidateIds, {
            currentTier: row.tier,
            failedReason: row.reason,
          });
        } catch {
          proof = { delivered: false };
        }
        if (this.rows.get(rowId)?.row !== row || !row.isCurrent()) {
          return;
        }
        if (isSettled(row.status) || row.status === "sent") {
          return;
        }
        if (proof.delivered) {
          this.applyDeliveredProof(row, proof);
          this.change();
          return;
        }
      }
      if (row.recordingOverdue && row.hasBridgeInput?.(row.clientMessageId)) {
        row.inputConfirmed = true;
        row.status = "sent";
        row.reason = undefined;
        row.unrecorded = undefined;
        this.change();
        return;
      }
      // Delivery was verified absent: mint a fresh clientMessageId so genuine
      // post-capture retries (e.g. HTTP 429/500 or verified-absent 30s drop)
      // dispatch cleanly past SubmissionJournal, while keeping the prior ID in
      // retiredClients so late PACT/delivery proof still reconciles this row.
      const nextId = nextClientMessageId ? nextClientMessageId(row.clientMessageId) : row.clientMessageId;
      if (nextId !== row.clientMessageId) {
        row.retiredClients.add(row.clientMessageId);
        row.clientMessageId = nextId;
        row.unrecorded = undefined;
      }
      const id = row.clientMessageId;
      row.status = "sending";
      row.harnessQueued = false;
      row.restartedFromSessionId = undefined;
      row.exchangeId = undefined;
      row.deliveryStage = undefined;
      row.inputConfirmed = row.recordingOverdue = undefined;
      row.answered = undefined;
      row.waitingState = undefined;
      row.tier = undefined;
      row.sentAt = undefined;
      row.turnEndRevisionAtSent = undefined;
      row.reason = undefined;
      row.retryAfterMs = undefined;
      row.retryable = false;
      row.when = this.now();
      this.change();
      try {
        await retryFn(id);
      } catch (error) {
        // The owner classified any actual wire refusal before returning. Other
        // exceptions here are local validation of this exact retry.
        if (row.status === "sending" || row.status === "sent") {
          this.refuse(lane, id, error instanceof Error ? error.message : String(error), true);
        }
        throw error;
      }
    } finally {
      row.retrying = false;
    }
  }

  observe(stream: NexusSessionStreamStore) {
    let changed = false;
    const byLane = new Map<string, Submission[]>();
    for (const { lane, row } of this.rows.values()) {
      if (isSettled(row.status)) continue;
      const waiting = byLane.get(lane) ?? [];
      waiting.push(row);
      byLane.set(lane, waiting);
    }
    for (const [lane, waiting] of byLane) {
      const snapshot = stream.getSnapshot(lane);
      const commands = new Map([...snapshot.queueCommands.values()].flatMap((cmd) =>
        cmd.clientMessageId && owned(cmd) ? [[cmd.clientMessageId, cmd] as const] : []));
      const received = new Map<string, { gateway: string; agentId: string; sessionId: string; text: string }>();
      for (const row of snapshot.rows.values()) {
        // A live operator echo (including one from queue acceptance) is not
        // the harness's committed record and cannot prove delivery.
        if (!row.evidence) continue;
        const input = operatorInput(row);
        if (input?.clientMessageId) received.set(input.clientMessageId, {
          ...row.evidence.binding,
          text: input.text,
        });
      }
      const deliveryEvents = snapshot.deliveryEvents;
      for (const row of waiting) {
        const command = commands.get(row.clientMessageId);
        const exact = command?.sessionId === row.sessionId ? command : null;
        const observed = received.get(row.clientMessageId);
        const text = exact?.text || row.text;
        const recorded = observed?.sessionId === row.sessionId && observed.agentId === row.agentId &&
          observed.gateway.replace(/\/+$/u, "") === row.gateway.replace(/\/+$/u, "") && observed.text === text;

        // Strict per-message proof: match ONLY events bound to this row's own
        // clientMessageId (or previously resolved by its bound exchangeId).
        // Never apply unkeyed `__turn_latest__` or clock-compared events.
        const exactEvent = deliveryEvents?.get(row.clientMessageId);
        const exactStage = deliveryStatusStage(exactEvent);
        const exactExchangeId =
          typeof exactEvent?.exchangeId === "string" && exactEvent.exchangeId.trim()
            ? exactEvent.exchangeId.trim()
            : undefined;
        if (exactStage === "in_request" && exactExchangeId) {
          this.rememberExchangeClient(lane, row.sessionId, exactExchangeId, row.clientMessageId);
        }

        // PACT / normalized `recorded` / `in_context` settles ONLY this exact row.
        const pactEventRecorded = isNexusDeliveryRecorded(exactEvent);

        if (recorded || pactEventRecorded) {
          const from = row.status;
          this.clearTimer(row);
          row.harnessQueued = false;
          row.waitingState = undefined;
          row.answered = true;
          row.deliveryStage = "recorded";
          if (exactExchangeId) row.exchangeId = exactExchangeId;
          row.status = "in_context";
          row.tier = "pact";
          row.reason = undefined;
          row.retryAfterMs = undefined;
          row.retryable = false;
          row.text = text;
          logDeliveryTransition(row, from, "in_context", "pact");
          changed = true;
          continue;
        }

        const native = snapshot.nativeSubmissions.get(row.clientMessageId);
        const consumed = native && exact && exact.correlationOwned === true &&
          native.commandId === exact.commandId && native.text === exact.text;
        if (!row.inputConfirmed && (row.status !== "failed" || row.recordingOverdue) &&
            (consumed || isNexusDeliveryConfirmed(exactEvent) || row.hasBridgeInput?.(row.clientMessageId))) {
          row.inputConfirmed = true;
          row.harnessQueued = false;
          row.waitingState = undefined;
          row.unrecorded = undefined;
          row.retryable = false;
          if (row.deliveryStage === "queued") row.deliveryStage = undefined;
          if (row.status === "sent") this.armSettleTimer(row);
          changed = true;
        }
        if (exactEvent) {
          if (!row.inputConfirmed && isNexusDeliveryQueuedInHarness(exactEvent)) {
            this.clearTimer(row);
            if (!row.harnessQueued) {
              row.harnessQueued = true;
              changed = true;
            }
            if (!row.deliveryStage) {
              row.deliveryStage = "queued";
              changed = true;
            }
            if (row.status === UNKNOWN) {
              const from = row.status;
              row.status = "sent";
              row.reason = undefined;
              row.retryable = false;
              logDeliveryTransition(row, from, "sent", row.tier, { reason: exactStage ?? "queued_in_tui" });
              changed = true;
            }
            if (row.status === "sent" && row.waitingState !== "harness_queued") {
              row.waitingState = "harness_queued";
              changed = true;
            }
            continue;
          }
          if ((exactStage === "failed" || exactStage === "deferred") && row.status !== "failed") {
            const from = row.status;
            this.clearTimer(row);
            row.harnessQueued = false;
            row.waitingState = undefined;
            row.status = "failed";
            row.recordingOverdue = undefined;
            row.tier = exactEvent.tier;
            row.reason = exactEvent.reason || (
              exactStage === "deferred" ? "Delivery deferred" : "Upstream delivery failed"
            );
            row.retryAfterMs = exactEvent.retryAfterMs;
            row.retryable = row.retry !== undefined || row.retryAfterRestart !== undefined;
            logDeliveryTransition(row, from, "failed", exactEvent.tier, {
              provider: exactEvent.provider,
              status: exactEvent.status,
              errorKind: exactEvent.errorKind,
              retryAfterMs: exactEvent.retryAfterMs,
              reason: row.reason,
            });
            changed = true;
            continue;
          }
          if (isNexusDeliveryConfirmed(exactEvent)) {
            const from = row.status;
            const confirmedTier = nexusConfirmationTier(exactEvent);
            if (exactExchangeId && row.exchangeId !== exactExchangeId) {
              row.exchangeId = exactExchangeId;
              changed = true;
            }
            if (exactStage === "answered") {
              if (!row.answered) {
                row.answered = true;
                this.clearTimer(row);
                changed = true;
              }
              if (row.deliveryStage !== "recorded" && row.deliveryStage !== "answered") {
                row.deliveryStage = "answered";
                changed = true;
              }
            } else if (exactStage === "in_request") {
              if (
                row.deliveryStage !== "recorded" &&
                row.deliveryStage !== "answered" &&
                row.deliveryStage !== "in_request"
              ) {
                row.deliveryStage = "in_request";
                changed = true;
              }
            }
            if (row.harnessQueued) {
              row.harnessQueued = false;
              changed = true;
            }
            if (row.waitingState === "harness_queued" || (exactStage === "answered" && row.waitingState !== undefined)) {
              row.waitingState = undefined;
              changed = true;
            }
            if (confirmedTier && (!row.tier || TIER_RANK[confirmedTier] > TIER_RANK[row.tier])) {
              row.tier = confirmedTier;
              changed = true;
            }
            const nextOrderKey = extractNormalizedOrderKey(exactEvent);
            if (
              nextOrderKey &&
              (row.orderKey?.kind !== "proxy" || nextOrderKey.kind === "proxy") &&
              !(row.orderKey?.kind === "proxy" && row.orderKey.index !== undefined) &&
              !sameRowOrder(row.orderKey, nextOrderKey)
            ) {
              row.orderKey = nextOrderKey;
              changed = true;
            }
            if (row.status === "sending" || row.status === UNKNOWN) {
              row.status = "sent";
              row.sentAt = this.now();
              row.turnEndRevisionAtSent = snapshot.turnEndRevision;
              row.reason = undefined;
              row.retryAfterMs = undefined;
              row.retryable = false;
              if (!row.answered) this.armSettleTimer(row);
              logDeliveryTransition(row, from, "sent", row.tier, { provider: exactEvent.provider });
              changed = true;
            }
          }
        }

        // Do NOT fail a `sent` message immediately when `turnEndRevision`
        // advances. PACT recording is the final authority; the 30s settle watchdog
        // (with busy/compacting deferral) remains the bounded fallback.

        const confirmed = row.inputConfirmed || isNexusDeliveryConfirmed(exactEvent) || row.answered === true;
        const hasUncertainEvidence = Boolean(exact?.deliveryEvidence);
        const uncertain = !confirmed && !row.undecided && !row.harnessQueued && hasUncertainEvidence;
        const failed =
          (!confirmed || (row.answered === true && !hasUncertainEvidence)) &&
          !row.undecided &&
          !(row.answered === true && hasUncertainEvidence) &&
          (exact?.state === "failed" || exact?.state === "cancelled");
        const delivered = Boolean(exact && exact.state === "completed");
        const inputTaken = row.inputConfirmed && (row.status === "sending" || row.status === UNKNOWN ||
          (row.status === "failed" && row.recordingOverdue));
        const next = uncertain ? UNKNOWN : failed ? "failed"
          : inputTaken ? "sent"
          : delivered && row.status === "sending" ? "sent" : row.status;
        const reason = uncertain || failed
          ? exact?.error ?? (exact?.state === "cancelled" ? "Cancelled" : undefined)
          : next === "sent" ? undefined : row.reason;
        if (next !== row.status || reason !== row.reason || text !== row.text) {
          const from = row.status;
          row.status = next;
          row.reason = reason;
          row.text = text;
          if (next === "sent") {
            if (!row.tier) row.tier = "hook";
            row.sentAt = row.sentAt ?? this.now();
            row.turnEndRevisionAtSent = row.turnEndRevisionAtSent ?? snapshot.turnEndRevision;
            if (!row.answered && !row.harnessQueued) this.armSettleTimer(row);
          } else if (next === "failed" || next === UNKNOWN) {
            this.clearTimer(row);
            row.harnessQueued = false;
            row.waitingState = undefined;
          }
          if (next !== "failed") row.retryable = false;
          logDeliveryTransition(row, from, next, row.tier, { reason });
          changed = true;
        }
      }
    }
    if (changed) this.change();
  }

  /** Settle outgoing rows on `lane` ONLY for the exact `clientMessageIds`
   * (or IDs previously bound to `(sessionId, exchangeId)` on `in_request`)
   * carried by `live.turn_recorded`. When Nexus omits IDs (e.g. 0.3.9), leaves
   * every open row untouched so Lens never claims more than Nexus proved. */
  observeBridgeTurnRecorded(
    lane: string,
    proof?: {
      sessionId?: string | null;
      clientMessageIds?: readonly string[];
      exchangeId?: string | null;
    },
  ): number {
    const cleanSid = proof?.sessionId?.trim() || null;
    const cleanEx = proof?.exchangeId?.trim() || null;
    const matchedIds = new Set<string>();
    const hasExplicitIds =
      Array.isArray(proof?.clientMessageIds) &&
      proof.clientMessageIds.some((raw) => typeof raw === "string" && raw.trim().length > 0);
    if (hasExplicitIds) {
      for (const raw of proof!.clientMessageIds!) {
        const clean = typeof raw === "string" ? raw.trim() : "";
        if (clean) matchedIds.add(clean);
      }
    } else if (cleanSid && cleanEx) {
      const bound = this.exchangeClients.get(`${lane}\u0000${cleanSid}\u0000${cleanEx}`);
      if (bound) {
        for (const id of bound) matchedIds.add(id);
      }
    }
    if (matchedIds.size === 0) return 0;

    let settled = 0;
    for (const item of this.rows.values()) {
      if (item.lane !== lane) continue;
      const row = item.row;
      if (isSettled(row.status) || (row.status === "failed" && !row.recordingOverdue)) continue;
      if (cleanSid && row.sessionId !== cleanSid) continue;
      const matchesRow =
        matchedIds.has(row.clientMessageId) ||
        [...row.retiredClients].some((retired) => matchedIds.has(retired));
      if (!matchesRow) continue;
      const from = row.status;
      this.clearTimer(row);
      row.harnessQueued = false;
      row.waitingState = undefined;
      row.answered = true;
      row.deliveryStage = "recorded";
      if (cleanEx) row.exchangeId = cleanEx;
      row.status = "in_context";
      row.tier = "pact";
      row.reason = undefined;
      row.retryAfterMs = undefined;
      row.retryable = false;
      logDeliveryTransition(row, from, "in_context", "pact", { reason: "bridge_turn_recorded" });
      settled += 1;
    }
    if (settled > 0) this.change();
    return settled;
  }

  /** True while this lane currently projects a local outgoing bubble for `id`. */
  hasProjected(lane: string, id: string | undefined | null): boolean {
    const clean = typeof id === "string" ? id.trim() : "";
    if (!clean) return false;
    for (const item of this.rows.values()) {
      if (item.lane === lane && item.row.clientMessageId === clean) return true;
    }
    return false;
  }

  /** Keep queue controls while genuine pending work exists, not a second
   * error/retry or confirmed status for a message already in the transcript. */
  replacesQueueRow(lane: string, clientMessageId: string | undefined | null, state: string | undefined) {
    return clientMessageId !== undefined && clientMessageId !== null &&
      [...this.rows.values()].some((item) => item.lane === lane &&
        ((item.row.clientMessageId === clientMessageId &&
        (item.row.undecided || isSettled(item.row.status) || (item.row.retryable && state === "failed"))) ||
        (state === "failed" && item.row.retiredClients.has(clientMessageId))));
  }

  /** Pending (`sending`) outgoing rows for this lane that are not yet represented in
   * the server queue projection, so they appear in the composer aux bar instead of the
   * transcript until confirmed `sent`. */
  pendingAuxMessages(
    lane: string,
    existingClientIds?: ReadonlySet<string>,
  ): Array<{
    id: string;
    clientMessageId: string;
    sessionId?: string;
    content: string;
    timestamp: number;
    state: "saving";
    readOnly: true;
    dismissible: false;
  }> {
    const pending: Array<{
      id: string;
      clientMessageId: string;
      sessionId?: string;
      content: string;
      timestamp: number;
      state: "saving";
      readOnly: true;
      dismissible: false;
    }> = [];
    for (const item of this.rows.values()) {
      if (item.lane !== lane) continue;
      const { row } = item;
      if (row.status !== "sending") continue;
      if (existingClientIds?.has(row.clientMessageId)) continue;
      pending.push({
        id: row.key,
        clientMessageId: row.clientMessageId,
        ...(row.sessionId ? { sessionId: row.sessionId } : {}),
        content: row.text,
        timestamp: row.when,
        state: "saving",
        readOnly: true,
        dismissible: false,
      });
    }
    return pending;
  }

  project(lane: string, canonical: readonly NexusConversationRow[], me: string,
    interruptedReplacements?: ReadonlyMap<string, readonly string[]>,
    suppressedClientIds?: ReadonlySet<string>,
  ): readonly NexusConversationRow[] {
    const outgoing = [...this.rows.values()].filter((item) => item.lane === lane).map(({ row }) => row);
    const isSuppressedCanonicalEcho = (row: NexusConversationRow) =>
      Boolean(
        suppressedClientIds?.size &&
          row.mine && !helperPartitionOf(row) &&
          !hasPactOrder(row) &&
          !row.channel &&
          !row.tool &&
          ((row.clientMessageId && suppressedClientIds.has(row.clientMessageId)) ||
            (row.messageId && suppressedClientIds.has(row.messageId))),
      );
    const orderedCanonical = orderConversationRows(inputsOnce(canonical));
    if (!outgoing.length) {
      return suppressedClientIds?.size
        ? orderedCanonical.filter((row) => !isSuppressedCanonicalEcho(row))
        : orderedCanonical;
    }
    const byClient = new Map(outgoing.map((row) => [row.clientMessageId, row]));
    const isSuppressed = (local: Submission) =>
      local.status === "sending" ||
      (!isSettled(local.status) && Boolean(suppressedClientIds?.has(local.clientMessageId)));
    const buildPost = (local: Submission, canonicalEcho?: NexusConversationRow): NexusConversationRow => {
      // Replacing a numbered echo with a transcript index makes a saved
      // prompt sort as legacy history, ahead of every numbered answer.
      const order: NexusRowOrder =
        (canonicalEcho?.order?.kind === "step" ? canonicalEcho.order : undefined) ??
        local.orderKey ??
        (canonicalEcho
          ? canonicalEcho.order ?? {
              kind: "arrival",
              tsMs: canonicalEcho.when || local.when,
              placeByOrder: true,
            }
          : {
              kind: "arrival",
              tsMs: local.when,
              ...(local.anchors.length > 0 ? { afterAnchors: local.anchors } : { emptyLaneAtSend: true }),
              placeByOrder: true,
            });
      return {
        ...canonicalEcho,
        key: local.key, author: me, authorKind: "human", sessionId: local.sessionId,
        mine: true, body: local.text, when: local.orderKey?.tsMs ?? canonicalEcho?.when ?? local.when,
        order,
        clientMessageId: local.clientMessageId,
        gapBefore: undefined,
        outgoingStatus: local.status,
        ...(local.waitingState ? { outgoingWaiting: local.waitingState } : {}),
        outgoingReason: local.reason,
        outgoingRetryable: local.retryable,
        outgoingTier: local.tier,
        outgoingRetryAfterMs: local.retryAfterMs,
        ...(local.exchangeId ? { outgoingExchangeId: local.exchangeId } : {}),
        ...(local.deliveryStage ? { outgoingDeliveryStage: local.deliveryStage } : {}),
      };
    };
    const placed = new Set<Submission>();
    const matchedEchoes = new Map<Submission, NexusConversationRow>();
    const rows: NexusConversationRow[] = [];
    for (let idx = 0; idx < orderedCanonical.length; idx += 1) {
      const row = orderedCanonical[idx]!;
      if (helperPartitionOf(row)) { rows.push(row); continue; }
      if (!row.mine || hasPactOrder(row) || row.channel || row.tool) {
        if (hasPactOrder(row)) {
          const localRecorded = byClient.get(row.clientMessageId ?? "") ?? byClient.get(row.messageId ?? "");
          if (localRecorded) {
            placed.add(localRecorded);
            // Preserve the optimistic bubble's stable React key across PACT arrival, and
            // keep the proxy/transcript primary order key alongside PACT coordinates so
            // PACT never overrides proxy/transcript order and disagreements are audited.
            const pact = pactOrderOf(row);
            const resolvedOrder =
              localRecorded.orderKey && row.order?.kind !== "proxy" && row.order?.kind !== "transcript"
                ? localRecorded.orderKey
                : row.order;
            rows.push({
              ...row,
              key: localRecorded.key,
              clientMessageId: row.clientMessageId ?? localRecorded.clientMessageId,
              ...(resolvedOrder ? { order: resolvedOrder } : {}),
              ...(pact ? { pactOrder: pact } : {}),
              outgoingStatus: localRecorded.status,
              ...(localRecorded.waitingState ? { outgoingWaiting: localRecorded.waitingState } : {}),
              outgoingReason: localRecorded.reason,
              outgoingRetryable: localRecorded.retryable,
              outgoingTier: localRecorded.tier,
              outgoingRetryAfterMs: localRecorded.retryAfterMs,
              ...(localRecorded.exchangeId ? { outgoingExchangeId: localRecorded.exchangeId } : {}),
              ...(localRecorded.deliveryStage ? { outgoingDeliveryStage: localRecorded.deliveryStage } : {}),
            });
            continue;
          }
        }
        rows.push(row);
        continue;
      }
      const aliases = interruptedReplacements?.get(row.clientMessageId ?? "");
      const local = byClient.get(row.clientMessageId ?? "") ?? byClient.get(row.messageId ?? "") ??
        aliases?.map((id) => byClient.get(id)).find(Boolean);
      if (!local) {
        if (isSuppressedCanonicalEcho(row)) continue;
        rows.push(row);
        continue;
      }
      if (isSuppressed(local)) continue;
      if (local.orderKey) {
        if (!matchedEchoes.has(local)) matchedEchoes.set(local, row);
        continue;
      }
      if (!placed.has(local)) {
        rows.push(buildPost(local, row));
        placed.add(local);
      }
    }
    for (const local of outgoing) {
      if (placed.has(local) || isSuppressed(local)) continue;
      const matchedEcho = matchedEchoes.get(local);
      const anchor = lastIndex(
        rows,
        (row) => rowMarkers(row).some((value) => local.anchors.includes(value)),
      );
      if (isSettled(local.status) && anchor < 0 && !matchedEcho) continue;
      rows.push(buildPost(local, matchedEcho));
    }
    return orderConversationRows(rows);
  }
}
