import type { PendingMessage } from "@/ports/chat/ChatPort";
import type { ChatTelemetryAddOnCapability } from "@/ui/workbench/contracts";
import type {
  SessionBriefContext,
  SessionBriefDetailRow,
} from "@/ui/features/sessionBrief/contract";
import type { SessionBriefTelemetry } from "@/ui/features/sessionBrief/telemetryContract";
import { harnessKind, isLivePresence, type NexusMember, type NexusRuntime } from "./model";
import { NO_COMPACTION_SIGNAL_HARNESSES } from "./harnesses";
import { parseRuntimeModelReport, type ModelEvidence, type RuntimeModelReport } from "./runtimeTelemetry";
import type { RuntimeSnapshotState } from "./runtimeSnapshotState";
import type { SessionModelSnapshot } from "./sessionModelState";
import {
  countWaitingMessagesDuringCompaction,
  type NexusSessionStreamState,
} from "./sessionStreamStore";
import type { LaneHookRequest } from "./hookRequests";
import {
  buildComposerTelemetry,
  buildTelemetrySummary,
  telemetryTimestamp,
  type TelemetryFreshness,
} from "./telemetryBrief";

export const EFFORT_LABELS: Readonly<Record<string, string>> = {
  default: "Default",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};

export function formatEffortLabel(id: string): string {
  return EFFORT_LABELS[id] ?? (id ? id[0]!.toUpperCase() + id.slice(1) : id);
}

export { NO_COMPACTION_SIGNAL_HARNESSES };

export const MODEL_REPORT_SLOTS = [
  ["responseReported", "response"],
  ["turnSelected", "turn selection"],
  ["configured", "configured"],
] as const satisfies readonly [
  keyof Pick<RuntimeModelReport, "responseReported" | "turnSelected" | "configured">,
  string,
][];

export function selectObservedModelSlot(
  report: RuntimeModelReport,
): { modelId: string; sourceLabel: string; providerId?: string } | null {
  for (const [slotKey, sourceLabel] of MODEL_REPORT_SLOTS) {
    const slot: ModelEvidence = report[slotKey];
    if (slot.status === "observed") {
      return {
        modelId: slot.observation.modelId,
        sourceLabel,
        providerId: slot.observation.providerId,
      };
    }
  }
  return null;
}

export interface BriefModelFact {
  displayModel: string | null;
  modelId: string | null;
  modelLabel: string | null;
  sourceLabel: string | null;
  effortLabel: string | null;
  pendingSwitch: string | null;
  historical: boolean;
}

const EMPTY_MODEL_FACT: BriefModelFact = {
  displayModel: null,
  modelId: null,
  modelLabel: null,
  sourceLabel: null,
  effortLabel: null,
  pendingSwitch: null,
  historical: false,
};

function runtimeMatchesIdentity(member: NexusMember, runtime: NexusRuntime): boolean {
  if (runtime.agentId && member.agentId && runtime.agentId !== member.agentId) return false;
  if (runtime.runtimeId && member.sessionId && runtime.runtimeId !== member.sessionId) return false;
  return true;
}

function runtimeExactIdsMatch(member: NexusMember, runtime: NexusRuntime): boolean {
  return Boolean(
    member.agentId &&
      member.sessionId &&
      runtime.agentId === member.agentId &&
      runtime.runtimeId === member.sessionId,
  );
}

type BriefRuntime = NexusRuntime & { stoppedAt?: number | null };

function isRuntimeStopped(runtime: BriefRuntime): boolean {
  return (
    runtime.active === false ||
    runtime.stoppedAt != null ||
    (runtime.presence != null && !isLivePresence(runtime.presence))
  );
}

export function resolveBriefModelFact({
  member,
  runtime,
  runtimePhase,
  runtimeInvalid = false,
  modelSnapshot,
  connected = true,
}: {
  member: NexusMember | null;
  runtime?: BriefRuntime | null;
  runtimePhase?: RuntimeSnapshotState["phase"];
  runtimeInvalid?: boolean;
  modelSnapshot?: SessionModelSnapshot | null;
  connected?: boolean;
}): BriefModelFact {
  if (
    !connected ||
    !member ||
    runtimeInvalid ||
    !isLivePresence(member.presence) ||
    runtimePhase === "disconnected" ||
    runtimePhase === "unavailable" ||
    runtimePhase === "awaitingSnapshot"
  ) {
    return EMPTY_MODEL_FACT;
  }
  if (runtimePhase === "ready" && !runtime) {
    return EMPTY_MODEL_FACT;
  }
  if (runtime && (!runtimeMatchesIdentity(member, runtime) || isRuntimeStopped(runtime))) {
    return EMPTY_MODEL_FACT;
  }

  const catalog = modelSnapshot?.acpCatalog ?? null;
  const catalogCurrent = Boolean(
    catalog &&
      (runtime?.runtimeId ? catalog.runtimeId === runtime.runtimeId : isLivePresence(member.presence)),
  );
  const currentCatalog = catalogCurrent ? catalog : null;

  let modelId: string | null = null;
  let sourceLabel: string | null = null;
  let historical = false;
  let reportInvalid = false;

  if (runtime?.modelReport != null) {
    if (!runtimeExactIdsMatch(member, runtime)) {
      return EMPTY_MODEL_FACT;
    }
    try {
      const report = parseRuntimeModelReport(runtime.modelReport);
      const observed = selectObservedModelSlot(report);
      if (observed) {
        modelId = observed.modelId;
        sourceLabel = observed.sourceLabel;
        historical = !report.observerActive;
      }
    } catch {
      reportInvalid = true;
    }
  }

  if (reportInvalid) {
    return EMPTY_MODEL_FACT;
  }

  if (!modelId && currentCatalog?.reported) {
    modelId = currentCatalog.reported.modelId;
    sourceLabel =
      currentCatalog.reported.kind === "responseReported" ? "response" : "configured";
  }

  if (!modelId && currentCatalog?.current) {
    modelId = currentCatalog.current.id;
    sourceLabel = "configured";
  }

  if (!modelId && runtime?.modelReport == null && typeof runtime?.model === "string" && runtime.model) {
    modelId = runtime.model;
  }

  const modelLabel = modelId
    ? (currentCatalog?.displayModels.find((entry) => entry.id === modelId)?.label ?? modelId)
    : null;

  let effortLabel: string | null = null;
  if (modelId && currentCatalog) {
    const matchesConfigured =
      currentCatalog.current?.id === modelId &&
      Boolean(currentCatalog.reported || runtime?.runtimeId === currentCatalog.runtimeId);
    if (matchesConfigured && currentCatalog.effort) {
      effortLabel = currentCatalog.effort.label;
    } else if (currentCatalog.reported?.modelId === modelId && currentCatalog.reported.effort) {
      effortLabel = formatEffortLabel(currentCatalog.reported.effort);
    }
  }

  let pendingSwitch: string | null = null;
  const nativeSwitch = modelSnapshot?.nativeSwitch;
  if (
    currentCatalog &&
    nativeSwitch &&
    (!runtime?.runtimeId || nativeSwitch.runtimeId === runtime.runtimeId)
  ) {
    const targetLabel =
      currentCatalog.displayModels.find((entry) => entry.id === nativeSwitch.modelId)?.label ??
      nativeSwitch.modelId;
    if (nativeSwitch.status === "sending" || nativeSwitch.status === "pending") {
      pendingSwitch = nativeSwitch.wait === "waiting_for_turn" ? "Switches after this turn"
        : nativeSwitch.wait === "waiting_for_composer" ? "Waiting for terminal"
        : nativeSwitch.wait === "waiting_for_native_proof" ? "Waiting for agent status"
        : `Switching to ${targetLabel}…`;
    } else if (nativeSwitch.status === "unknown") {
      pendingSwitch = "Model change unconfirmed";
    } else if (nativeSwitch.status === "rejected") {
      pendingSwitch = `Switch rejected: ${targetLabel}`;
    } else if (nativeSwitch.status === "not-sent") {
      pendingSwitch = "Model change not sent";
    }
  } else if (modelSnapshot?.desired && isLivePresence(member.presence)) {
    const desired = modelSnapshot.desired;
    const julyCatalog = modelSnapshot.catalog;
    const matchesRuntime =
      !julyCatalog || !runtime?.runtimeId || julyCatalog.runtimeId === runtime.runtimeId;
    if (matchesRuntime) {
      const desiredLabel =
        julyCatalog && desired.catalogRevision === julyCatalog.catalogRevision
          ? (julyCatalog.models?.find((entry) => entry.id === desired.modelId)?.displayName ??
            desired.modelId)
          : desired.modelId;
      pendingSwitch = `Next turn: ${desiredLabel}`;
    }
  }

  const displayModel = modelLabel
    ? [modelLabel, sourceLabel, effortLabel, historical ? "historical" : null]
        .filter(Boolean)
        .join(" · ")
    : null;

  return {
    displayModel,
    modelId,
    modelLabel,
    sourceLabel,
    effortLabel,
    pendingSwitch,
    historical,
  };
}

export type BriefContextFact = Pick<
  Extract<SessionBriefContext, { kind?: "tokens" }>,
  "used" | "max" | "remainingPercent" | "provenance"
>;

export function resolveBriefContextFact({
  member,
  runtime,
  runtimePhase,
  runtimeInvalid = false,
  connected = true,
}: {
  member: NexusMember | null;
  runtime?: BriefRuntime | null;
  runtimePhase?: RuntimeSnapshotState["phase"];
  runtimeInvalid?: boolean;
  connected?: boolean;
}): BriefContextFact {
  if (
    !connected ||
    !member ||
    !runtime ||
    runtimeInvalid ||
    (runtimePhase !== undefined && runtimePhase !== "ready") ||
    !isLivePresence(member.presence) ||
    !runtimeExactIdsMatch(member, runtime) ||
    isRuntimeStopped(runtime) ||
    runtime.modelReport == null
  ) {
    return {};
  }
  try {
    const report = parseRuntimeModelReport(runtime.modelReport);
    if (!report.observerActive) return {};
    const slot = report.telemetry?.context;
    if (!slot || slot.status !== "observed") return {};
    const observation = slot.observation;
    const remaining = observation.remainingPercent;
    const usedPct = observation.usedPercent;
    const remainingPercent =
      remaining?.value ??
      (usedPct && usedPct.value <= 100 ? 100 - usedPct.value : undefined);
    const primaryMetric =
      remaining ??
      usedPct ??
      observation.remainingTokens ??
      observation.usedTokens ??
      observation.effectiveCapacityTokens;
    const provenance =
      !remaining && usedPct && primaryMetric?.provenance === "native"
        ? "derived"
        : primaryMetric?.provenance;
    return {
      ...(observation.usedTokens !== undefined ? { used: observation.usedTokens.value } : {}),
      ...(observation.effectiveCapacityTokens !== undefined
        ? { max: observation.effectiveCapacityTokens.value }
        : {}),
      ...(remainingPercent !== undefined ? { remainingPercent } : {}),
      ...(provenance ? { provenance } : {}),
    };
  } catch {
    return {};
  }
}

export function resolveBriefTelemetry({
  member,
  runtime,
  runtimePhase,
  runtimeInvalid = false,
  connected = true,
}: {
  member: NexusMember | null;
  runtime?: BriefRuntime | null;
  runtimePhase?: RuntimeSnapshotState["phase"];
  runtimeInvalid?: boolean;
  connected?: boolean;
}): {
  briefTelemetry: SessionBriefTelemetry | undefined;
  composerTelemetry: ChatTelemetryAddOnCapability;
} {
  const live = isLivePresence(member?.presence ?? "offline");
  let briefTelemetry: SessionBriefTelemetry | undefined;
  let parsedReport: RuntimeModelReport | null = null;
  let parseFailed = false;

  if (runtime?.modelReport != null && member && runtimeExactIdsMatch(member, runtime)) {
    try {
      parsedReport = parseRuntimeModelReport(runtime.modelReport);
      const freshness: TelemetryFreshness = !connected
        ? "disconnected"
        : runtimeInvalid || runtimePhase === "unavailable"
          ? "unavailable"
          : runtimePhase && runtimePhase !== "ready"
            ? runtimePhase
            : !live ||
                isRuntimeStopped(runtime) ||
                !isLivePresence(runtime.presence) ||
                !parsedReport.observerActive
              ? "stale"
              : runtimePhase === "ready"
                ? "connected"
                : "snapshot";
      briefTelemetry = buildTelemetrySummary(parsedReport.telemetry, freshness);
    } catch {
      parseFailed = true;
      briefTelemetry = {
        rows: buildTelemetrySummary(undefined).rows.map((row) => ({ ...row, status: "invalid" })),
      };
    }
  }

  if (!briefTelemetry && runtimePhase) {
    const fallbackFreshness: TelemetryFreshness = !connected
      ? "disconnected"
      : runtimeInvalid || runtimePhase === "unavailable"
        ? "unavailable"
        : runtimePhase === "ready"
          ? runtime && (!live || isRuntimeStopped(runtime) || !isLivePresence(runtime.presence))
            ? "stale"
            : "connected"
          : runtimePhase;
    briefTelemetry = buildTelemetrySummary(undefined, fallbackFreshness);
  }

  // Align composer telemetry snapshot shape with exact runtime evidence so both
  // surfaces share the exact same availability & value projection.
  const matchedRuntime: RuntimeSnapshotState["runtime"] =
    runtime && member && runtimeExactIdsMatch(member, runtime)
      ? {
          runtimeId: runtime.runtimeId!,
          agentId: runtime.agentId!,
          harness: runtime.harness,
          presence: runtime.presence === "busy" ? "busy" : isLivePresence(runtime.presence) ? "online" : "offline",
          active: runtime.active ?? isLivePresence(runtime.presence),
          startedAt: runtime.startedAt ?? 0,
          ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
          ...(runtime.transport ? { transport: runtime.transport } : {}),
          ...(runtime.stoppedAt != null ? { stoppedAt: runtime.stoppedAt } : {}),
          ...(runtime.lastHeartbeat != null ? { lastHeartbeat: runtime.lastHeartbeat } : {}),
          ...(!parseFailed && parsedReport ? { modelReport: parsedReport } : {}),
        }
      : undefined;

  const syntheticPhase = runtimePhase ?? (matchedRuntime ? "ready" : undefined);
  const syntheticSnapshot: RuntimeSnapshotState | undefined = syntheticPhase
    ? {
        phase: syntheticPhase,
        generation: 1,
        sequence: 1,
        subscriptionId: "brief",
        runtime: matchedRuntime,
        report: {
          generation: 1,
          revision: parsedReport?.reportRevision ?? 0,
          phase: runtimePhase === "disconnected" || runtimePhase === "awaitingSnapshot" ? runtimePhase : "ready",
          invalid: runtimeInvalid || parseFailed,
          binding: {
            gatewayUrl: "",
            agentId: member?.agentId ?? "",
            runtimeId: member?.sessionId ?? "",
          },
          report: parseFailed ? undefined : (parsedReport ?? undefined),
        },
        closed: false,
      }
    : undefined;

  const composerTelemetry = buildComposerTelemetry(
    syntheticSnapshot,
    Boolean(connected),
  );

  return { briefTelemetry, composerTelemetry };
}

export function countPendingHookRequests(rows: readonly LaneHookRequest[]): number {
  let count = 0;
  for (const request of rows) {
    if (
      request.state === "pending" &&
      (request.method === "session/request_permission" ||
        (request.method === "elicitation/create" && request.mode === "form"))
    ) {
      count += 1;
    }
  }
  return count;
}

const BRIEF_FRESHNESS_LABELS: Record<TelemetryFreshness, string> = {
  connected: "Live",
  snapshot: "Snapshot",
  stale: "Stale",
  disconnected: "Disconnected",
  unavailable: "Unavailable",
  awaitingSnapshot: "Awaiting snapshot",
};

function formatUsageLimitSummary(usage: ChatTelemetryAddOnCapability["usage"]): string {
  if (usage.state !== "Live") return usage.state;
  if (usage.windows.length === 0) return "No usage limits reported";
  return usage.windows
    .map(
      (window) =>
        `${window.label}: ${
          window.summary ??
          (window.remainingPercent !== undefined
            ? `${window.remainingPercent}% remaining`
            : `${window.usedPercent}% used`)
        }`,
    )
    .join(" · ");
}

function formatTelemetryUsageRow(
  row: SessionBriefTelemetry["rows"][number] | undefined,
  fallbackState: string,
): string {
  if (!row) return "Not reported";
  if (row.status === "invalid") return "Invalid report";
  if (row.capability === "unsupported") return "Not supported";
  if (row.status === "observed") {
    const label = BRIEF_FRESHNESS_LABELS[row.freshness];
    return row.summary ? `${row.summary} · ${label}` : label;
  }
  return fallbackState;
}

export interface BriefLiveFacts {
  model: BriefModelFact;
  context: BriefContextFact;
  telemetry: SessionBriefTelemetry | undefined;
  composerTelemetry: ChatTelemetryAddOnCapability;
  liveAvailable: boolean;
  compactionActive: boolean;
  compactionLabel: string | null;
  waitingMessagesCount: number;
  queueCount: number;
  queueAvailable: boolean;
  queueLabel: string | null;
  waitingRequestsCount: number;
  waitingRequestsLabel: string | null;
  turnActive: boolean;
  liveActivity: string | null;
  liveTag: string;
  liveStatusRows: readonly SessionBriefDetailRow[];
}

export function resolveBriefLiveFacts({
  member,
  runtime,
  runtimePhase,
  runtimeInvalid = false,
  connected = true,
  liveSource = true,
  modelSnapshot,
  streamSnapshot,
  queueMessages = [],
  isQueueCommandDismissed,
  hookRequests = [],
}: {
  member: NexusMember | null;
  runtime?: BriefRuntime | null;
  runtimePhase?: RuntimeSnapshotState["phase"];
  runtimeInvalid?: boolean;
  connected?: boolean;
  liveSource?: boolean;
  modelSnapshot?: SessionModelSnapshot | null;
  streamSnapshot?: NexusSessionStreamState | null;
  queueMessages?: readonly PendingMessage[];
  isQueueCommandDismissed?: (commandId: string) => boolean;
  hookRequests?: readonly LaneHookRequest[];
}): BriefLiveFacts {
  const effectiveConnected = Boolean(connected) && liveSource;
  const model = resolveBriefModelFact({
    member,
    runtime,
    runtimePhase,
    runtimeInvalid,
    modelSnapshot,
    connected: effectiveConnected,
  });
  const context = resolveBriefContextFact({
    member,
    runtime,
    runtimePhase,
    runtimeInvalid,
    connected: effectiveConnected,
  });
  const { briefTelemetry, composerTelemetry } = resolveBriefTelemetry({
    member,
    runtime,
    runtimePhase,
    runtimeInvalid,
    connected: effectiveConnected,
  });

  const memberLive = Boolean(member && isLivePresence(member.presence));
  const runtimeStoppedOrMismatched = Boolean(
    member && runtime && (!runtimeMatchesIdentity(member, runtime) || isRuntimeStopped(runtime)),
  );
  const runtimePhaseVetoed =
    (runtimePhase !== undefined && runtimePhase !== "ready") ||
    (runtimePhase === "ready" && !runtime);
  // Single authoritative current-evidence gate for ALL live activity, queue,
  // request, compaction, and turn fields. Positive stopped/absent/awaiting/
  // offline evidence vetoes cached stream/queue/request state while preserving
  // legitimate legacy fallback (runtimePhase === undefined && runtime == null).
  const laneLive =
    effectiveConnected &&
    !runtimeInvalid &&
    memberLive &&
    !runtimePhaseVetoed &&
    !runtimeStoppedOrMismatched;
  const liveAvailable = laneLive;

  const activeCompaction = laneLive ? (streamSnapshot?.compaction.active ?? null) : null;
  const compactionActive = activeCompaction !== null;
  const waitingMessagesCount =
    laneLive && streamSnapshot && compactionActive
      ? countWaitingMessagesDuringCompaction(streamSnapshot, isQueueCommandDismissed)
      : 0;

  const exactRuntime =
    runtime && member && runtimeExactIdsMatch(member, runtime) ? runtime : null;
  const harness = harnessKind(exactRuntime?.harness ?? member?.agent);
  const noCompactionSignal = laneLive && NO_COMPACTION_SIGNAL_HARNESSES.has(harness);

  const compactionLabel = compactionActive
    ? activeCompaction.trigger
      ? `Compacting context · ${activeCompaction.trigger}`
      : "Compacting context"
    : noCompactionSignal
      ? "Not reported by harness"
      : null;

  const queueAvailable = laneLive ? (streamSnapshot?.queueAuthority?.available ?? true) : false;
  const queueCount = laneLive ? queueMessages.length : 0;
  let queueLabel: string | null = null;
  if (laneLive) {
    if (!queueAvailable) {
      queueLabel = "Queue state unavailable";
    } else if (compactionActive && waitingMessagesCount > 0) {
      queueLabel =
        queueCount > waitingMessagesCount
          ? `${queueCount} queued · ${waitingMessagesCount} held`
          : `${waitingMessagesCount} held`;
    } else if (queueCount > 0) {
      queueLabel = `${queueCount} queued`;
    }
  }

  const waitingRequestsCount = laneLive ? countPendingHookRequests(hookRequests) : 0;
  const waitingRequestsLabel =
    waitingRequestsCount > 0
      ? waitingRequestsCount === 1
        ? "1 pending request"
        : `${waitingRequestsCount} pending requests`
      : null;

  const turnActive = laneLive ? Boolean(streamSnapshot?.turnActive) : false;

  let liveActivity: string | null = null;
  if (laneLive && memberLive) {
    if (compactionActive) {
      const base = activeCompaction.trigger
        ? `Compacting context · ${activeCompaction.trigger}`
        : "Compacting context";
      liveActivity =
        waitingMessagesCount > 0
          ? `${base} · ${waitingMessagesCount} ${
              waitingMessagesCount === 1 ? "message" : "messages"
            } waiting`
          : base;
    } else if (waitingRequestsCount > 0) {
      liveActivity =
        waitingRequestsCount === 1
          ? "1 request waiting on you"
          : `${waitingRequestsCount} requests waiting on you`;
    } else if (member?.currentWork) {
      liveActivity = member.currentWork;
    } else if (turnActive) {
      liveActivity = "working";
    }
  }

  const liveStatusRows: SessionBriefDetailRow[] = [
    { label: "Model", value: model.displayModel ?? "not reported", mono: true },
    ...(model.effortLabel ? [{ label: "Reasoning effort", value: model.effortLabel }] : []),
    ...(model.pendingSwitch ? [{ label: "Model switch", value: model.pendingSwitch }] : []),
    ...(queueLabel ? [{ label: "Queue", value: queueLabel }] : []),
    ...(waitingRequestsLabel ? [{ label: "Waiting on you", value: waitingRequestsLabel }] : []),
    ...(compactionLabel ? [{ label: "Compaction", value: compactionLabel }] : []),
    {
      label: "Context",
      value: composerTelemetry.context.summary
        ? `${composerTelemetry.context.summary} · ${composerTelemetry.context.state}`
        : composerTelemetry.context.state,
    },
    {
      label: "Account allowance",
      value: formatUsageLimitSummary(composerTelemetry.usage),
    },
    {
      label: "Usage",
      value: formatTelemetryUsageRow(
        briefTelemetry?.rows.find((row) => row.id === "usage"),
        composerTelemetry.context.state,
      ),
    },
  ];

  const liveTag = !effectiveConnected
    ? "disconnected"
    : runtimePhase === "awaitingSnapshot"
      ? "awaiting snapshot"
      : runtimePhase === "unavailable" || runtimeInvalid
        ? "unavailable"
        : runtimePhase === "ready" && !runtime
          ? "runtime absent"
          : runtimeStoppedOrMismatched || !memberLive
            ? "stale"
            : compactionActive
                ? "compacting"
                : waitingRequestsCount > 0
                  ? "waiting"
                  : turnActive
                    ? "working"
                    : composerTelemetry.context.state.toLowerCase();

  return {
    model,
    context,
    telemetry: briefTelemetry,
    composerTelemetry,
    liveAvailable,
    compactionActive,
    compactionLabel,
    waitingMessagesCount,
    queueCount,
    queueAvailable,
    queueLabel,
    waitingRequestsCount,
    waitingRequestsLabel,
    turnActive,
    liveActivity,
    liveTag,
    liveStatusRows,
  };
}

export { telemetryTimestamp };
