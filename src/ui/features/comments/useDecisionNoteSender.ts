// "Send to <agent>" for a note on a decision (C40 decision host): what a person does in
// DecisionDiscussion when they type a comment and press Send, for a host with its own note box
// (the decision card's Approve / Discuss / Change). "just a parser:
// check how many are mentioned, send them all in nexus". The note is saved owner-led
// (`withOwnerLead`) on the decision's open thread (or a new one), then the panel's one send path
// (`sendComment` behind `appendTo`/`startThread`) resolves the owner (exact id) and every
// @mention from the delivery the host holds AT SEND, one ordinary Nexus send each, owner first.
// The result is Nexus's own answer per recipient; there is no Retry, binding or click fence.
import { useEffect, useMemo, useRef } from "react";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import type { CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { notLiveAgent, notOneLiveAgent } from "@/threads/recipients";
import { withOwnerLead } from "./CommentMentions";
import { ownerOf } from "./recipientDecision";
import {
  canSend,
  isLiveTarget,
  newEntryOwnerPolicy,
  ownerUnreachable,
  resolveCommentRecipients,
  type CommentSendOutcome,
} from "./sendComment";
import {
  useCommentThreads,
  type CommentNotice,
  type CommentSendIntent,
  type CommentWriteResult,
} from "./useCommentThreads";

export type DecisionNoteSenderInput = {
  decisionId: string;
  decisionRef: string;
  /** The project the host shows the decision in; a decision in another refuses with nothing written. */
  projectId: string | null;
  /** The host's `useProjectCommentDelivery({ projectId })`; null: notes are saved only. */
  delivery: CommentDelivery | null;
};

/** One recipient Nexus did not accept the note for, with Nexus's own words. */
export type DecisionNoteFailure = { label: string; error: string };
/** A name (or the owner) the note was not sent to because it is not one live agent at Send. */
export type DecisionNoteUnreachable = { label: string; role: "owner" | "mention"; reason: string };

export type DecisionNoteSendResult =
  /**
   * Saved, and handed to Nexus for everyone resolved at Send. Per recipient: `sentTo` (Nexus
   * accepted, owner first), `notSent` (Nexus's error text), `unreachable` (not a live agent).
   */
  | {
      ok: true;
      threadRef: string;
      sentTo: readonly string[];
      pending?: readonly string[];
      notSent: readonly DecisionNoteFailure[];
      unreachable: readonly DecisionNoteUnreachable[];
    }
  | { ok: false; message: string; saved: boolean };

export type DecisionNoteSender = {
  /** The decision's threads are read, so a note knows whether it opens a thread or appends. */
  ready: boolean;
  /** The owner (the decision's asking agent, or the manager on legacy decisions), when it is a live agent now; else null. */
  recipientLabel: string | null;
  /** Why notes are saved only or cannot be written now (store, delivery), else null. */
  note: string | null;
  /**
   * Who `text` would go to now, for the Send label only: the live delivery now, the owner first,
   * then its mentions. Never pins who the send goes to: Send resolves again from live data.
   */
  audience(text: string): DecisionNoteAudience;
  send(text: string): Promise<DecisionNoteSendResult>;
};

/** A preview of who a note goes to: labels (owner first) and the names that are not live agents. */
export type DecisionNoteAudience = {
  labels: readonly string[];
  unreachable: readonly string[];
};

function words(notice: CommentNotice): string {
  return notice.detail ? `${notice.message} ${notice.detail}` : notice.message;
}

/** `TH-<n>` from a comment's `TH-<n>#<m>`. */
function threadAliasOf(entryAlias: string): string {
  return entryAlias.replace(/#\d+$/, "");
}

/** Whether an outcome is "not a live agent" (said by Lens) rather than Nexus's answer. */
function unreachableOf(outcome: CommentSendOutcome): DecisionNoteUnreachable | null {
  if (outcome.ok || !outcome.error) return null;
  const said = [notLiveAgent(outcome.label), notOneLiveAgent(outcome.label), ownerUnreachable(outcome.label)];
  return said.includes(outcome.error) ? { label: outcome.label, role: outcome.role, reason: outcome.error } : null;
}

/** The per-recipient result of one send, from the outcomes `sendComment` returned. */
export function decisionNoteOutcome(threadRef: string, outcomes: readonly CommentSendOutcome[]) {
  const sentTo: string[] = [];
  const pending: string[] = [];
  const notSent: DecisionNoteFailure[] = [];
  const unreachable: DecisionNoteUnreachable[] = [];
  for (const outcome of outcomes) {
    if (outcome.ok) {
      sentTo.push(outcome.label);
      continue;
    }
    if (outcome.pending) {
      pending.push(outcome.label);
      continue;
    }
    const skipped = unreachableOf(outcome);
    if (skipped) unreachable.push(skipped);
    else notSent.push({ label: outcome.label, error: outcome.error ?? "Nexus did not send it." });
  }
  return { ok: true as const, threadRef, sentTo, notSent, unreachable, ...(pending.length ? { pending } : {}) };
}

export function useDecisionNoteSender({
  decisionId, decisionRef, projectId, delivery,
}: DecisionNoteSenderInput): DecisionNoteSender {
  const subject = useMemo<CommentSubjectInput>(
    () => ({ kind: "decision", decisionId, alias: decisionRef, projectId }),
    [decisionId, decisionRef, projectId],
  );
  return useSubjectNoteSender({ subject, name: decisionRef, projectId, delivery });
}

/** The same send for any subject people discuss: a decision, or a ticket. */
export function useSubjectNoteSender({ subject, name, projectId, delivery, threadId }: {
  subject: CommentSubjectInput;
  /** How the subject is called in what a refusal says. */
  name: string;
  projectId: string | null;
  delivery: CommentDelivery | null;
  /** The open thread that is answered; absent: the most recent open one. */
  threadId?: string;
}): DecisionNoteSender {
  const noun = subject.kind === "decision" ? "decision" : "ticket";
  const port = useRuntimeCommentsPort();
  const threads = useCommentThreads(port, subject);
  const { state, loadOlderThreads } = threads;
  // The most recent open thread (the panel's reply thread); an older page may hold it.
  const open = state.threads.find((entry) => entry.thread.state === "open" && (!threadId || entry.thread.id === threadId)) ?? null;
  const searching = !open && state.olderThreads !== null;
  useEffect(() => {
    if (searching && state.phase === "ready" && !state.loadingOlderThreads && !state.loadError && !state.storeUnavailable) {
      void loadOlderThreads();
    }
  }, [searching, state.phase, state.loadingOlderThreads, state.loadError, state.storeUnavailable, loadOlderThreads]);

  const ready = port !== null && state.phase === "ready" && !state.loadError && !state.storeUnavailable
    && !state.unavailable && !searching;
  const owner = ownerOf(delivery);
  const liveOwner = owner && isLiveTarget(owner) ? owner : null;
  const note = state.storeUnavailable?.reason
    ?? (state.unavailable ? `This ${noun} is no longer available.` : null)
    ?? (state.loadError ? words(state.loadError) : null)
    ?? (ready && !liveOwner ? delivery?.unavailableReason ?? null : null);

  // The host's delivery at the click (the latest render's value), never a copy from typing.
  const deliveryRef = useRef<CommentDelivery | null>(delivery);
  deliveryRef.current = delivery;
  const shownRef = useRef({ threads, ready, open, note, port, projectId, name, noun, kind: subject.kind });
  shownRef.current = { threads, ready, open, note, port, projectId, name, noun, kind: subject.kind };
  const sending = useRef(false);

  const audience = useMemo(() => (text: string): DecisionNoteAudience => {
    const now = resolveCommentRecipients(deliveryRef.current, text, undefined, newEntryOwnerPolicy(shownRef.current.kind));
    return {
      labels: now.recipients.map(({ target }) => target.label),
      unreachable: now.unreachable.map(({ name }) => name),
    };
  }, []);

  const send = useMemo(() => async (text: string): Promise<DecisionNoteSendResult> => {
    const shown = shownRef.current;
    if (!text.trim()) return { ok: false, saved: false, message: "Not saved: the note is empty." };
    if (!shown.ready) {
      return { ok: false, saved: false, message: shown.note ?? `Not sent: Lens is still reading this ${shown.noun}'s thread. Try again.` };
    }
    const thread = shown.open?.thread ?? null;
    // A subject's threads are in its own project.
    if (thread && shown.projectId && thread.projectId !== undefined && thread.projectId !== shown.projectId) {
      return { ok: false, saved: false, message: `Not saved: ${shown.name} belongs to another project.` };
    }
    if (sending.current) return { ok: false, saved: false, message: `A note on this ${shown.noun} is already being sent.` };
    sending.current = true;
    try {
      const current = deliveryRef.current;
      const tracked: { sent: Promise<CommentSendOutcome[]> | null } = { sent: null };
      const intent: CommentSendIntent | undefined = current && canSend(shown.port)
        ? {
            delivery: current,
            typed: text,
            onSent: (sent) => {
              tracked.sent = sent;
            },
          }
        : undefined;
      // The owner leads the saved text ("@manager …") when it is a live agent now.
      const lead = ownerOf(current);
      const body = intent && lead && resolveCommentRecipients(current, text, undefined, newEntryOwnerPolicy(shownRef.current.kind))
        .recipients.some(r => r.target === lead) ? withOwnerLead(text, lead) : text;
      let result: CommentWriteResult;
      if (thread) {
        result = await shown.threads.appendTo(thread.id, body, intent);
      } else {
        result = await shown.threads.startThread(body, intent);
      }
      if (!result.ok) return { ok: false, saved: false, message: words(result.error) };
      const alias = result.entry?.alias ?? null;
      const saved = alias ? `Saved as ${alias}.` : "Saved.";
      const threadRef = alias ? threadAliasOf(alias) : thread?.alias ?? "";
      const notSaying = (): DecisionNoteSendResult => {
        const reason = current?.unavailableReason ?? null;
        return { ok: false, saved: true, message: `${saved} Not sent to an agent${reason ? `: ${reason}` : " yet."}` };
      };
      if (!intent || !tracked.sent) return notSaying();
      const outcomes = await tracked.sent.catch((error: unknown): CommentSendOutcome[] | Error =>
        error instanceof Error ? error : new Error(String(error)));
      if (outcomes instanceof Error) {
        return { ok: false, saved: true, message: `${saved} Not sent: ${outcomes.message}` };
      }
      if (!outcomes.length) return notSaying();
      return decisionNoteOutcome(threadRef, outcomes);
    } finally {
      sending.current = false;
    }
  }, []);

  return { ready, recipientLabel: liveOwner?.label ?? null, note, audience, send };
}
