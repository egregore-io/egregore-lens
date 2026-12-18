/**
 * T-1839: Per-harness wedge checks in the Lens Nexus plugin (NOT Nexus core).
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
};

export type WedgeCheckVerdict =
  | { readonly kind: "active" }
  | {
      readonly kind: "plain_fact";
      readonly harnessKind: WedgeHarnessKind;
      readonly elapsedSecs: number;
      readonly headline: string;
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

export const DEFAULT_BUSY_SILENCE_THRESHOLD_SECS = 300;
export const DEFAULT_IDLE_PENDING_THRESHOLD_SECS = 60;

const BLOCKING_TUI_DIALOG_RE =
  /do you trust|trust this folder|allow once|allow always|press enter to continue|sign in to|authenticate|select login method|enter api key/i;
const DELIVERY_STUCK_SCREEN_RE = /delivery stuck|composer unreadable|bus message waiting:/i;
const AGY_UNSUBMITTED_OR_QUEUE_RE = /press enter to send|queued\s*\(\d+\)|queue a follow-up|↑.*edit/i;
const CODEX_SETUP_SCREEN_RE =
  /please sign in|sign in with|sign in to|sign in required|select a sign-in method|provide your own api key|welcome to codex/i;

export function resolveWedgeHarnessKind(
  harness: string | null | undefined,
  transport?: string | null,
): WedgeHarnessKind {
  const cleanHarness = (harness ?? "").trim().toLowerCase();
  const cleanTransport = (transport ?? "").trim().toLowerCase();
  if (cleanHarness === "agy" || cleanHarness === "antigravity") return "agy";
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
 * Explicitly covers the rover RCA idle composer-focus / missed-wake case.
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
      // Rover RCA case: idle (`online`), pending queue aged >= 60s, no output,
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
      if (BLOCKING_TUI_DIALOG_RE.test(tail)) {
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

export const HARNESS_WEDGE_CHECKERS: Readonly<Record<WedgeHarnessKind, BaseHarnessWedgeChecker>> = {
  agy: new AgyTuiWedgeChecker(),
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
