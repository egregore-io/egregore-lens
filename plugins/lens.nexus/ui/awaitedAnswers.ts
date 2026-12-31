import { useEffect, useSyncExternalStore } from "react";
import {
  deliveryStatusClientIds,
  deliveryStatusStage,
  isNexusDeliveryConfirmed,
} from "./deliveryStatus";
import type { NexusMember } from "./model";
import type {
  NexusDeliveryStatusEvent,
  NexusSessionStreamState,
  NexusSessionStreamStore,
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
  /** True once a turn was observed active after any earlier turn finished. */
  sawOwnTurn: boolean;
  bridgeTurnId?: string;
  delivered: boolean;
  /** Nexus has it, queued or delivered. */
  taken?: boolean;
  /** Baseline unkeyed failure already present or belonging to an earlier turn. */
  priorTurnFailure?: NexusSessionStreamState["turnFailure"];
  /** Baseline unkeyed __turn_latest__ event already present or belonging to an earlier turn. */
  priorLastTurn?: NexusDeliveryStatusEvent;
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

  begin(
    lane: string,
    id: string,
    endRevision: number,
    turnRunning: boolean,
    baseline?: Pick<NexusSessionStreamState, "turnFailure" | "deliveryEvents">,
  ) {
    this.set(lane, {
      id,
      since: Date.now(),
      endRevision,
      behindTurn: turnRunning,
      sawOwnTurn: false,
      delivered: false,
      priorTurnFailure: baseline?.turnFailure ?? null,
      priorLastTurn: baseline?.deliveryEvents?.get("__turn_latest__"),
    });
  }

  // A terminal observer can own activity while its native state is unknown.
  // In that case the stream never goes active, even for a numbered reply.
  bindBridgeInput(lane: string, clientId: string, turnId: string) {
    const sent = this.lanes.get(lane);
    if (sent?.id === clientId && !sent.bridgeTurnId) this.set(lane, { ...sent, bridgeTurnId: turnId });
  }

  endBridgeTurn(lane: string, turnId: string) {
    const sent = this.lanes.get(lane);
    if (sent?.bridgeTurnId === turnId) this.finish(lane, sent.id, false);
  }

  private finish(lane: string, id: string, failed: boolean) {
    this.ended.set(lane, id);
    this.retire(lane);
    for (const listener of this.enders) listener(lane, failed ? "failed" : "answered", id);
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
      const { deliveryEvents, queueCommands, rows, turnActive, turnEndRevision, turnFailure } = stream.getSnapshot(lane);
      const state = [...queueCommands.values()].find(item => item.clientMessageId === sent.id);
      const event = deliveryEvents.get(sent.id);
      const rawStage = typeof event?.stage === "string" ? event.stage.trim() : "";
      const answeredById = rawStage === "answered";
      // Dispatch starts before the prompt reaches the harness. It keeps
      // the wait alive but cannot attach a follow-up to the preceding turn.
      const dispatching = state?.state === "started";
      const delivered = sent.delivered || answeredById || rawStage === "in_request" || rawStage === "recorded" ||
        isNexusDeliveryConfirmed(event) || (!sent.behindTurn && dispatching) ||
        (state?.state === "completed" && !state.nativeQueued);
      const taken = sent.taken || delivered || dispatching ||
        state?.state === "queued" || state?.state === "claimed" || undefined;
      const stillQueued = !delivered && (
        state?.state === "saving" ||
        state?.state === "queued" ||
        state?.state === "claimed"
      );
      const sawOwnTurn = sent.sawOwnTurn || (!sent.behindTurn && Boolean(turnActive));
      const lastTurn = deliveryEvents.get("__turn_latest__");
      const lastTurnIds = deliveryStatusClientIds(lastTurn);
      const failedById =
        deliveryStatusStage(event) === "failed" ||
        state?.state === "failed" ||
        state?.state === "cancelled" ||
        (lastTurn?.kind === "turn_error" && lastTurnIds.includes(sent.id));
      const unkeyedLastTurnFailed =
        !sent.behindTurn &&
        sawOwnTurn &&
        lastTurn?.kind === "turn_error" &&
        lastTurnIds.length === 0 &&
        lastTurn !== sent.priorLastTurn;
      const unkeyedTurnFailure =
        !sent.behindTurn &&
        sawOwnTurn &&
        Boolean(turnFailure) &&
        turnFailure !== sent.priorTurnFailure;
      const failed = failedById || unkeyedLastTurnFailed || unkeyedTurnFailure;
      const ended = turnEndRevision > sent.endRevision;
      // A running turn can take this exact input before it ends. Queue
      // removal alone is not proof, so retain delivery by ID across snapshots.
      const hasOwnTurnEnd = ended && !stillQueued && (
        sent.behindTurn ? delivered : sawOwnTurn || sent.endRevision > 0
      );
      if (failed || answeredById || hasOwnTurnEnd) {
        this.finish(lane, sent.id, failed);
      }
      else if (ended) {
        this.set(lane, {
          ...sent,
          endRevision: turnEndRevision,
          behindTurn: false,
          taken,
          sawOwnTurn,
          delivered,
          priorTurnFailure: turnFailure ?? sent.priorTurnFailure,
          priorLastTurn: lastTurn ?? sent.priorLastTurn,
        });
      }
      else {
        // An answer is work too, also from a program that reports no turn.
        const answered = !sent.behindTurn && delivered && !sent.busyUntil && [...rows.values()].some(row =>
          (row.role === "assistant" || row.role === "agent" || row.role === "tool") && typeof row.when === "number" && row.when >= sent.since);
        const nextPriorTurnFailure = (sent.behindTurn || !sawOwnTurn) && turnFailure ? turnFailure : sent.priorTurnFailure;
        const nextPriorLastTurn = (sent.behindTurn || !sawOwnTurn) && lastTurn ? lastTurn : sent.priorLastTurn;
        if (
          delivered !== sent.delivered ||
          taken !== sent.taken ||
          sawOwnTurn !== sent.sawOwnTurn ||
          answered ||
          nextPriorTurnFailure !== sent.priorTurnFailure ||
          nextPriorLastTurn !== sent.priorLastTurn
        ) {
          this.set(lane, {
            ...sent,
            delivered,
            taken,
            sawOwnTurn,
            priorTurnFailure: nextPriorTurnFailure,
            priorLastTurn: nextPriorLastTurn,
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
