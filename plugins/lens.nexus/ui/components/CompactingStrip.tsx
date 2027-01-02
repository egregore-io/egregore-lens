import { useEffect, useState } from "react";
import { Check, Mail } from "lucide-react";
import {
  isLivePresence,
  isLocalityCompatibleRuntime,
  type NexusMember,
  type NexusRuntime,
} from "../model";
import type { RuntimeSnapshotState } from "../runtimeSnapshotState";
import type {
  NexusCompactionEpisode,
  NexusLaneCompactionState,
} from "../sessionStreamStore";

export function CompactElapsed({ since }: { since?: number | null }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!since || since <= 0) return;
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [since]);
  return !since || since <= 0 ? "Compacting" : `Compacting, ${Math.max(0, Math.floor((now - since) / 1000))} s`;
}

const CONFIRM_HOLD_MS = 1800;
const COLLAPSE_DURATION_MS = 800;

/** Fail-closed veto for projecting cached live compaction when current runtime/source evidence contradicts it. */
export function isRuntimeCompactionLive(options: {
  gatewayOffline?: boolean;
  connected?: boolean;
  memberPresence?: string | null;
  runtime?:
    | (Pick<NexusRuntime, "active" | "presence"> & {
        stoppedAt?: number | null;
      })
    | null;
  runtimePhase?: RuntimeSnapshotState["phase"];
  /** Monotonic invalidation epoch from `RuntimeSnapshotState.compactionInvalidatedEpoch`. */
  runtimeInvalidatedEpoch?: number;
  /** Active cached episode being checked; episodes started at or before `runtimeInvalidatedEpoch` stay vetoed after recovery. */
  activeEpisode?: Pick<NexusCompactionEpisode, "startedEpoch"> | null;
}): boolean {
  if (options.gatewayOffline === true || options.connected === false) {
    return false;
  }
  if (
    options.memberPresence !== undefined &&
    !isLivePresence(options.memberPresence)
  ) {
    return false;
  }
  if (options.runtimePhase !== undefined) {
    if (options.runtimePhase !== "ready") {
      return false;
    }
    if (!options.runtime) {
      return false;
    }
  }
  if (options.runtime) {
    if (
      options.runtime.active === false ||
      options.runtime.stoppedAt != null ||
      !isLivePresence(options.runtime.presence)
    ) {
      return false;
    }
  }
  if (
    options.runtimeInvalidatedEpoch &&
    options.runtimeInvalidatedEpoch > 0 &&
    options.activeEpisode &&
    (options.activeEpisode.startedEpoch ?? 0) <= options.runtimeInvalidatedEpoch
  ) {
    return false;
  }
  return true;
}

/** Resolve the exact runtime row for a member by strict `(agentId, runtimeId, locality)` authority. */
export function findExactRuntimeForMember(
  runtimes: readonly NexusRuntime[] | null | undefined,
  member: Pick<NexusMember, "agentId" | "sessionId" | "name" | "remote" | "node"> | null | undefined,
): NexusRuntime | null {
  if (!runtimes?.length || !member) return null;
  const scopedRuntimes = runtimes.filter((row) => isLocalityCompatibleRuntime(member, row));
  if (scopedRuntimes.length === 0) return null;
  if (member.agentId && member.sessionId) {
    return (
      scopedRuntimes.find(
        (row) =>
          row.agentId === member.agentId &&
          row.runtimeId === member.sessionId,
      ) ?? null
    );
  }
  return (
    scopedRuntimes.find(
      (row) => !row.agentId && !row.runtimeId && row.name === member.name,
    ) ?? null
  );
}

/** Fallback first-seen clock for completion episodes without an explicit store observedAtMs. */
const fallbackObservedAt = new WeakMap<NexusCompactionEpisode, number>();

export function waitingMessagesTooltip(count: number): string {
  return `${count} ${count === 1 ? "message" : "messages"} waiting · sent when compaction ends`;
}

export function compactingTooltip(trigger?: "auto" | "manual" | null): string {
  return trigger ? `Compacting context · ${trigger}` : "Compacting context";
}

function formatCompactTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m >= 10 ? Math.round(m) : Number(m.toFixed(1))}M`;
  }
  if (tokens >= 10_000) return `${Math.round(tokens / 1_000)}k`;
  if (tokens >= 1_000) return `${Number((tokens / 1_000).toFixed(1))}k`;
  return String(tokens);
}

/** Formats observed before/after context token counts for a completed compaction, or null. */
export function formatCompactionTokenDelta(
  preTokens?: number | null,
  postTokens?: number | null,
): string | null {
  const pre = typeof preTokens === "number" && Number.isFinite(preTokens) && preTokens >= 0 ? Math.trunc(preTokens) : null;
  const post = typeof postTokens === "number" && Number.isFinite(postTokens) && postTokens >= 0 ? Math.trunc(postTokens) : null;
  if (pre !== null && post !== null) {
    return `${formatCompactTokenCount(pre)} → ${formatCompactTokenCount(post)}`;
  }
  if (post !== null) return `→ ${formatCompactTokenCount(post)}`;
  return null;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function resolveObservedAtMs(episode: NexusCompactionEpisode): number {
  if (
    typeof episode.observedAtMs === "number" &&
    Number.isFinite(episode.observedAtMs)
  ) {
    return episode.observedAtMs;
  }
  const existing = fallbackObservedAt.get(episode);
  if (existing !== undefined) return existing;
  const now = Date.now();
  fallbackObservedAt.set(episode, now);
  return now;
}

function phaseForRemaining(
  episode: NexusCompactionEpisode | null,
  reduced: boolean,
): { phase: "idle" | "shown" | "out" | "gone"; remainingHoldMs: number; remainingCollapseMs: number } {
  if (!episode) {
    return { phase: "idle", remainingHoldMs: 0, remainingCollapseMs: 0 };
  }
  const observedAt = resolveObservedAtMs(episode);
  const elapsed = Math.max(0, Date.now() - observedAt);
  const totalWindow = reduced
    ? CONFIRM_HOLD_MS
    : CONFIRM_HOLD_MS + COLLAPSE_DURATION_MS;
  if (elapsed >= totalWindow) {
    return { phase: "gone", remainingHoldMs: 0, remainingCollapseMs: 0 };
  }
  if (elapsed >= CONFIRM_HOLD_MS) {
    return {
      phase: "out",
      remainingHoldMs: 0,
      remainingCollapseMs: totalWindow - elapsed,
    };
  }
  return {
    phase: "shown",
    remainingHoldMs: CONFIRM_HOLD_MS - elapsed,
    remainingCollapseMs: reduced ? 0 : COLLAPSE_DURATION_MS,
  };
}

export function CompactingStrip({
  compaction,
  waitingCount,
}: {
  compaction: NexusLaneCompactionState;
  waitingCount: number;
}) {
  const { active, lastCompleted } = compaction;
  const reduced = prefersReducedMotion();
  const initialWindow = active
    ? { phase: "idle" as const, remainingHoldMs: 0, remainingCollapseMs: 0 }
    : phaseForRemaining(lastCompleted, reduced);
  const [confirmPhase, setConfirmPhase] = useState<"idle" | "shown" | "out" | "gone">(
    () => initialWindow.phase,
  );

  useEffect(() => {
    if (active || !lastCompleted) {
      // Fail-closed clear: unmount quietly, never show "Context compacted".
      setConfirmPhase("idle");
      return;
    }
    const reducedNow = prefersReducedMotion();
    const { phase, remainingHoldMs, remainingCollapseMs } = phaseForRemaining(
      lastCompleted,
      reducedNow,
    );
    setConfirmPhase(phase);
    if (phase === "gone" || phase === "idle") {
      return;
    }
    let collapseTimer: number | null = null;
    if (phase === "out") {
      collapseTimer = window.setTimeout(() => {
        setConfirmPhase("gone");
      }, remainingCollapseMs);
      return () => {
        if (collapseTimer !== null) window.clearTimeout(collapseTimer);
      };
    }
    const holdTimer = window.setTimeout(() => {
      if (reducedNow || remainingCollapseMs <= 0) {
        setConfirmPhase("gone");
        return;
      }
      setConfirmPhase("out");
      collapseTimer = window.setTimeout(() => {
        setConfirmPhase("gone");
      }, remainingCollapseMs);
    }, remainingHoldMs);

    return () => {
      window.clearTimeout(holdTimer);
      if (collapseTimer !== null) window.clearTimeout(collapseTimer);
    };
  }, [active, lastCompleted]);

  if (active) {
    return (
      <div
        className="nx-compact-strip"
        data-testid="nexus-compacting-strip"
        data-state="active"
        role="status"
        aria-live="polite"
        title={compactingTooltip(active.trigger)}
      >
        <span className="nx-compact-spin" aria-hidden="true" />
        <span className="nx-compact-strip-label">Compacting context</span>
        {active.trigger ? (
          <span className="nx-compact-strip-trigger">{active.trigger}</span>
        ) : null}
        <span className="nx-compact-strip-spacer" />
        {waitingCount > 0 ? (
          <span
            className="nx-compact-wait"
            data-testid="nexus-compacting-waiting"
            title={waitingMessagesTooltip(waitingCount)}
          >
            <Mail className="nx-compact-wait-icon" aria-hidden="true" />
            <span>{waitingCount}</span>
          </span>
        ) : null}
      </div>
    );
  }

  // Synchronously suppress expired completions on first render (zero flash on remount).
  const livePhase =
    initialWindow.phase === "gone" ? "gone" : confirmPhase;
  if (lastCompleted && (livePhase === "shown" || livePhase === "out")) {
    const sizeDelta = formatCompactionTokenDelta(lastCompleted.preTokens, lastCompleted.postTokens);
    return (
      <div
        className={
          livePhase === "out"
            ? "nx-compact-strip nx-compact-strip-out"
            : "nx-compact-strip"
        }
        data-testid="nexus-compacting-strip"
        data-state="done"
        data-phase={livePhase}
        role="status"
        aria-live="polite"
      >
        <Check className="nx-compact-strip-icon" aria-hidden="true" />
        <span className="nx-compact-strip-label">Context compacted</span>
        {sizeDelta ? (
          <span className="nx-compact-strip-trigger" data-testid="nexus-compacting-size-delta">
            {sizeDelta}
          </span>
        ) : null}
      </div>
    );
  }

  return null;
}
