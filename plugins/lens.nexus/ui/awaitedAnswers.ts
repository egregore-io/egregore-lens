import { useEffect, useSyncExternalStore } from "react";
import {
  deliveryStatusClientIds,
  deliveryStatusStage,
  isNexusDeliveryConfirmed,
} from "./deliveryStatus";
import type { NexusMember } from "./model";
import {
  operatorInput,
  type NexusSessionStreamState,
  type NexusSessionStreamStore,
} from "./sessionStreamStore";

/** True only while Nexus itself reports a turn of this exact session, so Stop
 * may rely on it. The roster fills in for a stream that can only say
 * "unknown"; a stream that verified idle always wins over the roster. */
export function nexusReportsTurn(
  stream: Pick<NexusSessionStreamState, "turnActive" | "observation" | "turnFailure"> | null | undefined,
  member: Pick<NexusMember, "presence" | "sessionId" | "turnActive"> | null | undefined,
): boolean {
  if (stream?.turnActive) return true;
  // After a failed turn Nexus only says "unknown", and the roster is late. Once another has started, it may speak again.
  if (stream?.turnFailure?.goesOn) return false;
  return stream?.observation?.state === "unknown" && member?.presence === "busy" &&
    member.turnActive === true && member.sessionId === stream.observation.sessionId;
}

/** Quiet time after which a send without a reported turn end stops counting. A
 * message Nexus has taken waits on: silence is no answer. */
const QUIET_AFTER_WORK_MS = 3_000;
const QUIET_WITHOUT_WORK_MS = 30_000;

type Awaited = {
  id: string;
  since: number;
  /** The last turn end known at Send. Only a later one can end this answer. */
  endRevision: number;
  /** Sent while another answer was under way: that one's end is not this one's. */
  behindTurn: boolean;
  delivered: boolean;
  /** Nexus has it, queued or delivered. */
  taken?: boolean;
  /** Failure from an earlier turn that was already active before this message's turn. */
  priorTurnFailure?: NexusSessionStreamState["turnFailure"];
  busyUntil?: number;
};

/** The newest message of each chat while its answer is not complete. A display
 * cue only: it never makes a native turn active and never offers Stop. */
export class AwaitedAnswers {
  private readonly lanes = new Map<string, Awaited>();
  private readonly ended = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private readonly enders = new Set<(lane: string, outcome: "answered" | "failed", messageId: string) => void>();

  /** Called when the answer to the newest message of a chat is complete, or will not come. */
  onEnd(listener: (lane: string, outcome: "answered" | "failed", messageId: string) => void) {
    this.enders.add(listener);
    return () => { this.enders.delete(listener); };
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  get(lane: string): Awaited | undefined { return this.lanes.get(lane); }

  /** The last message sent from here whose turn has ended: its row may be told later than that end. */
  endedMessage(lane: string): string | undefined { return this.ended.get(lane); }

  private set(lane: string, sent: Awaited | null) {
    if (sent) this.lanes.set(lane, sent);
    else if (!this.lanes.delete(lane)) return;
    for (const listener of this.listeners) listener();
  }

  begin(lane: string, id: string, endRevision: number, turnRunning: boolean) {
    this.set(lane, { id, since: Date.now(), endRevision, behindTurn: turnRunning, delivered: false });
  }

  noteBusy(lane: string) {
    const sent = this.lanes.get(lane);
    if (sent) this.set(lane, { ...sent, busyUntil: Date.now() });
  }

  retire(lane: string) { this.set(lane, null); }

  clear() {
    this.ended.clear();
    for (const lane of [...this.lanes.keys()]) this.retire(lane);
  }

  observe(stream: NexusSessionStreamStore) {
    for (const [lane, sent] of this.lanes) {
      const { deliveryEvents, queueCommands, rows, turnEndRevision, turnFailure } = stream.getSnapshot(lane);
      const state = [...queueCommands.values()].find(item => item.clientMessageId === sent.id);
      const event = deliveryEvents.get(sent.id);
      const rawStage = typeof event?.stage === "string" ? event.stage.trim() : "";
      const answeredById = rawStage === "answered";
      const recordedInput = [...rows.values()].some(row => operatorInput(row)?.clientMessageId === sent.id);
      const delivered = sent.delivered || answeredById || rawStage === "in_request" || rawStage === "recorded" ||
        isNexusDeliveryConfirmed(event) || recordedInput || state?.state === "started" ||
        (state?.state === "completed" && !state.nativeQueued);
      const stillQueued = !delivered && (
        state?.state === "saving" ||
        state?.state === "queued" ||
        state?.state === "claimed"
      );
      const ownTurn = delivered || !sent.behindTurn;
      const lastTurn = deliveryEvents.get("__turn_latest__");
      const lastTurnIds = deliveryStatusClientIds(lastTurn);
      const lastTurnFailed = lastTurn?.kind === "turn_error" && (
        lastTurnIds.length > 0 ? lastTurnIds.includes(sent.id) : ownTurn && lastTurn.ts >= sent.since
      );
      const turnFailureMatches = Boolean(turnFailure) && turnFailure !== sent.priorTurnFailure &&
        ownTurn && turnFailure!.ts >= sent.since;
      const failed = deliveryStatusStage(event) === "failed" || state?.state === "failed" || state?.state === "cancelled" ||
        lastTurnFailed || turnFailureMatches;
      const ended = turnEndRevision > sent.endRevision;
      if (failed || answeredById || (ended && ownTurn && !stillQueued)) {
        this.ended.set(lane, sent.id);
        this.retire(lane);
        for (const listener of this.enders) listener(lane, failed ? "failed" : "answered", sent.id);
      }
      else if (ended) {
        this.set(lane, {
          ...sent,
          endRevision: turnEndRevision,
          behindTurn: false,
          delivered,
          ...(turnFailure ? { priorTurnFailure: turnFailure } : {}),
        });
      }
      else {
        const taken = sent.taken || delivered || state?.state === "queued" || state?.state === "claimed" || undefined;
        // An answer is work too, also from a program that reports no turn.
        const answered = delivered && !sent.busyUntil && [...rows.values()].some(row =>
          (row.role === "assistant" || row.role === "agent" || row.role === "tool") && typeof row.when === "number" && row.when >= sent.since);
        const priorTurnFailure = !ownTurn && turnFailure && turnFailure !== sent.priorTurnFailure
          ? turnFailure
          : sent.priorTurnFailure;
        if (delivered !== sent.delivered || taken !== sent.taken || answered || priorTurnFailure !== sent.priorTurnFailure) {
          this.set(lane, {
            ...sent,
            delivered,
            taken,
            ...(priorTurnFailure !== undefined && { priorTurnFailure }),
            ...(answered && { busyUntil: Date.now() }),
          });
        }
      }
    }
  }
}

/** Since when this chat waits for an answer, or null. `busy` is Nexus's word
 * that the session works; without it the cue cannot stay on for good. */
export function useAwaitedAnswer(answers: AwaitedAnswers | undefined, lane: string, busy: boolean): number | null {
  const sent = useSyncExternalStore(answers?.subscribe ?? noSubscription, () => answers?.get(lane));
  useEffect(() => busy ? () => answers?.noteBusy(lane) : undefined, [answers, busy, lane]);
  useEffect(() => {
    if (!answers || !sent || busy || (sent.taken && !sent.busyUntil)) return;
    const quietMs = sent.busyUntil && sent.delivered ? QUIET_AFTER_WORK_MS : QUIET_WITHOUT_WORK_MS;
    const timer = window.setTimeout(() => answers.retire(lane),
      Math.max(0, (sent.busyUntil ?? sent.since) + quietMs - Date.now()));
    return () => window.clearTimeout(timer);
  }, [answers, busy, lane, sent]);
  return sent?.since ?? null;
}
const noSubscription = () => () => {};
