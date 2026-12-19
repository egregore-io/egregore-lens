/**
 * Shared structured chat order audit log + per-session misplacement counters (T-1803).
 *
 * Records every audited live/reload placement transition to:
 *   1. In-memory reactive per-session counters surfaced in Lens Logs (`LogsDockSurface`).
 *   2. Console (`[lens:order]`) for local dev/journal inspection.
 *   3. Lens's own `logs.append_nexus_events` pipeline (`event: "lens.delivery.order_audit"`,
 *      `component: "lens.delivery"`) so Owner can inspect every message's initial position
 *      versus its proper PACT/nativePosition index directly in Lens Logs.
 */

export type ChatOrderAuditReason = "arrival" | "nativePosition" | "pact" | "reload";

export type ChatOrderAuditConfirmedBy = "proxy" | "transcript" | "hook" | "pact" | "acp";

export interface ChatOrderAuditPayload {
  session: string;
  clientMessageId: string | null;
  messageId: string | null;
  initialIndex: number;
  finalIndex: number;
  moved_by: number;
  reason: ChatOrderAuditReason;
  harness: string | null;
  confirmedBy: ChatOrderAuditConfirmedBy | null;
  pactDisagreement?: boolean;
}

export interface ChatOrderAuditRecord extends ChatOrderAuditPayload {
  ts: number;
  /** Non-zero when this specific event shifted the row relative to its immediately preceding index. */
  stepMovedBy: number;
  /** True when the row already carried PACT coordinates prior to this shift. */
  afterPact: boolean;
}

export interface SessionOrderAuditStats {
  session: string;
  harness: string | null;
  misplacements: number;
  movesAfterPact: number;
  pactDisagreements: number;
  totalAudited: number;
  lastReason: ChatOrderAuditReason | null;
  lastMovedBy: number;
  lastUpdatedAt: number;
}

export interface ChatOrderAuditSnapshot {
  version: number;
  totalMisplacements: number;
  totalMovesAfterPact: number;
  totalPactDisagreements: number;
  bySession: ReadonlyMap<string, SessionOrderAuditStats>;
}

const MAX_SESSIONS = 128;
const MAX_PENDING_LOG_ENTRIES = 200;

const sessionStats = new Map<string, SessionOrderAuditStats>();
const listeners = new Set<() => void>();
let snapshotVersion = 0;
let cachedSnapshot: ChatOrderAuditSnapshot = {
  version: 0,
  totalMisplacements: 0,
  totalMovesAfterPact: 0,
  totalPactDisagreements: 0,
  bySession: new Map(),
};

const pendingAuditLogs: Array<Record<string, unknown>> = [];
let auditLogFlushTimer: ReturnType<typeof setTimeout> | null = null;

function rebuildSnapshot(): void {
  snapshotVersion += 1;
  let totalMisplacements = 0;
  let totalMovesAfterPact = 0;
  let totalPactDisagreements = 0;
  const copy = new Map<string, SessionOrderAuditStats>();
  for (const [key, stats] of sessionStats) {
    totalMisplacements += stats.misplacements;
    totalMovesAfterPact += stats.movesAfterPact;
    totalPactDisagreements += stats.pactDisagreements;
    copy.set(key, { ...stats });
  }
  cachedSnapshot = {
    version: snapshotVersion,
    totalMisplacements,
    totalMovesAfterPact,
    totalPactDisagreements,
    bySession: copy,
  };
  for (const listener of [...listeners]) listener();
}

function flushOrderAuditLogs(): void {
  auditLogFlushTimer = null;
  if (pendingAuditLogs.length === 0) return;
  const batch = pendingAuditLogs.splice(0, 50);
  try {
    const bridge = (
      globalThis as {
        lensElectron?: {
          invoke?: (cmd: string, args: unknown) => Promise<unknown>;
        };
      }
    ).lensElectron;
    if (bridge && typeof bridge.invoke === "function") {
      void bridge
        .invoke("logs.append_nexus_events", { entries: batch })
        .catch(() => {});
    }
  } catch {
    // Audit logging must never disrupt chat rendering.
  }
  if (pendingAuditLogs.length > 0 && !auditLogFlushTimer) {
    auditLogFlushTimer = setTimeout(flushOrderAuditLogs, 250);
  }
}

export function flushChatOrderAuditLogsNow(): void {
  if (auditLogFlushTimer) {
    clearTimeout(auditLogFlushTimer);
    auditLogFlushTimer = null;
  }
  flushOrderAuditLogs();
}

export function subscribeChatOrderAudit(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getChatOrderAuditSnapshot(): ChatOrderAuditSnapshot {
  return cachedSnapshot;
}

export function getSessionOrderAuditStats(
  session: string | null | undefined,
): SessionOrderAuditStats | null {
  const clean = typeof session === "string" ? session.trim() : "";
  if (!clean) return null;
  return cachedSnapshot.bySession.get(clean) ?? null;
}

/**
 * Record one structured order-audit event, update per-session misplacement counters,
 * emit `[lens:order]` to console, and forward to Lens Logs (`lens.delivery.order_audit`).
 */
export function recordChatOrderAuditEvent(record: ChatOrderAuditRecord): void {
  const session = record.session.trim();
  if (!session) return;

  const prev = sessionStats.get(session);
  const pactDisagreement = record.pactDisagreement === true;
  const misplaced = (record.stepMovedBy !== 0 && record.reason !== "arrival") || pactDisagreement;
  const movedAfterPact = record.stepMovedBy !== 0 && record.reason !== "arrival" && record.afterPact;
  const next: SessionOrderAuditStats = {
    session,
    harness: record.harness ?? prev?.harness ?? null,
    misplacements: (prev?.misplacements ?? 0) + (misplaced ? 1 : 0),
    movesAfterPact: (prev?.movesAfterPact ?? 0) + (movedAfterPact ? 1 : 0),
    pactDisagreements: (prev?.pactDisagreements ?? 0) + (pactDisagreement ? 1 : 0),
    totalAudited: (prev?.totalAudited ?? 0) + 1,
    lastReason: record.reason,
    lastMovedBy: record.moved_by,
    lastUpdatedAt: record.ts,
  };
  sessionStats.delete(session);
  sessionStats.set(session, next);
  while (sessionStats.size > MAX_SESSIONS) {
    const oldest = sessionStats.keys().next().value;
    if (oldest === undefined) break;
    sessionStats.delete(oldest);
  }
  rebuildSnapshot();

  const payload: ChatOrderAuditPayload = {
    session,
    clientMessageId: record.clientMessageId,
    messageId: record.messageId,
    initialIndex: record.initialIndex,
    finalIndex: record.finalIndex,
    moved_by: record.moved_by,
    reason: record.reason,
    harness: record.harness,
    confirmedBy: record.confirmedBy,
    ...(pactDisagreement ? { pactDisagreement: true } : {}),
  };
  const idLabel = record.clientMessageId || record.messageId || "row";
  const signedDelta = record.moved_by > 0 ? `+${record.moved_by}` : String(record.moved_by);
  const summary =
    `order ${record.reason}: ${idLabel} idx ${record.initialIndex}->${record.finalIndex} ` +
    `(moved_by=${signedDelta}, harness=${record.harness ?? "unknown"}, confirmedBy=${record.confirmedBy ?? "none"}` +
    `${pactDisagreement ? ", pactDisagreement=true" : ""})`;

  try {
    // T-1890: keep full dev verbosity but route strictly through the structured Lens log bridge
    // into unified logs.db instead of dumping unstructured JSON lines to journalctl stdout.
    pendingAuditLogs.push({
      event: "lens.delivery.order_audit",
      level: misplaced ? "warn" : "info",
      component: "lens.delivery",
      summary,
      outcome: misplaced ? "retry" : "ok",
      session_id: session,
      ...(record.clientMessageId ? { client_message_id: record.clientMessageId } : {}),
      data: {
        ...payload,
        step_moved_by: record.stepMovedBy,
        after_pact: record.afterPact,
        session_misplacements: next.misplacements,
        session_moves_after_pact: next.movesAfterPact,
      },
    });
    if (pendingAuditLogs.length > MAX_PENDING_LOG_ENTRIES) {
      pendingAuditLogs.splice(0, pendingAuditLogs.length - MAX_PENDING_LOG_ENTRIES);
    }
    if (!auditLogFlushTimer) {
      auditLogFlushTimer = setTimeout(flushOrderAuditLogs, 250);
    }
  } catch {
    // Audit logging must never disrupt chat rendering.
  }
}

/** Reset in-memory order-audit state (unit tests). */
export function resetChatOrderAuditForTests(): void {
  if (auditLogFlushTimer) {
    clearTimeout(auditLogFlushTimer);
    auditLogFlushTimer = null;
  }
  pendingAuditLogs.length = 0;
  sessionStats.clear();
  rebuildSnapshot();
}
