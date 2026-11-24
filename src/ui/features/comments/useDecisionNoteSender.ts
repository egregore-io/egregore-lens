// "Send to <agent>" for a note on a decision (C40 decision host): exactly
// what a person does in DecisionDiscussion when they type a first comment and
// press Send to the default recipient, for a host that has its own note box
// (the decision card's Approve / Discuss / Change). It reuses the panel's
// code paths: the same default-recipient rule, open and append through the
// comments port, and the same delivery (`runDelivery`: explicit recipient,
// frozen admission, provider send, receipt). Nothing here is a new rule.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentRecipientView,
  CommentSubjectInput,
  CommentThreadView,
  CommentsPort,
} from "@/ports/comments/CommentsPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import {
  appendFailureNotice,
  canDeliver,
  contained,
  defaultRecipients,
  failure,
  openFailureNotice,
  runDelivery,
  type CommentNotice,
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
   * The decision's discussion and the delivery's defaults have been read, so
   * `recipientLabel` is known. While false, `send` writes nothing.
   */
  ready: boolean;
  /** Who `send` delivers to ("Send to trisha"); null when nobody (then it saves only). */
  recipientLabel: string | null;
  send(text: string): Promise<DecisionNoteSendResult>;
};

/** The decision's most recent open thread and its active recipients. */
type Basis = { thread: CommentThreadView | null; recipients: CommentRecipientView[] };

const THREAD_PAGE = 50;

function decisionSubject(decisionId: string, decisionRef: string, projectId: string | null): CommentSubjectInput {
  return { kind: "decision", decisionId, alias: decisionRef, projectId };
}

/** Read now: the newest open thread (paging past closed ones) and who it is addressed to. */
async function readBasis(port: CommentsPort, subject: CommentSubjectInput): Promise<Basis> {
  let before: number | undefined;
  for (;;) {
    const page = await contained(() =>
      port.listThreads(subject, { entryLimit: 1, threadLimit: THREAD_PAGE, olderThan: before }));
    const open = page.threads.find(({ thread }) => thread.state === "open");
    if (open) {
      const recipients = await contained(() => port.listRecipients(open.thread.id));
      return { thread: open.thread, recipients: recipients.filter((recipient) => !recipient.removed) };
    }
    const next = page.olderThreads;
    if (next === null) return { thread: null, recipients: [] };
    if (!Number.isSafeInteger(next) || next < 1 || (before !== undefined && next >= before)) {
      throw new Error("Invalid comment thread page cursor.");
    }
    before = next;
  }
}

/** The panel's default for a draft on that thread (or a new one): one target, none, or not known yet. */
function defaultTarget(delivery: CommentDelivery | null, basis: Basis): CommentDeliveryTarget | null | undefined {
  const chosen = defaultRecipients(
    delivery,
    basis.thread ? { recipients: basis.recipients, recipientsLoaded: true } : null,
  );
  return chosen === undefined ? undefined : chosen[0] ?? null;
}

function words(notice: CommentNotice): string {
  return notice.detail ? `${notice.message} ${notice.detail}` : notice.message;
}

/**
 * Send a note on a decision to its default recipient, as the Discuss panel's
 * first comment and Send would. Every `send` captures the decision, project
 * and the recipient shown at that moment, reads the discussion again, and
 * refuses with nothing written when that recipient is no longer the default
 * (no send on stale evidence); the backend re-checks the decision and its
 * project inside the open's transaction.
 */
export function useDecisionNoteSender({
  decisionId, decisionRef, projectId, delivery,
}: DecisionNoteSenderInput): DecisionNoteSender {
  const port = useRuntimeCommentsPort();
  const owner = useMemo(() => ({ port, decisionId, decisionRef, projectId }), [port, decisionId, decisionRef, projectId]);
  // undefined: reading; null: the read failed (never taken as "no threads").
  const [read, setRead] = useState<{ owner: typeof owner; basis: Basis | null }>();
  const refreshRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    const current = owner.port;
    if (!current) return;
    const subject = decisionSubject(owner.decisionId, owner.decisionRef, owner.projectId);
    let active = true;
    let latest = 0;
    const refresh = async () => {
      const sequence = ++latest;
      let basis: Basis | null;
      try {
        basis = await readBasis(current, subject);
      } catch {
        basis = null;
      }
      if (active && sequence === latest) setRead({ owner, basis });
    };
    refreshRef.current = () => void refresh();
    let unsubscribe: (() => void) | undefined;
    try {
      // Recipient changes move the default too; only this decision's changes count.
      unsubscribe = current.subscribe(({ subjectKind, subjectKey }) => {
        if (!active || (subjectKind && subjectKind !== "decision") || (subjectKey && subjectKey !== owner.decisionId)) return;
        void refresh();
      });
    } catch {
      // A disconnected event stream can still have a readable snapshot.
    }
    void refresh();
    return () => {
      active = false;
      refreshRef.current = () => undefined;
      try {
        unsubscribe?.();
      } catch {
        // A failing unsubscribe never affects the host.
      }
    };
  }, [owner]);

  const basis = read?.owner === owner ? read.basis : undefined;
  // A port that cannot admit and record receipts cannot send: notes are saved only.
  const usable = delivery && port && canDeliver(port) ? delivery : null;
  const target = basis ? defaultTarget(usable, basis) : undefined;
  const ready = Boolean(port) && target !== undefined;
  const recipientLabel = target ? target.label : null;

  const shownRef = useRef({ owner, ready, target, delivery: usable });
  shownRef.current = { owner, ready, target, delivery: usable };
  const sending = useRef(false);

  const send = useCallback(async (text: string): Promise<DecisionNoteSendResult> => {
    // Everything is captured now: the decision, its shown project and recipient.
    const shown = shownRef.current;
    const current = shown.owner.port;
    if (!current) return { ok: false, saved: false, message: "Comments are not available in this window." };
    if (!text.trim()) return { ok: false, saved: false, message: "Not saved: the note is empty." };
    if (!shown.ready || shown.target === undefined) {
      return { ok: false, saved: false, message: "Not sent: Lens is still reading who this goes to. Try again." };
    }
    if (sending.current) return { ok: false, saved: false, message: "A note on this decision is already being sent." };
    sending.current = true;
    try {
      const subject = decisionSubject(shown.owner.decisionId, shown.owner.decisionRef, shown.owner.projectId);
      let basis: Basis;
      try {
        basis = await readBasis(current, subject);
      } catch (error) {
        return {
          ok: false, saved: false,
          message: words({ message: "Not sent: Lens could not read this decision's discussion.", detail: failure(error).message || null }),
        };
      }
      const target = defaultTarget(shown.delivery, basis);
      if (target === undefined || (target?.linkId ?? null) !== (shown.target?.linkId ?? null)) {
        return {
          ok: false, saved: false,
          message: "Not sent: who this goes to has changed. Check the recipient and send again.",
        };
      }
      let thread = basis.thread;
      if (!thread) {
        try {
          thread = await contained(() => current.openThread(subject));
        } catch (error) {
          return { ok: false, saved: false, message: words(openFailureNotice(failure(error))) };
        }
      }
      const threadId = thread.id;
      let entry;
      try {
        entry = await contained(() => current.appendComment(threadId, text));
      } catch (error) {
        return { ok: false, saved: false, message: words(appendFailureNotice(failure(error))) };
      }
      if (!target || !shown.delivery || !canDeliver(current)) {
        const reason = shown.delivery?.unavailableReason;
        return {
          ok: false, saved: true,
          message: `Saved as ${entry.alias}. Not sent to an agent${reason ? `: ${reason}` : " yet."}`,
        };
      }
      const run = await runDelivery(current, threadId, entry.id, { kind: "target", target }, shown.delivery, {
        // A new comment has no earlier admission.
        frozen: () => [],
        identityOf: () => null,
        wrote: () => undefined,
        refused: () => undefined,
      });
      if (run.result.ok) return { ok: true, threadRef: thread.alias };
      const { error } = run.result;
      return {
        ok: false, saved: true,
        message: `Saved as ${entry.alias}. Not sent to ${target.label}: ${error.detail || error.message}`,
      };
    } finally {
      sending.current = false;
      refreshRef.current();
    }
  }, []);

  return { ready, recipientLabel, send };
}
