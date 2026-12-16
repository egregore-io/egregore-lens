import type { NexusConversationRow } from "./chatContract";
import {
  operatorInput,
  type NexusDeliveryStatusEvent,
  type NexusQueueCommand,
  type NexusSessionStreamStore,
} from "./sessionStreamStore";

export type OutgoingDeliveryTier = "proxy" | "hook" | "pact" | "acp";

type Submission = {
  key: string;
  clientMessageId: string;
  retiredClients: Set<string>;
  gateway: string;
  agentId: string;
  sessionId: string;
  text: string;
  when: number;
  sentAt?: number;
  turnEndRevisionAtSent?: number;
  anchors: readonly string[];
  status: NonNullable<NexusConversationRow["outgoingStatus"]>;
  waitingState?: "busy" | "compacting";
  /** True once a newer live assistant/agent output arrived in this lane after send (T-1651). */
  liveReplyObserved?: boolean;
  tier?: OutgoingDeliveryTier;
  reason?: string;
  retryAfterMs?: number;
  retryable: boolean;
  settleTimer?: ReturnType<typeof setTimeout>;
  /** Only an explicit pre-dispatch or post-send failure allows this action. */
  retry?: (clientId: string) => Promise<void>;
  activityState?: () => "idle" | "busy" | "compacting";
  isCurrent(): boolean;
};

type Pointer = { lane: string; row: Submission };
const MAX_ROWS = 256;
export const DEFAULT_SENT_SETTLE_TIMEOUT_MS = 30_000;
const UNKNOWN: NonNullable<NexusConversationRow["outgoingStatus"]> = "unconfirmed";

const TIER_RANK: Record<OutgoingDeliveryTier, number> = {
  acp: 0,
  hook: 1,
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
      void bridge.invoke("logs.append_nexus_events", { entries: batch }).catch(() => {});
    }
  } catch {
    // Logging must never disrupt UI state transitions.
  }
}

function logDeliveryTransition(
  row: Submission,
  fromState: string,
  toState: string,
  confirmedBy?: OutgoingDeliveryTier,
  extra?: { provider?: string; status?: number; errorKind?: string; retryAfterMs?: number; reason?: string },
) {
  if (fromState === toState) return;
  const payload = {
    clientMessageId: row.clientMessageId,
    sessionId: row.sessionId,
    fromState,
    toState,
    confirmedBy: confirmedBy ?? row.tier ?? null,
    ...(extra?.provider ? { provider: extra.provider } : {}),
    ...(typeof extra?.status === "number" ? { status: extra.status } : {}),
    ...(extra?.errorKind ? { errorKind: extra.errorKind } : {}),
    ...(typeof extra?.retryAfterMs === "number" ? { retryAfterMs: extra.retryAfterMs } : {}),
    ...(extra?.reason ? { reason: extra.reason } : {}),
  };
  try {
    console.info("[lens:delivery]", JSON.stringify(payload));
    pendingDeliveryLogs.push({
      event: "lens.delivery.transition",
      level: toState === "failed" ? "warn" : "info",
      component: "lens.delivery",
      summary: `delivery ${fromState} -> ${toState}${extra?.reason ? ` (${extra.reason})` : ""}`,
      outcome: toState === "failed" ? "fail" : toState === "confirmed" || toState === "sent" ? "ok" : "held",
      session_id: row.sessionId,
      client_message_id: row.clientMessageId,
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

  private armSettleTimer(row: Submission) {
    if (row.settleTimer !== undefined || this.settleTimeoutMs <= 0) return;
    row.settleTimer = setTimeout(() => {
      row.settleTimer = undefined;
      if (row.status !== "sent" || row.liveReplyObserved) return;
      // T-1594: while the agent is actively compacting or busy on a turn,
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
      row.retryable = row.retry !== undefined;
      logDeliveryTransition(row, from, "failed", row.tier, { reason: row.reason });
      this.change();
    }, this.settleTimeoutMs);
  }

  clear() {
    if (!this.rows.size) return;
    for (const { row } of this.rows.values()) this.clearTimer(row);
    this.rows.clear();
    this.change();
  }

  begin(lane: string, options: {
    clientMessageId: string; gateway: string; agentId: string; sessionId: string; text: string;
    canonical: readonly NexusConversationRow[]; isCurrent(): boolean;
    activityState?: () => "idle" | "busy" | "compacting";
    retry?: (clientId: string) => Promise<void>;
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
    this.rows.set(key, { lane, row: {
      key, clientMessageId: options.clientMessageId, retiredClients: new Set(),
      gateway: options.gateway, agentId: options.agentId, sessionId: options.sessionId,
      text: options.text, when: this.now(), anchors, status: "sending", retryable: false,
      retry: options.retry, activityState: options.activityState, isCurrent: options.isCurrent,
    } });
    this.change();
  }

  /** Tier 1 (proxy) or Tier 2 (hook) fast confirmation: transitions `sending -> sent`,
   * never downgrading `proxy` to `hook` or `in_context` to `sent`. Arms the 30s PACT settle timer. */
  confirmTier(
    lane: string,
    clientMessageId: string,
    tier: "proxy" | "hook",
    extra?: { provider?: string; turnEndRevision?: number },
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
    row.reason = error.reason;
    row.retryAfterMs = error.retryAfterMs;
    if (error.tier) row.tier = error.tier;
    row.retryable = row.retry !== undefined;
    logDeliveryTransition(row, from, "failed", row.tier, error);
    this.change();
    return true;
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

  /** Explicitly dismiss a failed or unconfirmed local outgoing bubble (T-1595). */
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

  async retry(lane: string, rowId: string, clientMessageId: () => string) {
    const item = this.rows.get(rowId);
    if (!item || item.lane !== lane || !item.row.isCurrent() ||
        item.row.status !== "failed" || !item.row.retryable || !item.row.retry) {
      throw new Error("This message can no longer be retried in this conversation.");
    }
    const row = item.row;
    this.clearTimer(row);
    const id = clientMessageId();
    row.retiredClients.add(row.clientMessageId);
    if (row.retiredClients.size > 16) row.retiredClients.delete(row.retiredClients.values().next().value!);
    row.clientMessageId = id;
    row.status = "sending";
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
      await item.row.retry!(id);
    } catch (error) {
      // The owner classified any actual wire refusal before returning. Other
      // exceptions here are local validation of this exact retry.
      if (row.status === "sending" || row.status === "sent") {
        this.refuse(lane, id, error instanceof Error ? error.message : String(error), true);
      }
      throw error;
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
      const agentDeliveries: Array<{ when: number; markers: readonly string[] }> = [];
      for (const [rowKey, row] of snapshot.rows.entries()) {
        // Track live assistant/agent/tool outputs so a sent message does not stay
        // stuck on "Waiting for agent…" after the live runtime has already replied (T-1651).
        const role = (row.role ?? "").trim().toLowerCase();
        if (
          (role === "assistant" || role === "agent" || role === "tool") &&
          ((typeof row.text === "string" && row.text.trim().length > 0) || Boolean(row.tool)) &&
          typeof row.when === "number" &&
          Number.isFinite(row.when)
        ) {
          const markers: string[] = [];
          for (const candidate of [rowKey, row.id, row.messageId, row.occurrenceId, row.tool?.id]) {
            const trimmed = typeof candidate === "string" ? candidate.trim() : "";
            if (trimmed && !markers.includes(trimmed)) markers.push(trimmed);
          }
          agentDeliveries.push({ when: row.when, markers });
        }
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
      const latestTurnEvent: NexusDeliveryStatusEvent | undefined = deliveryEvents?.get("__turn_latest__");
      for (const row of waiting) {
        const command = commands.get(row.clientMessageId);
        const exact = command?.sessionId === row.sessionId ? command : null;
        const observed = received.get(row.clientMessageId);
        const text = exact?.text || row.text;
        const recorded = observed?.sessionId === row.sessionId && observed.agentId === row.agentId &&
          observed.gateway.replace(/\/+$/u, "") === row.gateway.replace(/\/+$/u, "") && observed.text === text;

        const exactEvent = deliveryEvents?.get(row.clientMessageId);
        // T-1456: direct PACT recorder push (`kind: "pact_recorded"`, `state: "in_context"`)
        // settles the message immediately in the same loop without waiting for transcript polling.
        const pactEventRecorded = Boolean(
          exactEvent && (exactEvent.state === "in_context" || exactEvent.kind === "pact_recorded"),
        );

        // Tier 3 (PACT recording) is final authority and heals even a `failed` row
        // (e.g. after a transient proxy error where the harness auto-retried).
        if (recorded || pactEventRecorded) {
          const from = row.status;
          this.clearTimer(row);
          row.waitingState = undefined;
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

        // Apply structured proxy/hook/turn delivery events from the daemon stream.
        const isQueued = exact?.state === "queued" || exact?.state === "saving";
        const applicableEvent = exactEvent ?? (
          !isQueued && latestTurnEvent && latestTurnEvent.ts >= row.when && (
            latestTurnEvent.state === "failed" ||
            (latestTurnEvent.state === "sent" && row.status === "sending")
          )
            ? latestTurnEvent
            : undefined
        );
        if (applicableEvent) {
          if (applicableEvent.state === "failed" && row.status !== "failed") {
            const from = row.status;
            this.clearTimer(row);
            row.waitingState = undefined;
            row.status = "failed";
            row.tier = applicableEvent.tier;
            row.reason = applicableEvent.reason || "Upstream delivery failed";
            row.retryAfterMs = applicableEvent.retryAfterMs;
            row.retryable = row.retry !== undefined;
            logDeliveryTransition(row, from, "failed", applicableEvent.tier, {
              provider: applicableEvent.provider,
              status: applicableEvent.status,
              errorKind: applicableEvent.errorKind,
              retryAfterMs: applicableEvent.retryAfterMs,
              reason: row.reason,
            });
            changed = true;
            continue;
          }
          if (applicableEvent.state === "sent" && (applicableEvent.tier === "proxy" || applicableEvent.tier === "hook")) {
            const from = row.status;
            if (!row.tier || TIER_RANK[applicableEvent.tier] > TIER_RANK[row.tier]) {
              row.tier = applicableEvent.tier;
              changed = true;
            }
            if (row.status === "sending") {
              row.status = "sent";
              row.sentAt = this.now();
              row.turnEndRevisionAtSent = snapshot.turnEndRevision;
              row.reason = undefined;
              row.retryAfterMs = undefined;
              row.retryable = false;
              this.armSettleTimer(row);
              logDeliveryTransition(row, from, "sent", row.tier, { provider: applicableEvent.provider });
              changed = true;
            }
          }
        }

        // T-1625: Do NOT fail a `sent` message immediately when `turnEndRevision`
        // advances. Mid-turn injected inputs are often acted on inside the running
        // turn (or queued for the next turn) while PACT records them asynchronously
        // after `turn_complete`. PACT (recorded || pactEventRecorded above) is the
        // authority; the 30s settle watchdog (with T-1594 busy/compacting deferral)
        // remains the bounded fallback if PACT truly never records the input.

        const uncertain = Boolean(exact?.deliveryEvidence);
        const failed = exact?.state === "failed" || exact?.state === "cancelled";
        // Never mark a queued follow-up as `sent` or arm the 30s / turn-end
        // reconciliation while it is still waiting in the queue (T-1422).
        const dispatched = Boolean(exact && exact.state !== "saving" && exact.state !== "queued");
        const next = uncertain ? UNKNOWN : failed ? "failed"
          : dispatched && row.status === "sending" ? "sent" : row.status;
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
            if (!row.liveReplyObserved) this.armSettleTimer(row);
          } else if (next === "failed" || next === UNKNOWN) {
            this.clearTimer(row);
            row.waitingState = undefined;
          }
          if (next !== "failed") row.retryable = false;
          logDeliveryTransition(row, from, next, row.tier, { reason });
          changed = true;
        }

        // T-1651: if the live runtime has already delivered a post-send assistant/agent
        // reply in this lane (not one of the pre-send anchor rows), clear any stale
        // "Waiting for agent…" indicator and suppress the 30s failure timeout while
        // still letting PACT promote the row to `in_context` once recording catches up.
        if (row.status === "sent" && !row.liveReplyObserved && agentDeliveries.length > 0) {
          const hasSubsequentReply = agentDeliveries.some(
            (entry) =>
              entry.when >= row.when &&
              !entry.markers.some((m) => row.anchors.includes(m)),
          );
          if (hasSubsequentReply) {
            row.liveReplyObserved = true;
            this.clearTimer(row);
            if (row.waitingState !== undefined) {
              row.waitingState = undefined;
              changed = true;
            }
          }
        }
      }
    }
    if (changed) this.change();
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
        (isSettled(item.row.status) || (item.row.retryable && state === "failed"))) ||
        (state === "failed" && item.row.retiredClients.has(clientMessageId))));
  }

  /** Pending (`sending`) outgoing rows for this lane that are not yet represented in
   * the server queue projection, so they appear in the composer aux bar instead of the
   * transcript until confirmed `sent` (T-1513). */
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
    if (!outgoing.length) return canonical;
    const byClient = new Map(outgoing.map((row) => [row.clientMessageId, row]));
    // A pending (`sending`) or aux-bar-queued message must live ONLY in the composer
    // auxiliary bar until confirmed `sent`, never as a transcript bubble (T-1513).
    const isSuppressed = (local: Submission) =>
      local.status === "sending" ||
      (!isSettled(local.status) && Boolean(suppressedClientIds?.has(local.clientMessageId)));
    const buildPost = (local: Submission, canonicalEcho?: NexusConversationRow): NexusConversationRow => ({
      ...canonicalEcho,
      key: local.key, author: me, authorKind: "human", sessionId: local.sessionId,
      mine: true, body: local.text, when: local.when, clientMessageId: local.clientMessageId,
      gapBefore: undefined,
      outgoingStatus: local.status,
      ...(local.waitingState ? { outgoingWaiting: local.waitingState } : {}),
      outgoingReason: local.reason,
      outgoingRetryable: local.retryable,
      outgoingTier: local.tier,
      outgoingRetryAfterMs: local.retryAfterMs,
    });
    const placed = new Set<Submission>();
    const rows: NexusConversationRow[] = [];
    for (const row of canonical) {
      if (!row.mine || row.evidence || row.channel || row.tool) {
        rows.push(row);
        continue;
      }
      const aliases = interruptedReplacements?.get(row.clientMessageId ?? "");
      const local = byClient.get(row.clientMessageId ?? "") ?? byClient.get(row.messageId ?? "") ??
        aliases?.map((id) => byClient.get(id)).find(Boolean);
      if (!local) {
        rows.push(row);
        continue;
      }
      if (isSuppressed(local)) continue;
      if (!placed.has(local)) {
        // Keep the canonical echo's authoritative chronological position in place
        // so queued/steered messages never yank back above completed turn output
        // or running tool groups via stale pre-dispatch anchors.
        rows.push(buildPost(local, row));
        placed.add(local);
      }
    }
    const localKeys = new Set(outgoing.map(({ key }) => key));
    for (const local of outgoing) {
      if (placed.has(local) || isSuppressed(local)) continue;
      const anchor = lastIndex(
        rows,
        (row) => rowMarkers(row).some((value) => local.anchors.includes(value)),
      );
      // Once a local outgoing row is confirmed settled (`in_context` / `delivered`),
      // canonical history owns it. If neither its canonical echo nor any pre-dispatch
      // anchor remains in the current window, never dump stale settled rows at the bottom.
      if (isSettled(local.status) && anchor < 0) continue;
      const post = buildPost(local);
      let position = anchor >= 0 ? anchor + 1 : local.anchors.length === 0 ? 0 : rows.length;
      while (position < rows.length && localKeys.has(rows[position]!.key)) position += 1;
      rows.splice(position, 0, post);
    }
    return rows;
  }
}
