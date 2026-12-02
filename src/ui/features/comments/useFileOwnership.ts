// Per-file ownership state, owner-target resolution, and batch comment routing (T-660).
//
// Everything belongs to one visit (port + path): stale reads from an earlier
// file are ignored, changing a Markdown file's owner syncs YAML front matter
// and refreshes the viewer, and batch send delivers all unsent file comments
// in one Nexus notification with per-thread admission & receipts.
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
  sendFileCommentsBatch,
  unsentFileComments,
  type FileBatchSendResult,
  type UnsentFileComment,
} from "./batchSendFileComments";
import type { FileCommentMark } from "./useFileComments";
import { canDeliver, sameRecipient } from "./useCommentThreads";

export const HUMAN_OWNER_EARL: CommentFileOwnerView = {
  kind: "human",
  id: "earl",
  label: "Earl",
  recipient: null,
};

export function resolveOwnerTarget(
  owner: CommentFileOwnerView | null,
  targets: readonly CommentDeliveryTarget[],
): CommentDeliveryTarget | null {
  if (!owner || owner.kind !== "agent") return null;
  if (owner.recipient) {
    const exact = targets.find((target) => sameRecipient(target.recipient, owner.recipient!));
    if (exact) return exact;
  }
  const needle = owner.id.replace(/^@/, "").trim().toLowerCase();
  if (!needle) return null;
  const byId = targets.filter((target) => target.recipient.targetId.toLowerCase() === needle);
  if (byId.length === 1) return byId[0];
  const byLabel = targets.filter((target) => target.label.replace(/^@/, "").trim().toLowerCase() === needle);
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
  /** Resolved live linked target for an agent owner, or null when human/unassigned/unlinked. */
  ownerTarget: CommentDeliveryTarget | null;
  /** Project manager fallback target when linked in the active project. */
  pmTarget: CommentDeliveryTarget | null;
  /** All open, unsent local user comments on this file. */
  unsent: readonly UnsentFileComment[];
  /** Number of comments already sent in the latest batch round (cleared when new drafts appear or file changes). */
  lastBatchSent: { count: number; ownerLabel: string; humanLocal: boolean; entryIds: readonly string[] } | null;
  batchSending: boolean;
  batchError: string | null;
  /** Delivery wrapper whose default recipient follows the file owner (human/unassigned -> no auto-ping). */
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
  contentHash,
  marks,
  delivery,
  onFrontmatterSaved,
  onCommentsUpdated,
}: {
  port: CommentsPort | null;
  path: string | null;
  contentHash?: string | null;
  marks: readonly FileCommentMark[];
  delivery: CommentDelivery | null;
  onFrontmatterSaved?: () => void;
  onCommentsUpdated?: () => void;
}): FileOwnershipController {
  const visit = useMemo<Visit>(() => ({ port, path }), [port, path]);
  const live = useRef<Visit | null>(null);
  const seq = useRef(0);
  const [state, setState] = useState<{
    visit: Visit | null;
    ownership: CommentFileOwnershipView | null;
    loading: boolean;
    saving: boolean;
    error: string | null;
    batchSending: boolean;
    batchError: string | null;
    lastBatchSent: { count: number; ownerLabel: string; humanLocal: boolean; entryIds: readonly string[] } | null;
  }>({
    visit: null,
    ownership: null,
    loading: false,
    saving: false,
    error: null,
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
      const mine = ++seq.current;
      publish(ownerVisit, (current) => ({ ...current, loading: true }));
      try {
        const result = await reader.getFileOwner(shown);
        if (live.current !== ownerVisit || mine !== seq.current) return;
        publish(ownerVisit, (current) => ({
          ...current,
          ownership: result,
          loading: false,
          error: null,
        }));
      } catch (err) {
        if (live.current !== ownerVisit || mine !== seq.current) return;
        publish(ownerVisit, (current) => ({
          ...current,
          loading: false,
          error: err instanceof Error ? err.message : "Could not read file owner.",
        }));
      }
    },
    [publish],
  );

  useEffect(() => {
    live.current = visit;
    if (!visit.port || !visit.path || typeof visit.port.getFileOwner !== "function") {
      return () => {
        if (live.current === visit) live.current = null;
      };
    }
    void readOwner(visit);
    let unsubscribe: () => void = () => undefined;
    try {
      unsubscribe = visit.port.subscribe((change) => {
        const mine =
          change.subjectKind === null ||
          (change.subjectKind === "file" && change.subjectKey === visit.path);
        if (!mine) return;
        if (change.change === "file_owner_changed" || change.change === "file_changed") {
          void readOwner(visit);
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
  }, [readOwner, visit]);

  // Re-read front-matter owner when the displayed Markdown file's hash changes on disk.
  const prevHash = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!visit.port || !visit.path) return;
    if (prevHash.current !== undefined && contentHash && prevHash.current !== contentHash) {
      if (own.ownership?.storageKind === "frontmatter" && own.ownership.contentHash !== contentHash) {
        void readOwner(visit);
      }
    }
    prevHash.current = contentHash;
  }, [contentHash, own.ownership?.contentHash, own.ownership?.storageKind, readOwner, visit]);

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

  const unsent = useMemo(() => unsentFileComments(marks), [marks]);

  // Clear "sent" banner only when a genuinely new unsent draft appears (not
  // before the post-send marks refresh finishes, and not for local Earl saves).
  useEffect(() => {
    if (own.lastBatchSent === null) return;
    const hasNewDraft = unsent.some((item) => !own.lastBatchSent!.entryIds.includes(item.entry.id));
    if (hasNewDraft) {
      publish(visit, (current) => ({ ...current, lastBatchSent: null }));
    }
  }, [own.lastBatchSent, publish, unsent, visit]);

  // Wrap CommentDelivery so individual composers in FileCommentPanel default to
  // the file's agent owner (and never auto-ping an agent when owner is Earl or
  // explicitly unassigned).
  const ownerDelivery = useMemo<CommentDelivery | null>(() => {
    if (!delivery) return null;
    if (ownerTarget) {
      return { ...delivery, askerLinkId: ownerTarget.linkId };
    }
    if (owner?.kind === "human") {
      return {
        ...delivery,
        askerLinkId: null,
        projectManagerLinkId: null,
        assigneeLinkId: null,
      };
    }
    return delivery;
  }, [delivery, owner?.kind, ownerTarget]);

  const setOwner = useCallback(
    async (nextOwner: CommentFileOwnerView | null): Promise<boolean> => {
      const { port: writer, path: shown } = visit;
      if (!writer || !shown || typeof writer.setFileOwner !== "function") return false;
      publish(visit, (current) => ({ ...current, saving: true, error: null, batchError: null }));
      try {
        const expectedHash =
          own.ownership?.storageKind === "frontmatter"
            ? contentHash ?? own.ownership.contentHash ?? undefined
            : undefined;
        const result = await writer.setFileOwner(shown, nextOwner, {
          ...(expectedHash ? { expectedContentHash: expectedHash } : {}),
        });
        publish(visit, (current) => ({
          ...current,
          ownership: result,
          saving: false,
          error: null,
          lastBatchSent: null,
        }));
        if (result.storageKind === "frontmatter") {
          onFrontmatterSaved?.();
        }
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
    [contentHash, onFrontmatterSaved, own.ownership?.contentHash, own.ownership?.storageKind, publish, visit],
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

  const sendBatch = useCallback(async (): Promise<FileBatchSendResult | null> => {
    const { port: sender, path: shown } = visit;
    if (!sender || !shown || !delivery || !ownerTarget || !canDeliver(sender)) {
      return null;
    }
    if (own.batchSending) return null;
    const pending = unsentFileComments(marks);
    if (!pending.length) return null;
    publish(visit, (current) => ({ ...current, batchSending: true, batchError: null }));
    try {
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
    }
  }, [delivery, marks, onCommentsUpdated, own.batchSending, owner, ownerTarget, publish, visit]);

  return {
    path,
    ownership: own.ownership,
    loading: own.loading,
    saving: own.saving,
    error: own.error,
    ownerTarget,
    pmTarget,
    unsent,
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
