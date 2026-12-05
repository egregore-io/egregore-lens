import { useEffect, useMemo, useState } from "react";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { CommentExpectedMembershipView, CommentRecipientView, CommentsPort } from "@/ports/comments/CommentsPort";
import type { ReviewMark } from "@/runtime/types/reviews";
import { sameRecipient } from "@/ui/features/comments/useCommentThreads";

type Audience = { rows: readonly CommentRecipientView[] | null; error?: string };

const NOT_CONNECTED = "This note’s linked recipient is unavailable.";

export async function readReviewMarkRecipients(port: CommentsPort, threadId: string) {
  return port.listRecipientContext
    ? (await port.listRecipientContext(threadId)).recipients
    : port.listRecipients(threadId);
}

export type ReviewMarkAudienceProof = {
  recipientId: string | null;
  membership: CommentExpectedMembershipView;
};

export function reviewMarkAudienceProof(rows: readonly CommentRecipientView[], target: CommentDeliveryTarget): ReviewMarkAudienceProof {
  const active = rows.filter((row) => !row.removed);
  return {
    recipientId: active.find((row) => sameRecipient(row, target.recipient))?.id ?? null,
    membership: {
      active: active.map((row) => row.id),
      removed: rows.filter((row) => row.removed).map((row) => row.id),
    },
  };
}

/** Keep reads keyed to the exact stored project's mark, never the selected workspace. */
export function useReviewMarkAudience(port: CommentsPort | null, mark: ReviewMark | null): Audience {
  const id = mark?.thread.id;
  const projectId = mark?.thread.project_id;
  const visit = useMemo(() => ({ port, id, projectId }), [port, id, projectId]);
  const [state, setState] = useState<(Audience & { visit: typeof visit }) | null>(null);
  useEffect(() => {
    if (!port || !id || !projectId) return;
    let retired = false;
    let revision = 0;
    const read = async () => {
      const request = ++revision;
      try {
        const rows = await readReviewMarkRecipients(port, id);
        if (!retired && request === revision) setState({ visit, rows });
      } catch {
        if (!retired && request === revision) {
          setState({ visit, rows: null, error: "Could not verify this note’s linked recipients." });
        }
      }
    };
    void read();
    const stop = port.subscribe(({ threadId, change }) => {
      if (threadId === id && (change === "recipient_added" || change === "recipient_removed")) void read();
    });
    return () => { retired = true; stop(); };
  }, [id, port, projectId, visit]);
  return state?.visit === visit ? state : { rows: null };
}

/** A new reply keeps the existing audience. A saved retry keeps its own frozen entry. */
export function storedReviewMarkRoute(
  mark: ReviewMark,
  audience: Audience,
  delivery: CommentDelivery | null,
  intent: "reply" | "saved-note",
  chosenLinkId?: string,
): { targets: readonly CommentDeliveryTarget[]; target: CommentDeliveryTarget | null; reason?: string } {
  const blocked = (reason: string) => ({ targets: [], target: null, reason });
  const projectId = mark.thread.project_id;
  if (!projectId || !delivery) return blocked(NOT_CONNECTED);
  if (audience.error) return blocked(audience.error);
  if (delivery.loading || !audience.rows) return blocked("Loading this note’s linked recipients…");

  const current = delivery.targets.filter((target) => !target.direct && target.recipient.projectId === projectId);
  const localNotes = mark.entries.filter((entry) => entry.author.type === "user" &&
    (entry.kind === "note" || entry.kind === "ask"));
  const latest = localNotes.at(-1);
  const frozen = localNotes.reverse().find((entry) => entry.recipients.length > 0);
  const active = audience.rows.filter((row) => !row.removed && row.projectId === projectId);

  if (frozen) {
    const snapshot = frozen.recipients[0];
    // These review surfaces dispatch one exact recipient per note. Do not
    // silently narrow a historical multi-recipient audience to one agent.
    if (frozen.recipients.length !== 1 || !snapshot.thread_recipient_id) {
      return blocked("This note has no single linked recipient to reuse.");
    }
    const saved = snapshot.recipient;
    const identity = { projectId: saved.project_id, kind: saved.kind, source: saved.source, targetId: saved.target_id };
    const matches = current.filter((target) => sameRecipient(target.recipient, identity) &&
      (!snapshot.link_id || target.linkId === snapshot.link_id));
    const isFrozenRetry = intent === "saved-note" && frozen === latest;
    const stillRegistered = active.some((row) => row.id === snapshot.thread_recipient_id && sameRecipient(row, identity));
    if (matches.length !== 1 || (!isFrozenRetry && !stillRegistered)) return blocked(NOT_CONNECTED);
    return { targets: matches, target: matches[0] };
  }

  const targets = audience.rows.length === 0
    ? current
    : current.filter((target) => active.some((row) => sameRecipient(row, target.recipient)));
  if (!targets.length) return blocked(NOT_CONNECTED);
  const selected = chosenLinkId !== undefined
    ? targets.find((target) => target.linkId === chosenLinkId)
    : active.length === 1 && targets.length === 1 ? targets[0] : undefined;
  return { targets, target: selected ?? null, ...(selected ? {} : { reason: "Choose a linked recipient for this note." }) };
}
