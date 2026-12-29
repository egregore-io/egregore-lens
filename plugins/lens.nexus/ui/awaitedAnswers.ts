import { useEffect, useSyncExternalStore } from "react";
import {
  deliveryStatusStage,
  isNexusDeliveryConfirmed,
} from "./deliveryStatus";
import type { NexusMember } from "./model";
import type { NexusSessionStreamState, NexusSessionStreamStore } from "./sessionStreamStore";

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
  busyUntil?: number;
};

/** The newest message of each chat while its answer is not complete. A display
 * cue only: it never makes a native turn active and never offers Stop. */
export class AwaitedAnswers {
  private readonly lanes = new Map<string, Awaited>();
  private readonly ended = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private readonly enders = new Set<(lane: string, outcome: "answered" | "failed") => void>();

  /** Called when the answer to the newest message of a chat is complete, or will not come. */
  onEnd(listener: (lane: string, outcome: "answered" | "failed") => void) {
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
    this.set(lane, { id, since: Date.now(), endRevision, behindTurn: turnRunning || this.lanes.has(lane), delivered: false });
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
      const lastTurn = deliveryEvents.get("__turn_latest__");
      const failed = deliveryStatusStage(event) === "failed" || state?.state === "failed" || state?.state === "cancelled" ||
        (lastTurn?.kind === "turn_error" && lastTurn.ts >= sent.since) || (!!turnFailure && turnFailure.ts >= sent.since);
      const delivered = sent.delivered || isNexusDeliveryConfirmed(event) || state?.state === "started" ||
        (state?.state === "completed" && !state.nativeQueued);
      const ended = turnEndRevision > sent.endRevision;
      if (failed || (ended && (delivered || !sent.behindTurn))) {
        this.ended.set(lane, sent.id);
        this.retire(lane);
        for (const listener of this.enders) listener(lane, failed ? "failed" : "answered");
      }
      else if (ended) this.set(lane, { ...sent, endRevision: turnEndRevision, behindTurn: false });
      else {
        const taken = sent.taken || delivered || state?.state === "queued" || state?.state === "claimed" || undefined;
        // An answer is work too, also from a program that reports no turn.
        const answered = delivered && !sent.busyUntil && [...rows.values()].some(row =>
          (row.role === "assistant" || row.role === "agent" || row.role === "tool") && typeof row.when === "number" && row.when >= sent.since);
        if (delivered !== sent.delivered || taken !== sent.taken || answered) {
          this.set(lane, { ...sent, delivered, taken, ...(answered && { busyUntil: Date.now() }) });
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
