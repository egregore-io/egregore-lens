/**
 * Per-harness wedge checks in the Lens Nexus plugin (NOT Nexus core).
 *
 * Architecture:
 * - Shared `BaseHarnessWedgeChecker` implements the strict evidence-only 3-state
 *   verdict (`active` | `plain_fact` | `confirmed_wedged`) so silence alone NEVER
 *   diagnoses an agent as wedged.
 * - Each harness/mode provides only its own fault-evidence inspection and tailored
 *   recovery actions: headed `agy`, headed `claude`, `codex_tui`, `codex_acp`,
 *   `opencode`, `hermes`, and `pi`.
 * - Strictly read-only: reads already-attached terminal screen tails (showing
 *   `"terminal: not attached"` when unattached rather than attaching itself), and
 *   NEVER auto-runs recovery actions (only offers explicit buttons to the operator).
 */

import type { AttachedTerminalScreenSnapshot } from "./terminalProvider";

export type WedgeHarnessKind =
  | "agy"
  | "agy_acp"
  | "claude"
  | "codex_tui"
  | "codex_acp"
  | "opencode"
  | "hermes"
  | "pi";

export type WedgeActionId =
  | "redraw"
  | "nudge_submit"
  | "reconcile_queue"
  | "open_terminal"
  | "interrupt"
  | "resume";

export type WedgeOfferedAction = {
  readonly id: WedgeActionId;
  readonly label: string;
  readonly description: string;
  readonly tone?: "default" | "warn";
};

export type AgentDoctorSnapshot = {
  readonly sessionId: string;
  readonly agentId?: string | null;
  readonly name?: string | null;
  readonly harness?: string | null;
  readonly transport?: string | null;
  readonly healthy: boolean;
  readonly registryActive: boolean;
  readonly registryPresence: string;
  readonly registrySessionPresence?: string | null;
  readonly observedPidAlive?: boolean | null;
  readonly backendBound?: boolean;
  readonly acpLive?: boolean | null;
  readonly acpPhase?: string | null;
  readonly activeTurn?: boolean;
  readonly inputHealth: string;
  readonly promptReadiness: string;
  readonly promptReady: boolean;
  readonly quotaExhausted?: boolean;
  readonly quotaResetAt?: string | null;
  readonly pendingDeliveries: number;
  readonly injectingDeliveries: number;
  readonly oldestPendingAgeMs?: number | null;
  readonly deliveryStalled: boolean;
  readonly discrepancies: readonly string[];
  readonly checkedAtMs?: number | null;
};

export function liveDeliveryState(doctor: AgentDoctorSnapshot) {
  const livePending = Math.max(0, (doctor.pendingDeliveries ?? 0) + (doctor.injectingDeliveries ?? 0));
  // Doctor retains the raw stall flag for 30 minutes, including after recovery.
  const stalled = doctor.discrepancies?.includes("delivery_stalled") ||
    (doctor.deliveryStalled && livePending > 0);
  return { livePending, stalled };
}

export type WedgeEvidence = {
  readonly harness: string | null | undefined;
  readonly transport?: string | null;
  readonly presence: string | null | undefined;
  readonly runtimeActive: boolean | null;
  readonly runtimeStopped: boolean;
  readonly nowMs: number;
  readonly lastActivityAtMs: number | null;
  /** Busy silence threshold in seconds (default: 300s = 5 min). */
  readonly busyThresholdSecs?: number;
  /** Idle-with-pending-deliveries threshold in seconds (default: 60s = 1 min). */
  readonly idlePendingThresholdSecs?: number;
  readonly proxyRouted?: boolean;
  readonly proxyInFlight?: boolean;
  readonly proxyLastActivityAgeSecs?: number | null;
  readonly activeToolRunning?: boolean;
  readonly backgroundTaskRunning?: boolean;
  readonly subagentRunning?: boolean;
  readonly pendingQueueCount: number;
  readonly oldestPendingQueueAgeSecs: number | null;
  readonly pendingQueueStates?: readonly string[];
  readonly pendingHitlCount: number;
  /** Strictly read-only snapshot from an ALREADY-attached terminal (never auto-attached). */
  readonly terminal: AttachedTerminalScreenSnapshot;
  /** Live `nexus agents doctor` snapshot when available for this local session. */
  readonly doctor?: AgentDoctorSnapshot | null;
};

export type WedgeCheckVerdict =
  | { readonly kind: "active" }
  | {
      readonly kind: "plain_fact";
      readonly harnessKind: WedgeHarnessKind;
      readonly elapsedSecs: number;
      readonly headline: string;
      /** "info" is a note, not a health alarm (e.g. an old mux host after an upgrade). */
      readonly tone?: "info";
      readonly facts: readonly string[];
      readonly actions: readonly WedgeOfferedAction[];
    }
  | {
      readonly kind: "confirmed_wedged";
      readonly harnessKind: WedgeHarnessKind;
      readonly elapsedSecs: number;
      readonly headline: string;
      readonly reason: string;
      readonly facts: readonly string[];
      readonly actions: readonly WedgeOfferedAction[];
    };

export type HarnessFaultConfirmation = {
  readonly code: string;
  readonly reason: string;
  readonly extraFacts?: readonly string[];
};

export const MUX_HOST_BUILD_MISMATCH = "mux_host_build_mismatch";
export const PREVIOUS_BUILD_NOTE = "Running on the previous Nexus build. Restart the session to update.";

export const DEFAULT_BUSY_SILENCE_THRESHOLD_SECS = 300;
export const DEFAULT_IDLE_PENDING_THRESHOLD_SECS = 60;

const BLOCKING_TUI_DIALOG_RE =
  /do you trust|trust this folder|do you want to proceed\?|do you want to make this edit|do you want to create this file|allow claude to|allow once|allow always|press enter to continue|enter to select|enter to confirm|sign in to continue|please sign in|select login method|enter api key/i;
const STREAMING_CODE_OR_DIFF_RE =
  /(^|\n)(diff --git |@@ -|\+\+\+ b\/|--- a\/)/;
const DELIVERY_STUCK_SCREEN_RE = /delivery stuck|composer unreadable|bus message waiting:/i;

function hasBlockingTuiDialogOnScreen(tail: string): boolean {
  if (!tail || STREAMING_CODE_OR_DIFF_RE.test(tail)) return false;
  return BLOCKING_TUI_DIALOG_RE.test(tail);
}
const AGY_UNSUBMITTED_OR_QUEUE_RE = /press enter to send|queued\s*\(\d+\)|queue a follow-up|↑.*edit/i;
const CODEX_SETUP_SCREEN_RE =
  /please sign in|sign in with|sign in to|sign in required|select a sign-in method|provide your own api key|welcome to codex/i;

export function resolveWedgeHarnessKind(
  harness: string | null | undefined,
  transport?: string | null,
): WedgeHarnessKind {
  const cleanHarness = (harness ?? "").trim().toLowerCase();
  const cleanTransport = (transport ?? "").trim().toLowerCase();
  if (cleanHarness === "agy" || cleanHarness === "antigravity") {
    return cleanTransport === "acp" ? "agy_acp" : "agy";
  }
  if (cleanHarness === "claude") return "claude";
  if (cleanHarness === "codex") {
    return cleanTransport === "acp" ? "codex_acp" : "codex_tui";
  }
  if (cleanHarness === "opencode") return "opencode";
  if (cleanHarness === "hermes") return "hermes";
  return "pi";
}

export function formatSilenceDuration(elapsedSecs: number): string {
  const safe = Math.max(0, Math.floor(elapsedSecs));
  if (safe >= 3600) {
    const hrs = Math.floor(safe / 3600);
    const mins = Math.floor((safe % 3600) / 60);
    return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
  }
  if (safe >= 60) {
    return `${Math.floor(safe / 60)} min`;
  }
  return `${safe} s`;
}

function normalizedPresence(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function computeSilenceSecs(evidence: WedgeEvidence): number {
  const candidates: number[] = [];
  if (typeof evidence.lastActivityAtMs === "number" && Number.isFinite(evidence.lastActivityAtMs)) {
    candidates.push(Math.max(0, Math.floor((evidence.nowMs - evidence.lastActivityAtMs) / 1000)));
  }
  if (
    evidence.terminal.attached &&
    typeof evidence.terminal.lastOutputAtMs === "number" &&
    Number.isFinite(evidence.terminal.lastOutputAtMs)
  ) {
    candidates.push(
      Math.max(0, Math.floor((evidence.nowMs - evidence.terminal.lastOutputAtMs) / 1000)),
    );
  }
  if (candidates.length === 0) {
    return Math.max(0, Math.floor(evidence.oldestPendingQueueAgeSecs ?? 0));
  }
  return Math.min(...candidates);
}

/**
 * Shared base wedge checker. Subclasses override only what differs per harness:
 * - whether it uses a PTY terminal (`usesTerminal`)
 * - how it confirms a harness-specific fault (`confirmHarnessFault`)
 * - any harness-specific factual annotations (`extraPlainFacts`)
 * - which recovery actions are valid for its transport (`buildActions`)
 */
export abstract class BaseHarnessWedgeChecker {
  abstract readonly harnessKind: WedgeHarnessKind;
  abstract readonly usesTerminal: boolean;

  evaluate(evidence: WedgeEvidence): WedgeCheckVerdict {
    const presence = normalizedPresence(evidence.presence);
    // Intentionally stopped or offline sessions are not wedged.
    if (evidence.runtimeStopped || presence === "offline") {
      return { kind: "active" };
    }

    const busyThreshold = evidence.busyThresholdSecs ?? DEFAULT_BUSY_SILENCE_THRESHOLD_SECS;
    const idlePendingThreshold =
      evidence.idlePendingThresholdSecs ?? DEFAULT_IDLE_PENDING_THRESHOLD_SECS;

    // Surfaced HITL (permission / AskUser) is owned by the interactive HITL dock, not a wedge.
    if (evidence.pendingHitlCount > 0) {
      return { kind: "active" };
    }

    // When live `nexus agents doctor` state is present for this session,
    // treat it as the authoritative source of truth so healthy agents never show
    // stale client-side silence or queue banners.
    if (evidence.doctor) {
      return this.evaluateWithDoctor(evidence, evidence.doctor);
    }

    // Active observable work always keeps the session active (never false-alarm).
    const proxyProgressing =
      evidence.proxyInFlight === true &&
      (evidence.proxyLastActivityAgeSecs == null ||
        evidence.proxyLastActivityAgeSecs < busyThreshold);
    if (
      proxyProgressing ||
      evidence.activeToolRunning === true ||
      evidence.backgroundTaskRunning === true ||
      evidence.subagentRunning === true
    ) {
      return { kind: "active" };
    }

    const daemonNotResponding =
      presence === "not_responding" || presence === "unresponsive" || presence === "unreachable";
    const daemonNeedsSetup = presence === "needs_setup";
    const elapsedSecs = computeSilenceSecs(evidence);
    const pendingAgeSecs = Math.max(0, Math.floor(evidence.oldestPendingQueueAgeSecs ?? 0));

    const busySilent = presence === "busy" && elapsedSecs >= busyThreshold;
    const pendingStalled =
      evidence.pendingQueueCount > 0 && pendingAgeSecs >= idlePendingThreshold;

    const fault = this.confirmHarnessFault(evidence, {
      presence,
      daemonNotResponding,
      daemonNeedsSetup,
      elapsedSecs,
      pendingAgeSecs,
      busyThreshold,
      idlePendingThreshold,
    });

    if (!fault && !busySilent && !pendingStalled && !daemonNotResponding && !daemonNeedsSetup) {
      return { kind: "active" };
    }

    const effectiveElapsed = Math.max(elapsedSecs, pendingAgeSecs);
    const facts = this.collectFacts(evidence, presence, effectiveElapsed, fault);
    const actions = this.buildActions(evidence, fault);

    if (fault) {
      return {
        kind: "confirmed_wedged",
        harnessKind: this.harnessKind,
        elapsedSecs: effectiveElapsed,
        headline: `Wedged — ${fault.reason}`,
        reason: fault.reason,
        facts,
        actions,
      };
    }

    const headline =
      pendingStalled && presence !== "busy"
        ? `${evidence.pendingQueueCount} pending message${evidence.pendingQueueCount === 1 ? "" : "s"} waiting for ${formatSilenceDuration(pendingAgeSecs)}`
        : `No output for ${formatSilenceDuration(effectiveElapsed)}`;

    return {
      kind: "plain_fact",
      harnessKind: this.harnessKind,
      elapsedSecs: effectiveElapsed,
      headline,
      facts,
      actions,
    };
  }

  protected evaluateWithDoctor(
    evidence: WedgeEvidence,
    doctor: AgentDoctorSnapshot,
  ): WedgeCheckVerdict {
    const doctorPresence = normalizedPresence(doctor.registryPresence);
    const { livePending, stalled } = liveDeliveryState(doctor);
    const hasLiveWork =
      evidence.activeToolRunning === true ||
      evidence.backgroundTaskRunning === true ||
      evidence.subagentRunning === true;
    const claudeHealthyInput =
      this.harnessKind === "claude" &&
      doctor.observedPidAlive !== false &&
      doctor.inputHealth === "healthy" &&
      !stalled &&
      livePending === 0;
    const suppressClaudeNoPromptAnchor =
      claudeHealthyInput &&
      (doctor.activeTurn === true || doctorPresence === "busy" || hasLiveWork);
    const suppressClaudeBusyWithoutTurn = claudeHealthyInput && hasLiveWork;

    const allDiscrepancies = doctor.discrepancies ?? [];
    // After a Nexus upgrade a running session keeps its old mux host until it
    // restarts. That is worth a note, not a health alarm.
    const previousBuild = allDiscrepancies.includes(MUX_HOST_BUILD_MISMATCH);
    const filteredAllDiscrepancies = allDiscrepancies.filter((d) => {
      if (suppressClaudeNoPromptAnchor && d === "prompt_not_ready:no_prompt_anchor") return false;
      if (suppressClaudeBusyWithoutTurn && d === "busy_without_active_turn") return false;
      return true;
    });
    const discrepancies = filteredAllDiscrepancies.filter((d) => d !== MUX_HOST_BUILD_MISMATCH);
    const effectiveDoctor: AgentDoctorSnapshot =
      suppressClaudeNoPromptAnchor && doctor.promptReadiness === "not_ready:no_prompt_anchor"
        ? { ...doctor, promptReadiness: "busy_active_turn", discrepancies: filteredAllDiscrepancies }
        : { ...doctor, discrepancies: filteredAllDiscrepancies };
    const onlyPreviousBuild = previousBuild && discrepancies.length === 0;
    if (doctorPresence === "offline" && discrepancies.length === 0) {
      return { kind: "active" };
    }
    if (
      !stalled && discrepancies.length === 0 &&
      (doctor.healthy || onlyPreviousBuild || suppressClaudeNoPromptAnchor || suppressClaudeBusyWithoutTurn)
    ) {
      return onlyPreviousBuild
        ? {
            kind: "plain_fact",
            tone: "info",
            harnessKind: this.harnessKind,
            elapsedSecs: 0,
            headline: PREVIOUS_BUILD_NOTE,
            facts: [],
            actions: [],
          }
        : { kind: "active" };
    }

    const oldestPendingSecs =
      typeof doctor.oldestPendingAgeMs === "number" && Number.isFinite(doctor.oldestPendingAgeMs)
        ? Math.max(0, Math.floor(doctor.oldestPendingAgeMs / 1000))
        : null;
    const liveActive =
      doctor.observedPidAlive === false || doctor.acpLive === false || doctor.inputHealth === "dead"
        ? false
        : doctor.registryActive;
    const effectiveEvidence: WedgeEvidence = {
      ...evidence,
      presence: doctor.registryPresence,
      runtimeActive: liveActive,
      pendingQueueCount: livePending,
      oldestPendingQueueAgeSecs: oldestPendingSecs,
    };

    const fault = this.confirmDoctorFault(effectiveDoctor, livePending);
    const facts = this.collectDoctorFacts(effectiveEvidence, effectiveDoctor, doctorPresence, livePending, oldestPendingSecs, fault);
    const actions = this.buildActions(effectiveEvidence, fault);
    const elapsedSecs = oldestPendingSecs ?? 0;

    if (fault) {
      return {
        kind: "confirmed_wedged",
        harnessKind: this.harnessKind,
        elapsedSecs,
        headline: `Wedged — ${fault.reason}`,
        reason: fault.reason,
        facts,
        actions,
      };
    }

    const headline =
      discrepancies.length > 0
        ? `Health check: ${discrepancies[0]!.replace(/_/g, " ")}`
        : livePending > 0 && oldestPendingSecs != null
          ? `${livePending} pending message${livePending === 1 ? "" : "s"} waiting for ${formatSilenceDuration(oldestPendingSecs)}`
          : `Agent health check flagged (${doctorPresence || "unknown"})`;

    return {
      kind: "plain_fact",
      harnessKind: this.harnessKind,
      elapsedSecs,
      headline,
      facts,
      actions,
    };
  }

  protected confirmDoctorFault(
    doctor: AgentDoctorSnapshot,
    livePending: number,
  ): HarnessFaultConfirmation | null {
    const discrepancies = doctor.discrepancies ?? [];
    const harnessLabel = (doctor.harness || this.harnessKind).trim();

    if (
      doctor.observedPidAlive === false ||
      doctor.acpLive === false ||
      doctor.inputHealth === "dead" ||
      discrepancies.includes("active_with_dead_pid") ||
      discrepancies.includes("active_with_dead_backend")
    ) {
      return {
        code: "process_dead",
        reason: `${harnessLabel} process or backend is not alive`,
      };
    }
    const quotaDiscrepancy = discrepancies.find((d) => d.startsWith("quota_exhausted"));
    if (doctor.quotaExhausted || quotaDiscrepancy) {
      const reset =
        doctor.quotaResetAt ||
        (quotaDiscrepancy?.startsWith("quota_exhausted:resets=")
          ? quotaDiscrepancy.slice("quota_exhausted:resets=".length)
          : null);
      return {
        code: "quota_exhausted",
        reason: reset ? `${harnessLabel} quota exhausted (resets ${reset})` : `${harnessLabel} quota exhausted`,
      };
    }
    const heldDiscrepancy = discrepancies.find((d) => d.startsWith("conversation_held_by_pid_"));
    if (heldDiscrepancy) {
      const pid = heldDiscrepancy.slice("conversation_held_by_pid_".length);
      return {
        code: "external_holder",
        reason: `Conversation is held by external process PID ${pid}`,
      };
    }
    if (liveDeliveryState(doctor).stalled) {
      return {
        code: "delivery_stalled",
        reason:
          livePending > 0
            ? `Message delivery stalled (${livePending} queued)`
            : "Message delivery stalled",
      };
    }
    const inputUnresponsive = discrepancies.find((d) => d.startsWith("input_unresponsive:"));
    if (doctor.inputHealth.startsWith("unresponsive:") || inputUnresponsive) {
      const detail = doctor.inputHealth.startsWith("unresponsive:")
        ? doctor.inputHealth.slice("unresponsive:".length)
        : inputUnresponsive!.slice("input_unresponsive:".length);
      return {
        code: "not_responding",
        reason: `${harnessLabel} input is unresponsive (${detail.replace(/_/g, " ")})`,
      };
    }
    const promptNotReady = discrepancies.find((d) => d.startsWith("prompt_not_ready:"));
    if (doctor.promptReadiness.startsWith("not_ready:") || promptNotReady) {
      const detail = doctor.promptReadiness.startsWith("not_ready:")
        ? doctor.promptReadiness.slice("not_ready:".length)
        : promptNotReady!.slice("prompt_not_ready:".length);
      // Absence of a composer prompt anchor (e.g. during Claude streaming, compaction,
      // redraw, or a tall status footer with zero blocking dialog) is never affirmative
      // evidence of a wedge.
      if (detail === "no_prompt_anchor") {
        return null;
      }
      return {
        code: detail.includes("setup") || detail.includes("sign") ? "needs_setup" : "blocking_dialog",
        reason: `${harnessLabel} prompt is not ready (${detail.replace(/_/g, " ")})`,
      };
    }
    if (discrepancies.includes("busy_without_active_turn")) {
      return {
        code: "stale_native_busy",
        reason: `${harnessLabel} is marked busy with no active turn`,
      };
    }
    return null;
  }

  protected collectDoctorFacts(
    evidence: WedgeEvidence,
    doctor: AgentDoctorSnapshot,
    presence: string,
    livePending: number,
    oldestPendingSecs: number | null,
    fault: HarnessFaultConfirmation | null,
  ): string[] {
    const facts: string[] = [];
    if (doctor.observedPidAlive === false || evidence.runtimeActive === false) {
      facts.push("process not active");
    } else if (doctor.observedPidAlive === true || evidence.runtimeActive === true) {
      facts.push("process alive");
    }
    if (presence) {
      facts.push(`status: ${presence.replace(/_/g, " ")}`);
    }
    if (doctor.inputHealth) {
      facts.push(`input: ${doctor.inputHealth.replace(/_/g, " ")}`);
    }
    if (doctor.promptReadiness && doctor.promptReadiness !== "ready") {
      facts.push(`prompt: ${doctor.promptReadiness.replace(/_/g, " ")}`);
    }
    if (doctor.acpPhase) {
      facts.push(`acp: ${doctor.acpPhase}`);
    }
    if (livePending > 0) {
      const age = oldestPendingSecs != null ? ` (oldest ${formatSilenceDuration(oldestPendingSecs)})` : "";
      facts.push(`queued: ${livePending}${age}`);
    }
    if (this.usesTerminal) {
      if (!evidence.terminal.attached) {
        facts.push("terminal: not attached");
      } else if (evidence.terminal.exited) {
        facts.push("terminal: exited");
      } else if (evidence.terminal.deliveryHeld) {
        facts.push("terminal: delivery held");
      } else {
        facts.push("terminal: attached");
      }
    }
    for (const extra of this.extraPlainFacts(evidence)) {
      if (!facts.includes(extra)) facts.push(extra);
    }
    for (const d of doctor.discrepancies ?? []) {
      const label = d === MUX_HOST_BUILD_MISMATCH ? "previous Nexus build (restart to update)" : `doctor: ${d}`;
      if (!facts.includes(label)) facts.push(label);
    }
    if (fault?.extraFacts) {
      for (const extra of fault.extraFacts) {
        if (!facts.includes(extra)) facts.push(extra);
      }
    }
    return facts;
  }

  protected collectFacts(
    evidence: WedgeEvidence,
    presence: string,
    elapsedSecs: number,
    fault: HarnessFaultConfirmation | null,
  ): string[] {
    const facts: string[] = [];
    if (elapsedSecs > 0) {
      facts.push(`no activity for ${formatSilenceDuration(elapsedSecs)}`);
    }
    if (evidence.runtimeActive === false) {
      facts.push("process not active");
    } else if (evidence.runtimeActive === true) {
      facts.push("process alive");
    }
    if (presence) {
      facts.push(`status: ${presence.replace(/_/g, " ")}`);
    }
    if (evidence.pendingQueueCount > 0) {
      const age =
        evidence.oldestPendingQueueAgeSecs != null
          ? ` (oldest ${formatSilenceDuration(evidence.oldestPendingQueueAgeSecs)})`
          : "";
      facts.push(`queued: ${evidence.pendingQueueCount}${age}`);
    }
    if (evidence.proxyRouted === true) {
      facts.push(evidence.proxyInFlight ? "proxy: request open" : "proxy: idle");
    } else if (evidence.proxyRouted === false) {
      facts.push("proxy: direct");
    }
    if (this.usesTerminal) {
      if (!evidence.terminal.attached) {
        facts.push("terminal: not attached");
      } else if (evidence.terminal.exited) {
        facts.push("terminal: exited");
      } else if (evidence.terminal.deliveryHeld) {
        facts.push("terminal: delivery held");
      } else if (evidence.terminal.lastOutputAtMs === null) {
        facts.push("terminal: attached (awaiting output)");
      } else {
        facts.push("terminal: attached");
      }
    }
    for (const extra of this.extraPlainFacts(evidence)) {
      if (!facts.includes(extra)) facts.push(extra);
    }
    if (fault?.extraFacts) {
      for (const extra of fault.extraFacts) {
        if (!facts.includes(extra)) facts.push(extra);
      }
    }
    return facts;
  }

  protected extraPlainFacts(_evidence: WedgeEvidence): readonly string[] {
    return [];
  }

  protected abstract confirmHarnessFault(
    evidence: WedgeEvidence,
    ctx: {
      presence: string;
      daemonNotResponding: boolean;
      daemonNeedsSetup: boolean;
      elapsedSecs: number;
      pendingAgeSecs: number;
      busyThreshold: number;
      idlePendingThreshold: number;
    },
  ): HarnessFaultConfirmation | null;

  protected abstract buildActions(
    evidence: WedgeEvidence,
    fault: HarnessFaultConfirmation | null,
  ): WedgeOfferedAction[];
}

/**
 * 1. Headed `agy` TUI (PTY + mux-host + native forwarder).
 * Explicitly covers the reviewer RCA idle composer-focus / missed-wake case.
 */
class AgyTuiWedgeChecker extends BaseHarnessWedgeChecker {
  readonly harnessKind = "agy" as const;
  readonly usesTerminal = true;

  protected confirmHarnessFault(
    evidence: WedgeEvidence,
    ctx: {
      presence: string;
      daemonNotResponding: boolean;
      daemonNeedsSetup: boolean;
      elapsedSecs: number;
      pendingAgeSecs: number;
      idlePendingThreshold: number;
    },
  ): HarnessFaultConfirmation | null {
    if (evidence.runtimeActive === false || (evidence.terminal.attached && evidence.terminal.exited)) {
      return { code: "process_dead", reason: "agy process or terminal exited" };
    }
    if (ctx.daemonNeedsSetup) {
      return { code: "needs_setup", reason: "agy is waiting on a setup or sign-in screen" };
    }
    if (evidence.terminal.attached) {
      const tail = evidence.terminal.screenTail;
      if (evidence.terminal.deliveryHeld || DELIVERY_STUCK_SCREEN_RE.test(tail)) {
        return {
          code: "composer_delivery_held",
          reason: "agy composer is holding an unsubmitted delivery",
          extraFacts: ["screen: delivery held or composer unreadable"],
        };
      }
      if (BLOCKING_TUI_DIALOG_RE.test(tail)) {
        return {
          code: "blocking_dialog",
          reason: "agy terminal is waiting on an interactive prompt",
          extraFacts: ["screen: dialog detected"],
        };
      }
      // Reviewer RCA case: idle (`online`), pending queue aged >= 60s, no output,
      // and attached terminal has observed screen output confirming an unsubmitted
      // composer or stale queue tray. Never confirm on an empty/unread screen right after attach.
      if (
        ctx.presence === "online" &&
        evidence.pendingQueueCount > 0 &&
        ctx.pendingAgeSecs >= ctx.idlePendingThreshold &&
        ctx.elapsedSecs >= ctx.idlePendingThreshold &&
        evidence.terminal.lastOutputAtMs !== null &&
        AGY_UNSUBMITTED_OR_QUEUE_RE.test(tail)
      ) {
        return {
          code: "idle_composer_focus",
          reason: "agy is idle with pending messages stuck at the composer",
          extraFacts: ["screen: idle composer / unsubmitted queue"],
        };
      }
    }
    if (ctx.daemonNotResponding) {
      return { code: "not_responding", reason: "agy is not accepting input" };
    }
    return null;
  }

  protected buildActions(
    evidence: WedgeEvidence,
    fault: HarnessFaultConfirmation | null,
  ): WedgeOfferedAction[] {
    const actions: WedgeOfferedAction[] = [];
    if (evidence.terminal.attached && !evidence.terminal.exited) {
      actions.push({
        id: "redraw",
        label: "Redraw",
        description: "Send a terminal resize + redraw (Ctrl+L) to refresh the agy composer.",
      });
      if (fault?.code === "composer_delivery_held" || fault?.code === "idle_composer_focus") {
        actions.push({
          id: "nudge_submit",
          label: "Nudge Enter",
          description: "Press Enter in the attached agy terminal to submit held composer text.",
          tone: "warn",
        });
      }
    }
    if (evidence.pendingQueueCount > 0) {
      actions.push({
        id: "reconcile_queue",
        label: "Refresh queue",
        description: "Refresh queued deliveries waiting on the agy session.",
      });
    }
    actions.push({
      id: "open_terminal",
      label: "Open terminal",
      description: "Inspect the agy TUI directly.",
    });
    if (fault !== null || evidence.runtimeActive === false) {
      actions.push({
        id: "resume",
        label: "Resume",
        description: "Restart and resume the agy session cleanly.",
        tone: "warn",
      });
    }
    return actions;
  }
}

/**
 * 2. Headed Claude TUI (PTY + native hook forwarder).
 */
class ClaudeTuiWedgeChecker extends BaseHarnessWedgeChecker {
  readonly harnessKind = "claude" as const;
  readonly usesTerminal = true;

  protected confirmHarnessFault(
    evidence: WedgeEvidence,
    ctx: {
      presence: string;
      daemonNotResponding: boolean;
      daemonNeedsSetup: boolean;
    },
  ): HarnessFaultConfirmation | null {
    if (evidence.runtimeActive === false || (evidence.terminal.attached && evidence.terminal.exited)) {
      return { code: "process_dead", reason: "Claude process or terminal exited" };
    }
    if (ctx.daemonNeedsSetup) {
      return { code: "needs_setup", reason: "Claude is waiting on a setup or sign-in screen" };
    }
    if (evidence.terminal.attached) {
      const tail = evidence.terminal.screenTail;
      if (evidence.terminal.deliveryHeld || DELIVERY_STUCK_SCREEN_RE.test(tail)) {
        return {
          code: "composer_unreadable",
          reason: "Claude composer is unreadable or holding a delivery",
          extraFacts: ["screen: delivery held / composer unreadable"],
        };
      }
      if (hasBlockingTuiDialogOnScreen(tail)) {
        return {
          code: "blocking_dialog",
          reason: "Claude terminal is blocked on an interactive dialog",
          extraFacts: ["screen: blocking dialog detected"],
        };
      }
    }
    if (ctx.daemonNotResponding) {
      return { code: "not_responding", reason: "Claude input transport is not responding" };
    }
    return null;
  }

  protected buildActions(
    evidence: WedgeEvidence,
    fault: HarnessFaultConfirmation | null,
  ): WedgeOfferedAction[] {
    const actions: WedgeOfferedAction[] = [];
    if (evidence.terminal.attached && !evidence.terminal.exited) {
      actions.push({
        id: "redraw",
        label: "Redraw",
        description: "Send a terminal resize + redraw (Ctrl+L) to recover the Claude TUI.",
      });
    }
    actions.push({
      id: "open_terminal",
      label: "Open terminal",
      description: "Inspect the Claude terminal directly.",
    });
    if (normalizedPresence(evidence.presence) === "busy" && evidence.runtimeActive !== false) {
      actions.push({
        id: "interrupt",
        label: "Interrupt",
        description: "Send a clean turn interrupt to Claude.",
      });
    }
    if (fault !== null || evidence.runtimeActive === false) {
      actions.push({
        id: "resume",
        label: "Resume",
        description: "Resume the Claude session in a fresh runtime.",
        tone: "warn",
      });
    }
    return actions;
  }
}

/**
 * 3. Codex TUI (App-Server WS + headed viewer PTY).
 */
class CodexTuiWedgeChecker extends BaseHarnessWedgeChecker {
  readonly harnessKind = "codex_tui" as const;
  readonly usesTerminal = true;

  protected confirmHarnessFault(
    evidence: WedgeEvidence,
    ctx: {
      daemonNotResponding: boolean;
      daemonNeedsSetup: boolean;
    },
  ): HarnessFaultConfirmation | null {
    if (evidence.runtimeActive === false || (evidence.terminal.attached && evidence.terminal.exited)) {
      return { code: "app_server_dead", reason: "Codex app-server or viewer exited" };
    }
    if (
      ctx.daemonNeedsSetup ||
      (evidence.terminal.attached && CODEX_SETUP_SCREEN_RE.test(evidence.terminal.screenTail))
    ) {
      return {
        code: "needs_setup",
        reason: "Codex viewer is waiting on sign-in or setup",
      };
    }
    if (ctx.daemonNotResponding) {
      return { code: "app_server_unresponsive", reason: "Codex app-server is not responding" };
    }
    return null;
  }

  protected buildActions(
    evidence: WedgeEvidence,
    fault: HarnessFaultConfirmation | null,
  ): WedgeOfferedAction[] {
    const actions: WedgeOfferedAction[] = [];
    actions.push({
      id: "open_terminal",
      label: "Open terminal",
      description: "Inspect the Codex viewer terminal.",
    });
    if (evidence.terminal.attached && !evidence.terminal.exited) {
      actions.push({
        id: "redraw",
        label: "Redraw",
        description: "Refresh the Codex viewer terminal layout.",
      });
    }
    if (fault !== null || evidence.runtimeActive === false) {
      actions.push({
        id: "resume",
        label: "Resume",
        description: "Tear down the unresponsive app-server and resume Codex.",
        tone: "warn",
      });
    }
    return actions;
  }
}

/**
 * 4. Codex ACP (Headless — no PTY, direct/no-proxy safe).
 */
class CodexAcpWedgeChecker extends BaseHarnessWedgeChecker {
  readonly harnessKind = "codex_acp" as const;
  readonly usesTerminal = false;

  protected extraPlainFacts(): readonly string[] {
    return ["transport: headless ACP"];
  }

  protected confirmHarnessFault(
    evidence: WedgeEvidence,
    ctx: {
      daemonNotResponding: boolean;
      daemonNeedsSetup: boolean;
    },
  ): HarnessFaultConfirmation | null {
    if (evidence.runtimeActive === false) {
      return { code: "acp_exited", reason: "Codex ACP child process is not active" };
    }
    if (ctx.daemonNeedsSetup) {
      return { code: "needs_setup", reason: "Codex ACP requires sign-in or credentials" };
    }
    if (ctx.daemonNotResponding) {
      return { code: "acp_unresponsive", reason: "Codex ACP transport is not responding" };
    }
    return null;
  }

  protected buildActions(
    evidence: WedgeEvidence,
    fault: HarnessFaultConfirmation | null,
  ): WedgeOfferedAction[] {
    const actions: WedgeOfferedAction[] = [];
    if (normalizedPresence(evidence.presence) === "busy" && evidence.runtimeActive !== false) {
      actions.push({
        id: "interrupt",
        label: "Interrupt",
        description: "Cancel the current headless Codex ACP turn.",
      });
    }
    if (fault !== null || evidence.runtimeActive === false) {
      actions.push({
        id: "resume",
        label: "Resume",
        description: "Restart and resume the headless Codex ACP session.",
        tone: "warn",
      });
    }
    return actions;
  }
}

/**
 * 5. OpenCode (Loopback plugin bridge `prompt_async`/`session.idle`, NOT PTY-keystroke-driven).
 */
class OpenCodeWedgeChecker extends BaseHarnessWedgeChecker {
  readonly harnessKind = "opencode" as const;
  readonly usesTerminal = false;

  protected extraPlainFacts(): readonly string[] {
    return ["transport: OpenCode plugin bridge"];
  }

  protected confirmHarnessFault(
    evidence: WedgeEvidence,
    ctx: {
      presence: string;
      daemonNotResponding: boolean;
      daemonNeedsSetup: boolean;
      elapsedSecs: number;
      pendingAgeSecs: number;
      idlePendingThreshold: number;
    },
  ): HarnessFaultConfirmation | null {
    if (evidence.runtimeActive === false) {
      return { code: "bridge_dead", reason: "OpenCode runtime or plugin bridge is not active" };
    }
    if (ctx.daemonNeedsSetup) {
      return { code: "needs_setup", reason: "OpenCode requires provider setup" };
    }
    if (ctx.daemonNotResponding) {
      return { code: "bridge_unresponsive", reason: "OpenCode plugin bridge is not responding" };
    }
    // Stale native `busy` flag holding queued turns with affirmative proof that the
    // proxy is routed and has no model request in flight. Unknown proxy state stays plain_fact.
    if (
      ctx.presence === "busy" &&
      evidence.pendingQueueCount > 0 &&
      ctx.pendingAgeSecs >= ctx.idlePendingThreshold &&
      ctx.elapsedSecs >= ctx.idlePendingThreshold &&
      evidence.proxyRouted === true &&
      evidence.proxyInFlight === false
    ) {
      return {
        code: "stale_native_busy",
        reason: "OpenCode is stuck busy while queued messages wait with no model activity",
        extraFacts: ["bridge: stale busy state holding queue"],
      };
    }
    return null;
  }

  protected buildActions(
    evidence: WedgeEvidence,
    fault: HarnessFaultConfirmation | null,
  ): WedgeOfferedAction[] {
    const actions: WedgeOfferedAction[] = [];
    if (evidence.pendingQueueCount > 0 && evidence.runtimeActive !== false) {
      actions.push({
        id: "reconcile_queue",
        label: "Refresh queue",
        description: "Refresh queued OpenCode turns from the plugin bridge.",
      });
    }
    if (normalizedPresence(evidence.presence) === "busy" && evidence.runtimeActive !== false) {
      actions.push({
        id: "interrupt",
        label: "Interrupt",
        description: "Clear a stale busy turn on OpenCode.",
      });
    }
    if (fault !== null || evidence.runtimeActive === false) {
      actions.push({
        id: "resume",
        label: "Resume",
        description: "Restart and resume the OpenCode session.",
        tone: "warn",
      });
    }
    return actions;
  }
}

/**
 * 6. Hermes (`hermes gateway run` launch-local socket bridge, NOT PTY-keystroke-driven).
 */
class HermesWedgeChecker extends BaseHarnessWedgeChecker {
  readonly harnessKind = "hermes" as const;
  readonly usesTerminal = false;

  protected extraPlainFacts(): readonly string[] {
    return ["transport: Hermes gateway socket"];
  }

  protected confirmHarnessFault(
    evidence: WedgeEvidence,
    ctx: {
      daemonNotResponding: boolean;
      daemonNeedsSetup: boolean;
    },
  ): HarnessFaultConfirmation | null {
    if (evidence.runtimeActive === false) {
      return { code: "gateway_dead", reason: "Hermes gateway process or socket is not active" };
    }
    if (ctx.daemonNeedsSetup) {
      return { code: "needs_setup", reason: "Hermes gateway requires configuration or sign-in" };
    }
    if (ctx.daemonNotResponding) {
      return { code: "gateway_unresponsive", reason: "Hermes gateway socket is not responding" };
    }
    return null;
  }

  protected buildActions(
    evidence: WedgeEvidence,
    fault: HarnessFaultConfirmation | null,
  ): WedgeOfferedAction[] {
    const actions: WedgeOfferedAction[] = [];
    if (normalizedPresence(evidence.presence) === "busy" && evidence.runtimeActive !== false) {
      actions.push({
        id: "interrupt",
        label: "Interrupt",
        description: "Interrupt the active Hermes gateway turn.",
      });
    }
    if (fault !== null || evidence.runtimeActive === false) {
      actions.push({
        id: "resume",
        label: "Resume",
        description: "Restart Hermes gateway and resume the session.",
        tone: "warn",
      });
    }
    return actions;
  }
}

/**
 * 7. `pi` (Raw PTY generic harness; approvals are honestly reported as not observable).
 */
class PiTuiWedgeChecker extends BaseHarnessWedgeChecker {
  readonly harnessKind = "pi" as const;
  readonly usesTerminal = true;

  protected extraPlainFacts(): readonly string[] {
    return ["approvals not observable"];
  }

  protected confirmHarnessFault(
    evidence: WedgeEvidence,
    ctx: {
      daemonNotResponding: boolean;
      daemonNeedsSetup: boolean;
    },
  ): HarnessFaultConfirmation | null {
    if (evidence.runtimeActive === false || (evidence.terminal.attached && evidence.terminal.exited)) {
      return { code: "pty_dead", reason: "pi PTY process exited" };
    }
    if (ctx.daemonNeedsSetup) {
      return { code: "needs_setup", reason: "pi requires setup in its terminal" };
    }
    if (ctx.daemonNotResponding || (evidence.terminal.attached && evidence.terminal.deliveryHeld)) {
      return { code: "pty_unresponsive", reason: "pi PTY is not accepting input" };
    }
    return null;
  }

  protected buildActions(
    evidence: WedgeEvidence,
    fault: HarnessFaultConfirmation | null,
  ): WedgeOfferedAction[] {
    const actions: WedgeOfferedAction[] = [];
    actions.push({
      id: "open_terminal",
      label: "Open terminal",
      description: "Inspect the raw pi terminal (approval prompts are not observable in chat).",
    });
    if (evidence.terminal.attached && !evidence.terminal.exited) {
      actions.push({
        id: "redraw",
        label: "Redraw",
        description: "Send a terminal resize pulse to refresh the pi PTY.",
      });
    }
    if (fault !== null || evidence.runtimeActive === false) {
      actions.push({
        id: "resume",
        label: "Resume",
        description: "Restart and resume the pi session.",
        tone: "warn",
      });
    }
    return actions;
  }
}

/**
 * 1b. Headless `agy` ACP (no PTY terminal, direct JSON-RPC ACP transport).
 */
class AgyAcpWedgeChecker extends BaseHarnessWedgeChecker {
  readonly harnessKind = "agy_acp" as const;
  readonly usesTerminal = false;

  protected extraPlainFacts(): readonly string[] {
    return ["transport: headless ACP"];
  }

  protected confirmHarnessFault(
    evidence: WedgeEvidence,
    ctx: {
      daemonNotResponding: boolean;
      daemonNeedsSetup: boolean;
    },
  ): HarnessFaultConfirmation | null {
    if (evidence.runtimeActive === false) {
      return { code: "acp_exited", reason: "agy ACP child process is not active" };
    }
    if (ctx.daemonNeedsSetup) {
      return { code: "needs_setup", reason: "agy ACP requires sign-in or setup" };
    }
    if (ctx.daemonNotResponding) {
      return { code: "acp_unresponsive", reason: "agy ACP transport is not responding" };
    }
    return null;
  }

  protected buildActions(
    evidence: WedgeEvidence,
    fault: HarnessFaultConfirmation | null,
  ): WedgeOfferedAction[] {
    const actions: WedgeOfferedAction[] = [];
    if (evidence.pendingQueueCount > 0 && evidence.runtimeActive !== false) {
      actions.push({
        id: "reconcile_queue",
        label: "Refresh queue",
        description: "Refresh queued deliveries waiting on the agy ACP session.",
      });
    }
    if (normalizedPresence(evidence.presence) === "busy" && evidence.runtimeActive !== false) {
      actions.push({
        id: "interrupt",
        label: "Interrupt",
        description: "Cancel the current headless agy ACP turn.",
      });
    }
    if (fault !== null || evidence.runtimeActive === false) {
      actions.push({
        id: "resume",
        label: "Resume",
        description: "Restart and resume the headless agy ACP session.",
        tone: "warn",
      });
    }
    return actions;
  }
}

export const HARNESS_WEDGE_CHECKERS: Readonly<Record<WedgeHarnessKind, BaseHarnessWedgeChecker>> = {
  agy: new AgyTuiWedgeChecker(),
  agy_acp: new AgyAcpWedgeChecker(),
  claude: new ClaudeTuiWedgeChecker(),
  codex_tui: new CodexTuiWedgeChecker(),
  codex_acp: new CodexAcpWedgeChecker(),
  opencode: new OpenCodeWedgeChecker(),
  hermes: new HermesWedgeChecker(),
  pi: new PiTuiWedgeChecker(),
};

export function getHarnessWedgeChecker(
  harness: string | null | undefined,
  transport?: string | null,
): BaseHarnessWedgeChecker {
  return HARNESS_WEDGE_CHECKERS[resolveWedgeHarnessKind(harness, transport)];
}

export function evaluateHarnessWedgeCheck(evidence: WedgeEvidence): WedgeCheckVerdict {
  return getHarnessWedgeChecker(evidence.harness, evidence.transport).evaluate(evidence);
}
