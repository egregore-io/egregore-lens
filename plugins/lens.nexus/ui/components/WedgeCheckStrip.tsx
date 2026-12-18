import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { isNexusDeliveryConfirmed } from "../deliveryOrder";
import type { NexusMember, NexusRuntime } from "../model";
import type { NexusSessionLaneAuthority, NexusUi } from "../runtime";
import type { NexusSessionStreamState } from "../sessionStreamStore";
import {
  readAttachedTerminalScreenSnapshot,
  redrawAttachedTerminal,
  sendAttachedTerminalKey,
  subscribeAttachedTerminalSnapshots,
} from "../terminalProvider";
import {
  evaluateHarnessWedgeCheck,
  type WedgeActionId,
  type WedgeCheckVerdict,
  type WedgeEvidence,
  type WedgeOfferedAction,
} from "../wedgeCheck";

export type WedgeActionHandlers = Partial<Record<WedgeActionId, () => Promise<void> | void>>;

const WEDGE_TICK_MS = 15_000;
const PENDING_QUEUE_STATES = new Set(["queued", "claimed", "started"]);

/**
 * T-1839: Evidence-only per-harness wedge strip rendered inside a Nexus session lane.
 * - Never labels an agent "Wedged" unless `verdict.kind === "confirmed_wedged"`.
 * - Never auto-executes recovery: every offered action runs strictly on operator click.
 */
export function WedgeCheckStrip({
  verdict,
  handlers,
  onDismiss,
}: {
  verdict: WedgeCheckVerdict;
  handlers: WedgeActionHandlers;
  onDismiss?: () => void;
}) {
  const [busyAction, setBusyAction] = useState<WedgeActionId | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  if (verdict.kind === "active") return null;

  const isConfirmed = verdict.kind === "confirmed_wedged";
  const runnableActions = verdict.actions.filter((action) => typeof handlers[action.id] === "function");

  const runAction = async (action: WedgeOfferedAction) => {
    const fn = handlers[action.id];
    if (!fn || busyAction !== null) return;
    setBusyAction(action.id);
    setActionError(null);
    try {
      await fn();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setActionError(msg.trim() || `${action.label} failed`);
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      className="nx-wedge-strip"
      data-testid="wedge-check-strip"
      data-verdict={verdict.kind}
      data-harness={verdict.harnessKind}
      role={isConfirmed ? "status" : "note"}
    >
      <div className="nx-wedge-strip__body">
        <div className="nx-wedge-strip__headline">
          {isConfirmed ? (
            <span className="nx-wedge-strip__badge" data-testid="wedge-check-badge">
              Wedged
            </span>
          ) : null}
          <span className="nx-wedge-strip__text">
            {isConfirmed ? verdict.reason : verdict.headline}
          </span>
        </div>
        {verdict.facts.length > 0 ? (
          <div className="nx-wedge-strip__facts" data-testid="wedge-check-facts">
            {verdict.facts.join(" · ")}
          </div>
        ) : null}
        {actionError ? (
          <div className="nx-wedge-strip__error" role="alert">
            {actionError}
          </div>
        ) : null}
      </div>
      <div className="nx-wedge-strip__actions">
        {runnableActions.map((action) => (
          <button
            key={action.id}
            type="button"
            className="nx-wedge-strip__btn"
            data-tone={action.tone ?? "default"}
            data-action={action.id}
            title={action.description}
            disabled={busyAction !== null}
            onClick={() => {
              void runAction(action);
            }}
          >
            {busyAction === action.id ? `${action.label}…` : action.label}
          </button>
        ))}
        {!isConfirmed && onDismiss ? (
          <button
            type="button"
            className="nx-wedge-strip__btn"
            data-action="dismiss"
            onClick={onDismiss}
          >
            Dismiss
          </button>
        ) : null}
      </div>
    </div>
  );
}

export type SessionWedgeRuntimeInput = Pick<
  NexusRuntime,
  "harness" | "transport" | "presence" | "active" | "stoppedAt" | "startedAt" | "lastHeartbeat"
>;

/**
 * Pure live-evidence projector used by `SessionWedgeCheckBand`.
 * - Derives `lastActivityAtMs` strictly from real stream/delivery/terminal activity
 *   (falling back to `runtime.startedAt` only when no stream/delivery activity exists;
 *   NEVER from `runtime.lastHeartbeat`, which refreshes every ~15s for any alive PID).
 * - Wires `backgroundTaskRunning` from `laneMember.backgroundTasks`.
 * - Returns `null` when session identity or harness is unknown so unloaded harnesses
 *   never misclassify as `pi`.
 */
export function buildSessionWedgeEvidence(params: {
  sessionId: string | null;
  laneMember: Pick<NexusMember, "agent" | "presence" | "backgroundTasks"> | null;
  runtime: SessionWedgeRuntimeInput | null;
  streamSnapshot: Pick<NexusSessionStreamState, "rows" | "queueCommands" | "deliveryEvents">;
  liveSubagentsCount: number;
  pendingHitlCount: number;
  terminalSnapshot: ReturnType<typeof readAttachedTerminalScreenSnapshot>;
  nowMs: number;
}): WedgeEvidence | null {
  const {
    sessionId,
    laneMember,
    runtime,
    streamSnapshot,
    liveSubagentsCount,
    pendingHitlCount,
    terminalSnapshot,
    nowMs,
  } = params;
  const rawHarness = (runtime?.harness ?? laneMember?.agent ?? "").trim();
  if (!sessionId || !rawHarness) return null;

  let pendingQueueCount = 0;
  let oldestPendingMs: number | null = null;
  const pendingQueueStates: string[] = [];
  for (const cmd of streamSnapshot.queueCommands.values()) {
    const confirmedByNexus = Boolean(
      cmd.clientMessageId &&
        isNexusDeliveryConfirmed(streamSnapshot.deliveryEvents?.get(cmd.clientMessageId)),
    );
    const isPending =
      PENDING_QUEUE_STATES.has(cmd.state) ||
      (cmd.nativeQueued === true && !confirmedByNexus);
    if (!isPending) continue;
    pendingQueueCount += 1;
    pendingQueueStates.push(cmd.nativeQueued === true ? "native_queued" : cmd.state);
    const ts = typeof cmd.createdAt === "number" && cmd.createdAt > 0 ? cmd.createdAt : null;
    if (ts !== null && (oldestPendingMs === null || ts < oldestPendingMs)) {
      oldestPendingMs = ts;
    }
  }

  let lastActivityAtMs: number | null = null;
  let activeToolRunning = false;
  for (const row of streamSnapshot.rows.values()) {
    if (typeof row.when === "number" && row.when > 0) {
      if (lastActivityAtMs === null || row.when > lastActivityAtMs) {
        lastActivityAtMs = row.when;
      }
    }
    if (row.tool?.status === "running") {
      activeToolRunning = true;
    }
  }
  if (streamSnapshot.deliveryEvents) {
    for (const ev of streamSnapshot.deliveryEvents.values()) {
      const evTs =
        (typeof ev.nativePosition?.tsMs === "number" && ev.nativePosition.tsMs > 0
          ? ev.nativePosition.tsMs
          : null) ??
        (typeof ev.ts === "number" && ev.ts > 0 ? ev.ts : null);
      if (evTs !== null && (lastActivityAtMs === null || evTs > lastActivityAtMs)) {
        lastActivityAtMs = evTs;
      }
    }
  }
  if (
    lastActivityAtMs === null &&
    !(terminalSnapshot.attached && terminalSnapshot.lastOutputAtMs !== null) &&
    typeof runtime?.startedAt === "number" &&
    runtime.startedAt > 0
  ) {
    lastActivityAtMs = runtime.startedAt;
  }

  const backgroundTaskRunning =
    typeof laneMember?.backgroundTasks === "number" && laneMember.backgroundTasks > 0;

  return {
    harness: rawHarness,
    transport: runtime?.transport ?? null,
    presence: runtime?.presence ?? laneMember?.presence,
    runtimeActive: typeof runtime?.active === "boolean" ? runtime.active : null,
    runtimeStopped: runtime?.stoppedAt != null,
    nowMs,
    lastActivityAtMs,
    activeToolRunning,
    backgroundTaskRunning,
    subagentRunning: liveSubagentsCount > 0,
    pendingQueueCount,
    oldestPendingQueueAgeSecs:
      oldestPendingMs !== null ? Math.max(0, Math.floor((nowMs - oldestPendingMs) / 1000)) : null,
    pendingQueueStates,
    pendingHitlCount,
    terminal: terminalSnapshot,
  };
}

/**
 * Session-scoped container wired into `Conversation.tsx` right next to `CompactingStrip`.
 * Passively reads already-attached terminal snapshots (never auto-attaches) and evaluates
 * the per-harness wedge checker on a lightweight 15s tick while the session lane is active.
 */
export function SessionWedgeCheckBand({
  ui,
  target,
  sessionAuthority,
  laneMember,
  runtime,
  streamSnapshot,
  liveSubagentsCount,
  pendingHitlCount,
  openTerminal,
  active,
}: {
  ui: NexusUi;
  target: string;
  sessionAuthority?: NexusSessionLaneAuthority;
  laneMember: NexusMember | null;
  runtime: SessionWedgeRuntimeInput | null;
  streamSnapshot: NexusSessionStreamState;
  liveSubagentsCount: number;
  pendingHitlCount: number;
  openTerminal?: (() => void) | null;
  active: boolean;
}) {
  const sessionId = sessionAuthority?.sessionId ?? laneMember?.sessionId ?? null;
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!active || !sessionId) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, WEDGE_TICK_MS);
    return () => window.clearInterval(timer);
  }, [active, sessionId]);

  const terminalSnapshot = useSyncExternalStore(
    subscribeAttachedTerminalSnapshots,
    () => readAttachedTerminalScreenSnapshot(sessionId),
    () => readAttachedTerminalScreenSnapshot(sessionId),
  );

  const verdict = useMemo<WedgeCheckVerdict>(() => {
    const evidence = buildSessionWedgeEvidence({
      sessionId,
      laneMember,
      runtime,
      streamSnapshot,
      liveSubagentsCount,
      pendingHitlCount,
      terminalSnapshot,
      nowMs,
    });
    if (!evidence) return { kind: "active" };
    return evaluateHarnessWedgeCheck(evidence);
  }, [
    laneMember?.agent,
    laneMember?.backgroundTasks,
    laneMember?.presence,
    liveSubagentsCount,
    nowMs,
    pendingHitlCount,
    runtime?.active,
    runtime?.harness,
    runtime?.presence,
    runtime?.startedAt,
    runtime?.stoppedAt,
    runtime?.transport,
    sessionId,
    streamSnapshot.deliveryEvents,
    streamSnapshot.queueCommands,
    streamSnapshot.rows,
    terminalSnapshot,
  ]);

  const verdictDismissKey =
    verdict.kind === "plain_fact" ? `${sessionId}:${verdict.harnessKind}:${verdict.headline}` : null;
  if (verdict.kind === "active") return null;
  if (verdict.kind === "plain_fact" && dismissedKey === verdictDismissKey) return null;

  const sendCtrlLOnRedraw = verdict.harnessKind === "agy" || verdict.harnessKind === "claude";
  const handlers: WedgeActionHandlers = {
    ...(sessionId && terminalSnapshot.attached && !terminalSnapshot.exited
      ? {
          redraw: async () => {
            await redrawAttachedTerminal(sessionId, { sendCtrlL: sendCtrlLOnRedraw });
          },
          nudge_submit: async () => {
            await sendAttachedTerminalKey(sessionId, "\r");
          },
        }
      : {}),
    ...(openTerminal ? { open_terminal: openTerminal } : {}),
    ...(sessionAuthority
      ? {
          reconcile_queue: async () => {
            await ui.refreshQueueProjection(target, sessionAuthority);
          },
          interrupt: async () => {
            const clientMessageId = ui.createSessionMessageId(target);
            await ui.interruptSession(target, clientMessageId, sessionAuthority, {
              clientClickedAtMs: Date.now(),
            });
          },
        }
      : {}),
    ...(laneMember && typeof ui.runAgentLifecycleAction === "function"
      ? {
          resume: async () => {
            await ui.runAgentLifecycleAction(laneMember, "resume");
          },
        }
      : {}),
  };

  return (
    <WedgeCheckStrip
      verdict={verdict}
      handlers={handlers}
      onDismiss={
        verdict.kind === "plain_fact" && verdictDismissKey
          ? () => setDismissedKey(verdictDismissKey)
          : undefined
      }
    />
  );
}
