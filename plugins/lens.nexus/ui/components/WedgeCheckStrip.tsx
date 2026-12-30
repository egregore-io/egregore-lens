import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Agent, type AgentHealth } from "@egregore/nexus-sdk/objects";
import { isBridgeOnlyAuthority } from "../bridgeAgents";
import {
  isNexusDeliveryConfirmed,
} from "../deliveryStatus";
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
  DEFAULT_BUSY_SILENCE_THRESHOLD_SECS,
  DEFAULT_IDLE_PENDING_THRESHOLD_SECS,
  PREVIOUS_BUILD_NOTE,
  evaluateHarnessWedgeCheck,
  liveDeliveryState,
  resolveWedgeHarnessKind,
  type AgentDoctorSnapshot,
  type WedgeActionId,
  type WedgeCheckVerdict,
  type WedgeEvidence,
  type WedgeOfferedAction,
} from "../wedgeCheck";

export type WedgeActionHandlers = Partial<Record<WedgeActionId, () => Promise<void> | void>>;

const PENDING_QUEUE_STATES = new Set(["queued", "claimed", "started"]);

type AgentDoctorRpcResponse = {
  available?: boolean;
  checkedAtMs?: number | null;
  healthy?: boolean | null;
  agent?: AgentDoctorSnapshot | null;
  reason?: string | null;
};

function isLoopbackGatewayUrl(url: string | null | undefined): boolean {
  if (!url || isBridgeOnlyAuthority(url)) return true;
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

function readModelReportObservedAtMs(modelReport: unknown): number | null {
  if (!modelReport || typeof modelReport !== "object") return null;
  const report = modelReport as Record<string, unknown>;
  let latest: number | null = null;
  const consider = (value: unknown) => {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      if (latest === null || value > latest) latest = value;
    }
  };
  const telemetry = report.telemetry;
  if (telemetry && typeof telemetry === "object") {
    const tel = telemetry as Record<string, unknown>;
    for (const key of ["context", "usage"]) {
      const slot = tel[key];
      if (!slot || typeof slot !== "object") continue;
      const obs = (slot as Record<string, unknown>).observation;
      if (!obs || typeof obs !== "object") continue;
      const obsObj = obs as Record<string, unknown>;
      consider(obsObj.observedAt);
      const meta = obsObj.metadata;
      if (meta && typeof meta === "object") {
        consider((meta as Record<string, unknown>).observedAt);
      }
    }
  }
  const responseReported = report.responseReported;
  if (responseReported && typeof responseReported === "object") {
    const obs = (responseReported as Record<string, unknown>).observation;
    if (obs && typeof obs === "object") {
      consider((obs as Record<string, unknown>).observedAt);
    }
  }
  return latest;
}

/**
 * Evidence-only per-harness wedge strip rendered inside a Nexus session lane.
 * - Uses live `nexus agents doctor` state as authoritative truth for local sessions.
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
      data-tone={verdict.kind === "plain_fact" ? verdict.tone : undefined}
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
  | "harness"
  | "transport"
  | "presence"
  | "active"
  | "stoppedAt"
  | "startedAt"
  | "lastHeartbeat"
  | "modelReport"
  | "supervisionReport"
  | "health"
  | "incarnationRevision"
  | "remote"
>;

/**
 * Evaluate local session health strictly from validated `Agent.health`
 * (`Agent.decodeHealth`), prioritizing `delivery_stalled` first and keeping
 * `previousBuild` as a quiet info note when `state === "healthy"`.
 * Returns `null` when `state === "unknown"` (e.g. 0.3.9 daemons without
 * `Agent.health`) so the caller falls back to quiet `Agent` presence/supervision
 * checks without calling `agent.doctor`.
 */
export function evaluateLocalAgentHealth(
  evidence: WedgeEvidence,
  rawHealth: AgentHealth | unknown,
): WedgeCheckVerdict | null {
  const health = Agent.decodeHealth(rawHealth);
  if (health.state === "unknown") return null;

  const harnessKind = resolveWedgeHarnessKind(evidence.harness, evidence.transport);
  const harnessLabel = (evidence.harness || harnessKind).trim();

  if (health.state === "healthy") {
    if (health.previousBuild === true) {
      return {
        kind: "plain_fact",
        tone: "info",
        harnessKind,
        elapsedSecs: 0,
        headline: PREVIOUS_BUILD_NOTE,
        facts: [],
        actions: [],
      };
    }
    return { kind: "active" };
  }

  const reasons = health.reasons;
  const facts: string[] = [];
  if (evidence.runtimeActive === false) {
    facts.push("process not active");
  } else if (evidence.runtimeActive === true) {
    facts.push("process alive");
  }
  const presence = (evidence.presence ?? "").trim().toLowerCase();
  if (presence) facts.push(`status: ${presence.replace(/_/g, " ")}`);
  if (
    reasons.includes("delivery_stalled") &&
    typeof health.pendingDeliveries === "number" &&
    health.pendingDeliveries > 0
  ) {
    facts.push(`queued: ${health.pendingDeliveries}`);
  }
  if (health.previousBuild === true) {
    facts.push("previous Nexus build (restart to update)");
  }

  const isPty = (evidence.transport ?? "").trim().toLowerCase() !== "acp";
  const buildHealthActions = (primaryReason: string): WedgeOfferedAction[] => {
    const actions: WedgeOfferedAction[] = [];
    if (primaryReason === "delivery_stalled") {
      actions.push({
        id: "reconcile_queue",
        label: "Reconcile queue",
        description: "Refresh the queued message projection for this session.",
      });
      if (isPty) {
        actions.push({
          id: "open_terminal",
          label: "Open terminal",
          description: "Inspect the agent's live terminal.",
        });
      }
      actions.push({
        id: "interrupt",
        label: "Interrupt",
        description: "Interrupt the active turn if the session is stuck.",
        tone: "warn",
      });
      return actions;
    }
    if (primaryReason === "process_dead" || primaryReason === "backend_unavailable") {
      actions.push({
        id: "resume",
        label: "Resume",
        description: "Restart the agent session.",
        tone: "warn",
      });
      return actions;
    }
    if (isPty && (primaryReason === "input_unresponsive" || primaryReason === "prompt_not_ready")) {
      actions.push(
        {
          id: "open_terminal",
          label: "Open terminal",
          description: "Inspect the agent's live terminal.",
        },
        {
          id: "redraw",
          label: "Redraw",
          description: "Redraw the attached terminal.",
        },
      );
      return actions;
    }
    if (primaryReason === "inconsistent_state") {
      actions.push({
        id: "interrupt",
        label: "Interrupt",
        description: "Clear a stuck turn state.",
      });
    }
    return actions;
  };

  // Prioritize the stuck message (`delivery_stalled`) first.
  if (reasons.includes("delivery_stalled")) {
    const pending =
      typeof health.pendingDeliveries === "number" && health.pendingDeliveries > 0
        ? health.pendingDeliveries
        : 0;
    const reason =
      pending > 0
        ? `Message delivery stalled (${pending} queued)`
        : "Message delivery stalled";
    return {
      kind: "confirmed_wedged",
      harnessKind,
      elapsedSecs: 0,
      headline: `Wedged — ${reason}`,
      reason,
      facts,
      actions: buildHealthActions("delivery_stalled"),
    };
  }
  if (reasons.includes("process_dead") || reasons.includes("backend_unavailable")) {
    const reason = `${harnessLabel} process or backend is not alive`;
    return {
      kind: "confirmed_wedged",
      harnessKind,
      elapsedSecs: 0,
      headline: `Wedged — ${reason}`,
      reason,
      facts,
      actions: buildHealthActions("process_dead"),
    };
  }
  if (reasons.includes("quota_exhausted")) {
    const reason = `${harnessLabel} quota exhausted`;
    return {
      kind: "confirmed_wedged",
      harnessKind,
      elapsedSecs: 0,
      headline: `Wedged — ${reason}`,
      reason,
      facts,
      actions: buildHealthActions("quota_exhausted"),
    };
  }
  if (reasons.includes("external_holder")) {
    const reason = "Conversation is held by another process";
    return {
      kind: "confirmed_wedged",
      harnessKind,
      elapsedSecs: 0,
      headline: `Wedged — ${reason}`,
      reason,
      facts,
      actions: buildHealthActions("external_holder"),
    };
  }
  if (reasons.includes("input_unresponsive")) {
    const reason = `${harnessLabel} input is unresponsive`;
    return {
      kind: "confirmed_wedged",
      harnessKind,
      elapsedSecs: 0,
      headline: `Wedged — ${reason}`,
      reason,
      facts,
      actions: buildHealthActions("input_unresponsive"),
    };
  }
  if (reasons.includes("prompt_not_ready")) {
    const reason = `${harnessLabel} prompt is not ready`;
    return {
      kind: "confirmed_wedged",
      harnessKind,
      elapsedSecs: 0,
      headline: `Wedged — ${reason}`,
      reason,
      facts,
      actions: buildHealthActions("prompt_not_ready"),
    };
  }
  return {
    kind: "plain_fact",
    harnessKind,
    elapsedSecs: 0,
    headline: `${harnessLabel} health check flagged (${(reasons[0] ?? "inconsistent_state").replace(/_/g, " ")})`,
    facts,
    actions: buildHealthActions("inconsistent_state"),
  };
}

/**
 * Pure live-evidence projector used by `SessionWedgeCheckBand`.
 * - Carries authoritative live `doctor` state when available.
 * - Derives fallback `lastActivityAtMs` strictly from real stream/delivery/terminal/model-telemetry
 *   activity (falling back to `runtime.startedAt` only when no activity exists;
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
  doctor?: AgentDoctorSnapshot | null;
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
    doctor = null,
  } = params;
  const rawHarness = (doctor?.harness ?? runtime?.harness ?? laneMember?.agent ?? "").trim();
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
  const modelObservedAtMs = readModelReportObservedAtMs(runtime?.modelReport);
  if (modelObservedAtMs !== null && (lastActivityAtMs === null || modelObservedAtMs > lastActivityAtMs)) {
    lastActivityAtMs = modelObservedAtMs;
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
    transport: doctor?.transport ?? runtime?.transport ?? null,
    presence: doctor?.registryPresence ?? runtime?.presence ?? laneMember?.presence,
    runtimeActive:
      typeof runtime?.active === "boolean" ? runtime.active : null,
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
    doctor,
  };
}

/**
 * Session-scoped container wired into `Conversation.tsx` right next to `CompactingStrip`.
 * Queries live `nexus agents doctor` state event-driven on session bind and state transitions
 * (zero periodic polling), falling back cleanly to local evidence for remote/unattached sessions.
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
  const agentId = sessionAuthority?.agentId ?? laneMember?.agentId ?? null;
  const gatewayUrl =
    sessionAuthority?.gatewayUrl ??
    ui.store?.getSnapshot?.().status?.gatewayUrl ??
    null;
  const isLocalSession = Boolean(
    sessionId &&
      !laneMember?.remote &&
      !runtime?.remote &&
      isLoopbackGatewayUrl(gatewayUrl),
  );
  // Agents on this computer read health from the TypeScript `Agent` object and
  // its live events rather than calling `agent.doctor` on every chat open/turn.
  const usesLocalAgentHealth = Boolean(
    isLocalSession &&
      (isBridgeOnlyAuthority(gatewayUrl) ||
        (typeof ui.usesLocalAgentSdk === "function" &&
          ui.usesLocalAgentSdk(gatewayUrl, agentId))),
  );

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [doctorState, setDoctorState] = useState<{
    sessionId: string | null;
    status: "idle" | "loading" | "ready" | "unavailable";
    doctor: AgentDoctorSnapshot | null;
    /** Why a local session has no live doctor entry (shown instead of stale client facts). */
    reason?: string;
  }>({ sessionId: null, status: "idle", doctor: null });
  const requestSeqRef = useRef(0);

  const queueSignature = useMemo(() => {
    if (streamSnapshot.queueCommands.size === 0) return "";
    const parts: string[] = [];
    for (const cmd of streamSnapshot.queueCommands.values()) {
      parts.push(`${cmd.commandId}:${cmd.state}:${cmd.nativeQueued ? 1 : 0}`);
    }
    parts.sort();
    return parts.join("|");
  }, [streamSnapshot.queueCommands]);

  const bumpRefresh = useCallback(() => {
    setNowMs(Date.now());
    setRefreshSeq((n) => n + 1);
  }, []);

  // Event-driven live `agent.doctor` check (ZERO periodic polling): runs on
  // session bind and when pushed runtime, turn, or queue state changes (or
  // after an operator clicks a recovery action). It runs for an inactive
  // (visible but unfocused) pane too: a local band must never fall back to
  // stale client-side silence/queue facts just because its pane lost focus.
  useEffect(() => {
    if (!isLocalSession || !sessionId || usesLocalAgentHealth) {
      setDoctorState({
        sessionId,
        status: "unavailable",
        doctor: null,
        reason: usesLocalAgentHealth ? "agent_object_health" : "not_local",
      });
      return;
    }
    const invoke = ui.ctx?.backend?.invoke;
    const hasBridgeDoctor = typeof ui.readAgentDoctor === "function";
    if (!hasBridgeDoctor && typeof invoke !== "function") {
      setDoctorState({ sessionId, status: "unavailable", doctor: null, reason: "no_backend" });
      return;
    }

    const seq = ++requestSeqRef.current;
    let cancelled = false;
    setDoctorState((prev) =>
      prev.sessionId === sessionId && prev.status === "ready"
        ? prev
        : { sessionId, status: "loading", doctor: null },
    );

    const args: Record<string, unknown> = { sessionId };
    if (agentId) args.agentId = agentId;
    if (gatewayUrl) args.expectedGatewayUrl = gatewayUrl;

    Promise.resolve(
      hasBridgeDoctor
        ? ui.readAgentDoctor({
            sessionId,
            agentId,
            expectedGatewayUrl: gatewayUrl,
          })
        : invoke!<AgentDoctorRpcResponse>("agent_doctor", args, { read: true }),
    )
      .then((res) => {
        if (cancelled || requestSeqRef.current !== seq) return;
        const entry =
          res && res.available === true && res.agent && res.agent.sessionId === sessionId
            ? {
                ...res.agent,
                checkedAtMs: res.checkedAtMs ?? res.agent.checkedAtMs ?? null,
              }
            : null;
        setNowMs(Date.now());
        if (entry) {
          setDoctorState({ sessionId, status: "ready", doctor: entry });
        } else {
          const reason = res?.available !== true
            ? res?.reason?.trim() || "doctor_unavailable"
            : "no_matching_session";
          setDoctorState({ sessionId, status: "unavailable", doctor: null, reason });
        }
      })
      .catch(() => {
        if (cancelled || requestSeqRef.current !== seq) return;
        setDoctorState({ sessionId, status: "unavailable", doctor: null, reason: "doctor_read_failed" });
      });

    return () => {
      cancelled = true;
    };
  }, [
    agentId,
    gatewayUrl,
    isLocalSession,
    laneMember?.presence,
    queueSignature,
    refreshSeq,
    runtime?.active,
    runtime?.incarnationRevision,
    runtime?.presence,
    runtime?.stoppedAt,
    sessionId,
    streamSnapshot.turnActive,
    ui.ctx?.backend,
    usesLocalAgentHealth,
  ]);

  const terminalSnapshot = useSyncExternalStore(
    subscribeAttachedTerminalSnapshots,
    () => readAttachedTerminalScreenSnapshot(sessionId),
    () => readAttachedTerminalScreenSnapshot(sessionId),
  );

  const activeDoctor =
    !usesLocalAgentHealth &&
    doctorState.sessionId === sessionId &&
    doctorState.status === "ready"
      ? doctorState.doctor
      : null;
  const awaitingInitialDoctor =
    isLocalSession &&
    !usesLocalAgentHealth &&
    (doctorState.sessionId !== sessionId || doctorState.status === "loading");

  const evidence = useMemo<WedgeEvidence | null>(() => {
    if (awaitingInitialDoctor) return null;
    return buildSessionWedgeEvidence({
      sessionId,
      laneMember,
      runtime,
      streamSnapshot,
      liveSubagentsCount,
      pendingHitlCount,
      terminalSnapshot,
      nowMs,
      doctor: activeDoctor,
    });
  }, [
    activeDoctor,
    awaitingInitialDoctor,
    laneMember?.agent,
    laneMember?.backgroundTasks,
    laneMember?.presence,
    liveSubagentsCount,
    nowMs,
    pendingHitlCount,
    runtime?.active,
    runtime?.harness,
    runtime?.modelReport,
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

  // Fallback one-shot threshold wake ONLY when live doctor is unavailable (e.g.
  // remote agent) and a busy/pending session hasn't crossed its threshold yet.
  // Never runs a periodic polling interval.
  useEffect(() => {
    if (!active || !sessionId || activeDoctor || awaitingInitialDoctor || !evidence) return;
    const presence = (evidence.presence ?? "").trim().toLowerCase();
    const waits: number[] = [];
    if (presence === "busy" && evidence.lastActivityAtMs !== null) {
      const targetAt = evidence.lastActivityAtMs + DEFAULT_BUSY_SILENCE_THRESHOLD_SECS * 1000;
      const waitMs = targetAt - nowMs;
      if (waitMs > 0) waits.push(waitMs);
    }
    if (evidence.pendingQueueCount > 0 && evidence.oldestPendingQueueAgeSecs !== null) {
      const remainingSecs = DEFAULT_IDLE_PENDING_THRESHOLD_SECS - evidence.oldestPendingQueueAgeSecs;
      if (remainingSecs > 0) waits.push(remainingSecs * 1000);
    }
    if (waits.length === 0) return;
    const delayMs = Math.min(...waits) + 250;
    const timer = window.setTimeout(() => {
      setNowMs(Date.now());
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [active, activeDoctor, awaitingInitialDoctor, evidence, nowMs, sessionId]);

  const doctorUnavailableReason =
    isLocalSession &&
    !usesLocalAgentHealth &&
    doctorState.sessionId === sessionId &&
    doctorState.status === "unavailable"
      ? doctorState.reason ?? "doctor_unavailable"
      : null;

  // Bounded one-shot confirmation check when a headed Claude session reports a
  // potentially transient turn-start discrepancy (e.g. `busy_without_active_turn`
  // or `prompt_not_ready:no_prompt_anchor` right as presence flips `online -> busy`
  // before the native hook flushes). Strictly one re-check per signature (zero polling);
  // holds the false "Wedged" flash until the single confirmation read settles.
  const [confirmedTransientKey, setConfirmedTransientKey] = useState<string | null>(null);
  const claudeTransientDoctorKey = useMemo(() => {
    if (!isLocalSession || !sessionId || !activeDoctor) return null;
    if ((activeDoctor.harness ?? "").trim().toLowerCase() !== "claude") return null;
    const { stalled, livePending } = liveDeliveryState(activeDoctor);
    if (
      activeDoctor.observedPidAlive === false ||
      activeDoctor.inputHealth !== "healthy" ||
      stalled ||
      livePending > 0
    ) {
      return null;
    }
    const ds = activeDoctor.discrepancies ?? [];
    const nonBuild = ds.filter((d) => d !== "mux_host_build_mismatch");
    if (nonBuild.length === 0) return null;
    const allTransient = nonBuild.every(
      (d) =>
        d === "busy_without_active_turn" ||
        d.startsWith("presence_table_mismatch:"),
    );
    if (!allTransient) return null;
    return `${sessionId}:${activeDoctor.registryPresence}:${[...nonBuild].sort().join(",")}`;
  }, [activeDoctor, isLocalSession, sessionId]);

  const awaitingTransientConfirmation = Boolean(
    claudeTransientDoctorKey && confirmedTransientKey !== claudeTransientDoctorKey,
  );

  useEffect(() => {
    if (!claudeTransientDoctorKey) {
      setConfirmedTransientKey(null);
      return;
    }
    if (confirmedTransientKey === claudeTransientDoctorKey) return;
    const key = claudeTransientDoctorKey;
    const timer = window.setTimeout(() => {
      setConfirmedTransientKey(key);
      setNowMs(Date.now());
      setRefreshSeq((n) => n + 1);
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [claudeTransientDoctorKey, confirmedTransientKey]);

  const verdict = useMemo<WedgeCheckVerdict>(() => {
    if (!evidence || awaitingTransientConfirmation) return { kind: "active" };
    if (usesLocalAgentHealth) {
      const presence = (evidence.presence ?? "").trim().toLowerCase();
      if (evidence.runtimeStopped || presence === "offline" || evidence.pendingHitlCount > 0) {
        return { kind: "active" };
      }
      const sdkHealthVerdict = evaluateLocalAgentHealth(evidence, runtime?.health);
      if (sdkHealthVerdict !== null) {
        return sdkHealthVerdict;
      }
      const supervisionState = runtime?.supervisionReport?.state?.trim().toLowerCase() ?? "";
      const supervisionFault =
        supervisionState === "failed" ||
        supervisionState === "error" ||
        supervisionState === "crashed" ||
        supervisionState === "unhealthy" ||
        supervisionState === "wedged" ||
        supervisionState === "stalled";
      if (supervisionFault) {
        const detail =
          runtime?.supervisionReport?.reason?.trim() ||
          runtime?.supervisionReport?.detail?.trim() ||
          `Agent supervision reported ${supervisionState}`;
        const localEval = evaluateHarnessWedgeCheck(evidence);
        return {
          kind: "plain_fact",
          harnessKind: localEval.kind === "active" ? "pi" : localEval.harnessKind,
          elapsedSecs: 0,
          headline: detail,
          facts: runtime?.supervisionReport?.detail?.trim() && runtime.supervisionReport.detail.trim() !== detail
            ? [runtime.supervisionReport.detail.trim()]
            : [],
          actions: [],
        };
      }
      const affirmativeAgentFault =
        presence === "not_responding" ||
        presence === "unresponsive" ||
        presence === "unreachable" ||
        presence === "needs_setup" ||
        evidence.runtimeActive === false ||
        (evidence.terminal.attached && evidence.terminal.exited);
      if (!affirmativeAgentFault) {
        return { kind: "active" };
      }
      return evaluateHarnessWedgeCheck(evidence);
    }
    const local = evaluateHarnessWedgeCheck(evidence);
    // A local session's silence, queue, and heuristic screen-dialog facts are
    // only trusted from the live doctor. Without it, say why instead of
    // reviving stale client-side state (e.g. "No output for 98h · queued 3") or
    // falsely alarming "Wedged" on prose matching a dialog regex.
    if (
      doctorUnavailableReason &&
      (local.kind === "plain_fact" ||
        (local.kind === "confirmed_wedged" &&
          evidence.runtimeActive !== false &&
          !(evidence.terminal.attached && evidence.terminal.exited)))
    ) {
      return {
        kind: "plain_fact",
        harnessKind: local.harnessKind,
        elapsedSecs: 0,
        headline: `Agent health check unavailable (${doctorUnavailableReason.replace(/_/g, " ")})`,
        facts: [],
        actions: [],
      };
    }
    return local;
  }, [
    awaitingTransientConfirmation,
    doctorUnavailableReason,
    evidence,
    runtime?.health,
    runtime?.supervisionReport?.detail,
    runtime?.supervisionReport?.reason,
    runtime?.supervisionReport?.state,
    usesLocalAgentHealth,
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
            bumpRefresh();
          },
          nudge_submit: async () => {
            await sendAttachedTerminalKey(sessionId, "\r");
            bumpRefresh();
          },
        }
      : {}),
    ...(openTerminal ? { open_terminal: openTerminal } : {}),
    ...(sessionAuthority
      ? {
          reconcile_queue: async () => {
            await ui.refreshQueueProjection(target, sessionAuthority);
            bumpRefresh();
          },
          interrupt: async () => {
            const clientMessageId = ui.createSessionMessageId(target);
            await ui.interruptSession(target, clientMessageId, sessionAuthority, {
              clientClickedAtMs: Date.now(),
            });
            bumpRefresh();
          },
        }
      : {}),
    ...(laneMember && typeof ui.runAgentLifecycleAction === "function"
      ? {
          resume: async () => {
            await ui.runAgentLifecycleAction(laneMember, "resume");
            bumpRefresh();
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
