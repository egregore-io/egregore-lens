import { useEffect, useRef, useState } from "react";
import { Check, Mail } from "lucide-react";
import type { NexusLaneCompactionState } from "../sessionStreamStore";

const CONFIRM_HOLD_MS = 1800;
const COLLAPSE_DURATION_MS = 800;

export function waitingMessagesTooltip(count: number): string {
  return `${count} ${count === 1 ? "message" : "messages"} waiting · sent when compaction ends`;
}

export function compactingTooltip(trigger?: "auto" | "manual" | null): string {
  return trigger ? `Compacting context · ${trigger}` : "Compacting context";
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function CompactingStrip({
  compaction,
  waitingCount,
}: {
  compaction: NexusLaneCompactionState;
  waitingCount: number;
}) {
  const { active, lastCompleted } = compaction;
  const completedKey = lastCompleted
    ? `${lastCompleted.operationId}:${lastCompleted.endedAt ?? ""}`
    : null;
  const [confirmPhase, setConfirmPhase] = useState<"idle" | "shown" | "out" | "gone">("idle");
  const dismissedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (active) {
      setConfirmPhase("idle");
      return;
    }
    if (!completedKey) {
      // Fail-closed clear: unmount quietly, never show "Context compacted".
      setConfirmPhase("idle");
      return;
    }
    if (dismissedKeyRef.current === completedKey) {
      setConfirmPhase("gone");
      return;
    }
    setConfirmPhase("shown");
    const reduced = prefersReducedMotion();
    let collapseTimer: number | null = null;
    const holdTimer = window.setTimeout(() => {
      if (reduced) {
        dismissedKeyRef.current = completedKey;
        setConfirmPhase("gone");
        return;
      }
      setConfirmPhase("out");
      collapseTimer = window.setTimeout(() => {
        dismissedKeyRef.current = completedKey;
        setConfirmPhase("gone");
      }, COLLAPSE_DURATION_MS);
    }, CONFIRM_HOLD_MS);

    return () => {
      window.clearTimeout(holdTimer);
      if (collapseTimer !== null) window.clearTimeout(collapseTimer);
    };
  }, [active, completedKey]);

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

  if (lastCompleted && (confirmPhase === "shown" || confirmPhase === "out")) {
    return (
      <div
        className={
          confirmPhase === "out"
            ? "nx-compact-strip nx-compact-strip-out"
            : "nx-compact-strip"
        }
        data-testid="nexus-compacting-strip"
        data-state="done"
        data-phase={confirmPhase}
        role="status"
        aria-live="polite"
      >
        <Check className="nx-compact-strip-icon" aria-hidden="true" />
        <span className="nx-compact-strip-label">Context compacted</span>
      </div>
    );
  }

  return null;
}
