// Per-file synthetic ownership state, exact owner-target resolution, and batch
// comment routing (T-660).
//
// Ownership lives exclusively in Lens's own store (plus read-only legacy
// .mockup-owner fallback) and never writes to any file on disk. When a stored
// owner carries an exact recipient identity, resolution fails closed on missing
// targets rather than retargeting to a namesake. Unsent comments are enumerated
// across ALL open entries via `port.listFileUnsent`.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CommentDelivery,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentFileOwnershipView,
  CommentFileOwnerView,
  CommentsPort,
} from "@/ports/comments/CommentsPort";
import {
  partitionUnsentFileComments,
  sendFileCommentsBatch,
  unsentFileComments,
  type FileBatchSendResult,
  type UnsentFileComment,
} from "./batchSendFileComments";
import type { FileCommentMark } from "./useFileComments";
import { canDeliver, sameRecipient } from "./useCommentThreads";

export const HUMAN_OWNER_DEFAULT: CommentFileOwnerView = {
  kind: "human",
  id: "earl",
  label: "Earl",
  recipient: null,
};

/**
 * Resolve an agent file owner against the active project's linked targets.
 * - Persisted exact recipient identity: MUST match that exact recipient; fails
 *   closed (`null`) if retired/unlinked rather than guessing a namesake.
 * - Unbound handle-only record (e.g. legacy `.mockup-owner`): matches only a
 *   unique ID or unique label within the active project's linked targets.
 */
export function resolveOwnerTarget(
  owner: CommentFileOwnerView | null,
  targets: readonly CommentDeliveryTarget[],
): CommentDeliveryTarget | null {
  if (!owner || owner.kind !== "agent") return null;
  if (owner.recipient) {
    return targets.find((target) => sameRecipient(target.recipient, owner.recipient!)) ?? null;
  }
  const needle = owner.id.replace(/^@/, "").trim().toLowerCase();
  if (!needle) return null;
  const byId = targets.filter((target) => target.recipient.targetId.toLowerCase() === needle);
  if (byId.length === 1) return byId[0];
  const byLabel = targets.filter(
    (target) => target.label.replace(/^@/, "").trim().toLowerCase() === needle,
  );
  if (byLabel.length === 1) return byLabel[0];
  return null;
}

export function formatOwnerDisplay(owner: CommentFileOwnerView | null): string {
  if (!owner) return "Unassigned";
  if (owner.kind === "human") return owner.label || "Earl";
  const clean = (owner.label || owner.id).replace(/^@/, "").trim();
  return clean ? `@${clean}` : "Unassigned";
}

export type FileOwnershipController = {
  path: string | null;
  ownership: CommentFileOwnershipView | null;
  loading: boolean;
  saving: boolean;
  error: string | null;
  /** Resolved live linked target for an agent owner, or null when human/unassigned/not found. */
  ownerTarget: CommentDeliveryTarget | null;
  /** Project manager fallback target when linked in the active project. */
  pmTarget: CommentDeliveryTarget | null;
  /** All open, unsent local user comments on this file (including earlier drafts on multi-entry threads). */
  unsent: readonly UnsentFileComment[];
  /** Fresh unadmitted drafts eligible for a new batch send. */
  freshCount: number;
  /** Already-frozen same-owner attempts (existing batch or individual claim) awaiting retry. */
  retryCount: number;
  /** Already-frozen attempts started for a different agent. */
  otherOwnerCount: number;
  /** Number of comments already sent in the latest batch round (cleared when new drafts appear or file changes). */
  lastBatchSent: { count: number; ownerLabel: string; humanLocal: boolean; entryIds: readonly string[] } | null;
  batchSending: boolean;
  batchError: string | null;
  /** Delivery wrapper whose default recipient follows the file owner (never auto-pings on Owner/unassigned/missing). */
  ownerDelivery: CommentDelivery | null;
  setOwner: (owner: CommentFileOwnerView | null) => Promise<boolean>;
  assignPm: () => Promise<boolean>;
  sendBatch: () => Promise<FileBatchSendResult | null>;
  saveLocalForHuman: () => void;
};

type Visit = { readonly port: CommentsPort | null; readonly path: string | null };

export function useFileOwnership({
  port,
  path,
  marks,
  delivery,
  onCommentsUpdated,
}: {
  port: CommentsPort | null;
  path: string | null;
  marks: readonly FileCommentMark[];
  delivery: CommentDelivery | null;
  onCommentsUpdated?: () => void;
}): FileOwnershipController {
  const visit = useMemo<Visit>(() => ({ port, path }), [port, path]);
  const live = useRef<Visit | null>(null);
  const ownerSeq = useRef(0);
  const unsentSeq = useRef(0);
  const [state, setState] = useState<{
    visit: Visit | null;
    ownership: CommentFileOwnershipView | null;
    loading: boolean;
    saving: boolean;
    error: string | null;
    listedUnsent: readonly UnsentFileComment[] | null;
    batchSending: boolean;
    batchError: string | null;
    lastBatchSent: { count: number; ownerLabel: string; humanLocal: boolean; entryIds: readonly string[] } | null;
  }>({
    visit: null,
    ownership: null,
    loading: false,
    saving: false,
    error: null,
    listedUnsent: null,
    batchSending: false,
    batchError: null,
    lastBatchSent: null,
  });

  const own = state.visit === visit
    ? state
    : {
        visit,
        ownership: null,
        loading: Boolean(port && path && typeof port.getFileOwner === "function"),
        saving: false,
        error: null,
        listedUnsent: null,
        batchSending: false,
        batchError: null,
        lastBatchSent: null,
      };

  const publish = useCallback(
    (ownerVisit: Visit, update: (current: typeof state) => typeof state) => {
      if (live.current !== ownerVisit) return;
      setState((current) =>
        update(
          current.visit === ownerVisit
            ? current
            : {
                visit: ownerVisit,
                ownership: null,
                loading: false,
                saving: false,
                error: null,
                listedUnsent: null,
                batchSending: false,
                batchError: null,
                lastBatchSent: null,
              },
        ),
      );
    },
    [],
  );

  const readOwner = useCallback(
    async (ownerVisit: Visit) => {
      const { port: reader, path: shown } = ownerVisit;
      if (live.current !== ownerVisit || !reader || !shown || typeof reader.getFileOwner !== "function") {
        return;
      }
      const mine = ++ownerSeq.current;
      publish(ownerVisit, (current) => ({ ...current, loading: true }));
      try {
        const result = await reader.getFileOwner(shown);
        if (live.current !== ownerVisit || mine !== ownerSeq.current) return;
        publish(ownerVisit, (current) => ({
          ...current,
          ownership: result,
          loading: false,
          error: null,
        }));
      } catch (err) {
        if (live.current !== ownerVisit || mine !== ownerSeq.current) return;
        publish(ownerVisit, (current) => ({
          ...current,
          loading: false,
          error: err instanceof Error ? err.message : "Could not read file owner.",
        }));
      }
    },
    [publish],
  );

  const readUnsent = useCallback(
    async (ownerVisit: Visit) => {
      const { port: reader, path: shown } = ownerVisit;
      if (live.current !== ownerVisit || !reader || !shown || typeof reader.listFileUnsent !== "function") {
        return;
      }
      const mine = ++unsentSeq.current;
      try {
        const items = await reader.listFileUnsent(shown);
        if (live.current !== ownerVisit || mine !== unsentSeq.current) return;
        publish(ownerVisit, (current) => ({ ...current, listedUnsent: items }));
      } catch {
        // Keep previous list on transient read failure; marks fallback stays usable.
      }
    },
    [publish],
  );

  useEffect(() => {
    live.current = visit;
    if (!visit.port || !visit.path) {
      return () => {
        if (live.current === visit) live.current = null;
      };
    }
    if (typeof visit.port.getFileOwner === "function") {
      void readOwner(visit);
    }
    if (typeof visit.port.listFileUnsent === "function") {
      void readUnsent(visit);
    }
    let unsubscribe: () => void = () => undefined;
    try {
      unsubscribe = visit.port.subscribe((change) => {
        const mine =
          change.subjectKind === null ||
          (change.subjectKind === "file" && change.subjectKey === visit.path);
        if (!mine) return;
        if (change.change === "file_owner_changed") {
          void readOwner(visit);
          return;
        }
        if (typeof visit.port?.listFileUnsent === "function") {
          void readUnsent(visit);
        }
      });
    } catch {
      // Best-effort subscription; explicit writes still update local state directly.
    }
    return () => {
      if (live.current === visit) live.current = null;
      try {
        unsubscribe();
      } catch {
        // Ignore cleanup errors.
      }
    };
  }, [readOwner, readUnsent, visit]);

  // Refresh full unsent list whenever margin marks update (covers local appends/closes).
  useEffect(() => {
    if (!visit.port || !visit.path || typeof visit.port.listFileUnsent !== "function") return;
    void readUnsent(visit);
  }, [marks, readUnsent, visit]);

  const owner = own.ownership?.owner ?? null;
  const targets = delivery?.targets ?? [];
  const ownerTarget = useMemo(() => resolveOwnerTarget(owner, targets), [owner, targets]);
  const pmTarget = useMemo(
    () =>
      delivery?.projectManagerLinkId
        ? targets.find((target) => target.linkId === delivery.projectManagerLinkId) ?? null
        : null,
    [delivery?.projectManagerLinkId, targets],
  );

  const fallbackUnsent = useMemo(() => unsentFileComments(marks), [marks]);
  const unsent = own.listedUnsent ?? fallbackUnsent;
  const unsentPartition = useMemo(
    () => partitionUnsentFileComments(unsent, ownerTarget),
    [ownerTarget, unsent],
  );

  // Clear "sent" banner only when a genuinely new unsent draft appears (not
  // before the post-send refresh finishes, and not for local Owner saves).
  useEffect(() => {
    if (own.lastBatchSent === null) return;
    const hasNewDraft = unsent.some((item) => !own.lastBatchSent!.entryIds.includes(item.entry.id));
    if (hasNewDraft) {
      publish(visit, (current) => ({ ...current, lastBatchSent: null }));
    }
  }, [own.lastBatchSent, publish, unsent, visit]);

  // Wrap CommentDelivery so individual composers in FileCommentPanel default
  // ONLY to the file's resolved agent owner once ownership is known. While the
  // owner read is pending or failed, or when settled as Owner / Unassigned /
  // unlinked, automatic routing stays disabled so a new thread never defaults
  // to the PM; ambient PM/assignee defaults are also cleared when an exact
  // agent owner is known so removing that owner from a thread cannot fall back
  // to the PM or assignee.
  const ownerDelivery = useMemo<CommentDelivery | null>(() => {
    if (!delivery) return null;
    if (own.ownership !== null && ownerTarget) {
      return {
        ...delivery,
        askerLinkId: ownerTarget.linkId,
        projectManagerLinkId: null,
        assigneeLinkId: null,
      };
    }
    return {
      ...delivery,
      askerLinkId: null,
      projectManagerLinkId: null,
      assigneeLinkId: null,
    };
  }, [delivery, own.ownership, ownerTarget]);

  const setOwner = useCallback(
    async (nextOwner: CommentFileOwnerView | null): Promise<boolean> => {
      const { port: writer, path: shown } = visit;
      if (!writer || !shown || typeof writer.setFileOwner !== "function") return false;
      publish(visit, (current) => ({ ...current, saving: true, error: null, batchError: null }));
      try {
        const result = await writer.setFileOwner(shown, nextOwner);
        publish(visit, (current) => ({
          ...current,
          ownership: result,
          saving: false,
          error: null,
          lastBatchSent: null,
        }));
        return true;
      } catch (err) {
        publish(visit, (current) => ({
          ...current,
          saving: false,
          error: err instanceof Error ? err.message : "Could not update file owner.",
        }));
        return false;
      }
    },
    [publish, visit],
  );

  const assignPm = useCallback(async (): Promise<boolean> => {
    if (!pmTarget) return false;
    return setOwner({
      kind: "agent",
      id: pmTarget.label.replace(/^@/, "").trim() || pmTarget.recipient.targetId,
      label: pmTarget.label,
      recipient: pmTarget.recipient,
    });
  }, [pmTarget, setOwner]);

  const saveLocalForHuman = useCallback(() => {
    const count = unsent.length;
    if (count === 0) return;
    publish(visit, (current) => ({
      ...current,
      batchError: null,
      lastBatchSent: {
        count,
        ownerLabel: owner?.label || "Earl",
        humanLocal: true,
        entryIds: unsent.map((item) => item.entry.id),
      },
    }));
  }, [owner?.label, publish, unsent, visit]);

  const batchSendingRef = useRef(false);
  const sendBatch = useCallback(async (): Promise<FileBatchSendResult | null> => {
    const { port: sender, path: shown } = visit;
    if (!sender || !shown || !delivery || !ownerTarget || !canDeliver(sender)) {
      return null;
    }
    if (batchSendingRef.current || own.batchSending) return null;
    batchSendingRef.current = true;
    publish(visit, (current) => ({ ...current, batchSending: true, batchError: null }));
    try {
      const pending =
        typeof sender.listFileUnsent === "function"
          ? await sender.listFileUnsent(shown)
          : unsentFileComments(marks);
      if (!pending.length) {
        publish(visit, (current) => ({ ...current, batchSending: false }));
        return null;
      }
      const result = await sendFileCommentsBatch({
        path: shown,
        items: pending,
        port: sender,
        delivery,
        target: ownerTarget,
      });
      publish(visit, (current) => ({
        ...current,
        batchSending: false,
        batchError: result.error,
        lastBatchSent:
          result.status === "accepted" && result.sentCount > 0
            ? {
                count: result.sentCount,
                ownerLabel: formatOwnerDisplay(owner),
                humanLocal: false,
                entryIds: pending.map((item) => item.entry.id),
              }
            : current.lastBatchSent,
      }));
      if (typeof sender.listFileUnsent === "function") {
        void readUnsent(visit);
      }
      onCommentsUpdated?.();
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not send comments.";
      publish(visit, (current) => ({
        ...current,
        batchSending: false,
        batchError: message,
      }));
      return {
        status: "refused",
        sentCount: 0,
        admittedCount: 0,
        error: message,
        skippedMismatchedAliases: [],
      };
    } finally {
      batchSendingRef.current = false;
    }
  }, [delivery, marks, onCommentsUpdated, own.batchSending, owner, ownerTarget, publish, readUnsent, visit]);

  return {
    path,
    ownership: own.ownership,
    loading: own.loading,
    saving: own.saving,
    error: own.error,
    ownerTarget,
    pmTarget,
    unsent,
    freshCount: unsentPartition.freshItems.length,
    retryCount: unsentPartition.frozenSameOwner.length,
    otherOwnerCount: unsentPartition.mismatchedItems.length,
    lastBatchSent: own.lastBatchSent,
    batchSending: own.batchSending,
    batchError: own.batchError,
    ownerDelivery,
    setOwner,
    assignPm,
    sendBatch,
    saveLocalForHuman,
  };
}
