// "Send to <agent>" for a note on a decision (C40 decision host): exactly
// what a person does in DecisionDiscussion when they type a first comment and
// press Send to the default recipient, for a host with its own note box (the
// decision card's Approve / Discuss / Change). It runs on the panel's own
// owner (`useCommentThreads` for the decision subject) and its paths: the
// shared default rule (`defaultDecision`), `appendTo` or `startThread` with
// the click's authority, and the panel's send with every explicit-choice
// rule (the click's exact link id and identity on every new store write, the
// whole chosen set and membership proved before each registration and
// admission, the local-generation fence, expected links and membership
// checked in the store's transaction). Nothing here is a new rule.
import { useEffect, useMemo, useRef } from "react";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { defaultDecision, registeredOf } from "./recipientDecision";
import {
  canDeliver,
  sameRecipient,
  useCommentThreads,
  type CommentDeliverResult,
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

export type DecisionNoteSendResult =
  | { ok: true; threadRef: string }
  | { ok: false; message: string; saved: boolean };

export type DecisionNoteSender = {
  /**
   * The discussion, its membership and the delivery's defaults are read and
   * a default stands, so `recipientLabel` is known. While false, `send`
   * writes nothing (`note` says why when there is a reason).
   */
  ready: boolean;
  /** Who `send` delivers to ("Send to triage"); null when nobody (then it saves only). */
  recipientLabel: string | null;
  /**
   * An opaque key of who `send` delivers to AND whether it adds them to the
   * thread (the recipient's link, and send or add), for a caller to hold from
   * a click; null when nobody. Equal keys mean the same agent, told the same
   * way the click said ("Send to bravo" never becomes "Add bravo to thread and send").
   */
  recipientKey: string | null;
  /**
   * Sending also adds the recipient to the thread (the panel's "Add <name>
   * to thread and send"): the host's button must say so.
   */
  registers: boolean;
  /** Why there is no default to send to (several on the thread, an unreadable membership…), else null. */
  note: string | null;
  /**
   * `expected`: the recipient the person saw when they clicked. If who this
   * goes to is no longer that recipient, nothing is written or sent.
   */
  send(text: string, expected?: { recipientKey: string | null }): Promise<DecisionNoteSendResult>;
};

function words(notice: CommentNotice): string {
  return notice.detail ? `${notice.message} ${notice.detail}` : notice.message;
}

/**
 * Who is told and how, as the panel binds a pick (link, exact identity,
 * row): send or add, the default's link id, its exact identity, the thread it
 * goes to (none: a new one) and the registered row it goes through (none:
 * it is added). Opaque; NUL-separated.
 */
function recipientKeyOf(
  target: CommentDeliveryTarget | null,
  registers: boolean,
  threadId: string | null,
  rowId: string | null,
): string | null {
  if (!target) return null;
  const { projectId, kind, source, targetId } = target.recipient;
  return [registers ? "add" : "send", target.linkId, projectId, kind, source, targetId, threadId ?? "", rowId ?? ""]
    .join("\u0000");
}

/** `TH-<n>` from a comment's `TH-<n>#<m>`. */
function threadAliasOf(entryAlias: string): string {
  return entryAlias.replace(/#\d+$/, "");
}

export function useDecisionNoteSender({
  decisionId, decisionRef, projectId, delivery,
}: DecisionNoteSenderInput): DecisionNoteSender {
  const port = useRuntimeCommentsPort();
  const subject = useMemo<CommentSubjectInput>(
    () => ({ kind: "decision", decisionId, alias: decisionRef, projectId }),
    [decisionId, decisionRef, projectId],
  );
  const threads = useCommentThreads(port, subject);
  const { state, loadOlderThreads } = threads;
  // As the panel: sending needs the host's delivery and a port that admits.
  const usable = delivery && port && canDeliver(port) ? delivery : null;
  // The most recent open thread (the panel's reply thread); an older page may hold it.
  const open = state.threads.find((entry) => entry.thread.state === "open") ?? null;
  const searching = !open && state.olderThreads !== null;
  useEffect(() => {
    if (searching && state.phase === "ready" && !state.loadingOlderThreads && !state.loadError && !state.storeUnavailable) {
      void loadOlderThreads();
    }
  }, [searching, state.phase, state.loadingOlderThreads, state.loadError, state.storeUnavailable, loadOlderThreads]);

  const decision = defaultDecision(usable, open);
  const settled = port !== null && state.phase === "ready" && !state.loadError && !state.storeUnavailable
    && !state.unavailable && !searching;
  const ready = settled && decision.targets !== undefined;
  const target = ready ? decision.targets![0] ?? null : null;
  const registers = Boolean(target && decision.registers);
  // The rows registered recipients are sent through: the same map builds the key and the intent.
  const registered = usable ? registeredOf(usable.targets, open) : {};
  const recipientKey = recipientKeyOf(
    target, registers, open?.thread.id ?? null, target ? registered[target.linkId] ?? null : null,
  );
  const note = state.storeUnavailable?.reason
    ?? (state.unavailable ? "This decision is no longer available." : null)
    ?? (state.loadError ? words(state.loadError) : null)
    ?? (settled ? decision.note : null);

  // The host's CURRENT roster, read when the send checks it (as the panel's).
  const targetsRef = useRef<readonly CommentDeliveryTarget[]>(usable?.targets ?? []);
  targetsRef.current = usable?.targets ?? [];
  const roster = useMemo(() => ({
    linked: (candidate: CommentDeliveryTarget) => targetsRef.current.some((linked) =>
      linked.linkId === candidate.linkId && sameRecipient(linked.recipient, candidate.recipient)),
  }), []);

  // What the person sees now: a call captures it, as a click does.
  const shownRef = useRef({ threads, ready, target, recipientKey, registered, usable, delivery, open, note, projectId, decisionRef });
  shownRef.current = { threads, ready, target, recipientKey, registered, usable, delivery, open, note, projectId, decisionRef };
  const sending = useRef(false);

  const send = useMemo(() => async (
    text: string,
    expected?: { recipientKey: string | null },
  ): Promise<DecisionNoteSendResult> => {
    // One snapshot for the whole call: the key compared here is the target and
    // registration the intent below is built from. After this, the store
    // refuses a changed link or membership itself (expected links and membership).
    const shown = shownRef.current;
    if (!text.trim()) return { ok: false, saved: false, message: "Not saved: the note is empty." };
    if (expected && shown.recipientKey !== expected.recipientKey) {
      return { ok: false, saved: false, message: "Not sent: who this goes to changed after you clicked. Nothing was written." };
    }
    if (!shown.ready) {
      return { ok: false, saved: false, message: shown.note ?? "Not sent: Lens is still reading who this goes to. Try again." };
    }
    const thread = shown.open?.thread ?? null;
    // A decision's threads are in its own project, which never changes.
    if (thread && shown.projectId && thread.projectId !== undefined && thread.projectId !== shown.projectId) {
      return { ok: false, saved: false, message: `Not saved: ${shown.decisionRef} belongs to another project.` };
    }
    if (sending.current) return { ok: false, saved: false, message: "A note on this decision is already being sent." };
    sending.current = true;
    try {
      const tracked: { sent: Promise<CommentDeliverResult> | null } = { sent: null };
      // The intent the panel builds for that draft: registered rows go through their rows.
      const intent: CommentSendIntent | undefined = shown.target && shown.usable
        ? {
            targets: [shown.target],
            delivery: shown.usable,
            registered: shown.registered,
            ...roster,
            onSent: (sent) => {
              tracked.sent = sent;
            },
          }
        : undefined;
      let result: CommentWriteResult;
      if (thread) {
        result = await shown.threads.appendTo(thread.id, text, intent);
      } else {
        // The click's authority, taken before any await (as the panel's new thread).
        const click = shown.threads.captureClick();
        result = await shown.threads.startThread(text, intent, click);
      }
      if (!result.ok) return { ok: false, saved: false, message: words(result.error) };
      const alias = result.entry?.alias ?? null;
      const saved = alias ? `Saved as ${alias}.` : "Saved.";
      const threadRef = alias ? threadAliasOf(alias) : thread?.alias ?? "";
      if (!intent || !shown.target) {
        const reason = shown.delivery?.unavailableReason ?? null;
        return { ok: false, saved: true, message: `${saved} Not sent to an agent${reason ? `: ${reason}` : " yet."}` };
      }
      const outcome = tracked.sent ? await tracked.sent.catch((): null => null) : null;
      if (!outcome) return { ok: false, saved: true, message: `${saved} Not sent to ${shown.target.label}.` };
      if (outcome.ok) return { ok: true, threadRef };
      return {
        ok: false, saved: true,
        message: `${saved} Not sent to ${shown.target.label}: ${outcome.error.detail || outcome.error.message}`,
      };
    } finally {
      sending.current = false;
    }
  }, [roster]);

  return { ready, recipientLabel: target?.label ?? null, recipientKey, registers, note, send };
}
