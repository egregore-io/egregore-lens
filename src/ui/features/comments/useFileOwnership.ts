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
import {
  fileOwnerRecipient,
  type CommentFileOwnershipView,
  type CommentFileOwnerView,
  type CommentLastSentView,
  type CommentRecipientInput,
  type CommentsPort,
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
 * Resolve an agent file owner against delivery targets:
 * - Persisted exact recipient/direct identity: matches that exact recipient first.
 * - If the original `targetId`/`agentId` is gone (agent relinked or relaunched),
 *   falls back to a unique live target with the same clean name within the EXACT
 *   same scope (`projectId + kind + normalized source` for project links;
 *   `providerId + normalized gatewayUrl + node === null` for standalone local
 *   owners). Cross-project, cross-Gateway, remote peer, and ambiguous same-name
 *   matches always fail closed (`null`).
 * - Unbound handle-only record (e.g. legacy `.mockup-owner`): matches only a
 *   unique ID or unique label within the active project's linked targets, and
 *   returns `null` when `allowHandleOnly === false`.
 */
export function resolveOwnerTarget(
  owner: CommentFileOwnerView | null,
  targets: readonly CommentDeliveryTarget[],
  options?: { allowHandleOnly?: boolean },
): CommentDeliveryTarget | null {
  if (!owner || owner.kind !== "agent") return null;
  const cleanHandle = (owner.label || owner.id).replace(/^@/, "").trim().toLowerCase();
  if (owner.direct) {
    const identity = fileOwnerRecipient(owner.direct);
    const exact = targets.find((target) => target.direct && sameRecipient(target.recipient, identity));
    if (exact) return exact;
    if (owner.direct.node === null && cleanHandle && !cleanHandle.includes("@")) {
      const expectedGateway = normalizeSourceUrl(owner.direct.gatewayUrl);
      const sameScope = targets.filter(
        (target) =>
          Boolean(target.direct) &&
          target.direct!.providerId === owner.direct!.providerId &&
          normalizeSourceUrl(target.direct!.gatewayUrl) === expectedGateway &&
          target.direct!.node === null &&
          target.state !== "unresolved" &&
          target.label.replace(/^@/, "").trim().toLowerCase() === cleanHandle,
      );
      if (sameScope.length === 1) return sameScope[0]!;
    }
    return null;
  }
  if (owner.recipient) {
    const exact = targets.find((target) => !target.direct && sameRecipient(target.recipient, owner.recipient!));
    if (exact) return exact;
    if (cleanHandle && !cleanHandle.includes("@")) {
      const expectedSource = normalizeSourceUrl(owner.recipient.source);
      const sameScope = targets.filter(
        (target) =>
          !target.direct &&
          target.state !== "unresolved" &&
          target.recipient.projectId === owner.recipient!.projectId &&
          target.recipient.kind === owner.recipient!.kind &&
          normalizeSourceUrl(target.recipient.source) === expectedSource &&
          target.label.replace(/^@/, "").trim().toLowerCase() === cleanHandle,
      );
      if (sameScope.length === 1) return sameScope[0]!;
    }
    return null;
  }
  if (options?.allowHandleOnly === false) {
    return null;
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

export function fileOwnerForTarget(target: CommentDeliveryTarget): CommentFileOwnerView {
  const name = target.label.replace(/^@/, "").trim() || target.recipient.targetId;
  return { kind: "agent", id: name, label: name,
    ...(target.direct ? { direct: target.direct } : { recipient: target.recipient }) };
}

export function formatOwnerDisplay(owner: CommentFileOwnerView | null): string {
  if (!owner) return "Unassigned";
  if (owner.kind === "human") return owner.label || "Earl";
  const clean = (owner.label || owner.id).replace(/^@/, "").trim();
  return clean ? `@${clean}` : "Unassigned";
}

/**
 * T-947 (Triage m_dceeffbc): automatic file-owner selection is gated OFF until
 * the exact-identity follow-up slice ships. Manual one-click owner picking and
 * explicit Save stay active.
 */
export const AUTO_PICK_OWNER_ENABLED = false;

export type FileLastWriterHint = {
  sessionId: string;
  agentId: string | null;
  agentName: string | null;
  projectId: string | null;
  source?: string | null;
};

type FileOwnershipRecordWithHints = CommentFileOwnershipView & {
  explicitlyCleared?: boolean;
  lastWriter?: FileLastWriterHint | null;
};

export type FileOwnerAutoPickCandidate = {
  tier: 1 | 2 | 3;
  reason: string;
  agentId?: string | null;
  agentName?: string | null;
  projectId?: string | null;
  source?: string | null;
  node?: string | null;
  remote?: boolean;
  recipient?: CommentRecipientInput | null;
};

function normalizeSourceUrl(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim().replace(/\/+$/, "").toLowerCase() : "";
}

function isLiveDeliveryTarget(target: CommentDeliveryTarget): boolean {
  return target.state !== "unresolved";
}

/**
 * Exact-identity candidate matcher (used when auto-pick is enabled):
 * - Rejects remote peer candidates (`node` set, `remote === true`, or `@` in name).
 * - Requires an explicit `agentId` (or full `recipient`) — never falls back to `agentName`/`label`.
 * - Requires exact normalized `source`/`gatewayUrl` when comparing Nexus gateway targets.
 * - Requires strict uniqueness (`matches.length === 1`).
 */
export function matchAutoPickCandidateStrict(
  candidate: FileOwnerAutoPickCandidate,
  targets: readonly CommentDeliveryTarget[],
): CommentDeliveryTarget | null {
  if (!targets.length) return null;
  if (candidate.remote || candidate.node?.trim() || candidate.agentName?.includes("@")) {
    return null;
  }
  const liveTargets = targets.filter(isLiveDeliveryTarget);
  if (!liveTargets.length) return null;

  if (candidate.recipient) {
    const rec = candidate.recipient;
    const expectedSource = normalizeSourceUrl(rec.source);
    if (!expectedSource || !rec.targetId.trim() || !rec.projectId.trim() || !rec.kind.trim()) {
      return null;
    }
    const exact = liveTargets.filter(
      (target) =>
        target.recipient.projectId === rec.projectId &&
        target.recipient.kind === rec.kind &&
        normalizeSourceUrl(target.recipient.source) === expectedSource &&
        target.recipient.targetId === rec.targetId,
    );
    return exact.length === 1 ? exact[0] : null;
  }

  const agentId = candidate.agentId?.replace(/^@/, "").trim() ?? "";
  if (!agentId) return null;

  let pool = liveTargets;
  if (candidate.projectId?.trim()) {
    pool = pool.filter((target) => target.recipient.projectId === candidate.projectId!.trim());
  }
  const candidateSource = normalizeSourceUrl(candidate.source);
  if (candidateSource) {
    pool = pool.filter((target) => normalizeSourceUrl(target.recipient.source) === candidateSource);
  }
  const byId = pool.filter((target) => target.recipient.targetId === agentId);
  return byId.length === 1 ? byId[0] : null;
}

/**
 * Resolve the highest-priority unambiguous auto-pick target across Tiers 1–3.
 * Currently gated OFF (`AUTO_PICK_OWNER_ENABLED === false`), returning `null`
 * so Lens always asks the user via the one-click picker.
 */
export function resolveAutoPickTarget(
  candidates: readonly FileOwnerAutoPickCandidate[],
  targets: readonly CommentDeliveryTarget[],
): { target: CommentDeliveryTarget; tier: 1 | 2 | 3; reason: string } | null {
  if (!AUTO_PICK_OWNER_ENABLED || !candidates.length || !targets.length) return null;
  const ordered = [...candidates].sort((a, b) => a.tier - b.tier);
  for (const candidate of ordered) {
    const target = matchAutoPickCandidateStrict(candidate, targets);
    if (target) {
      return { target, tier: candidate.tier, reason: candidate.reason };
    }
  }
  return null;
}

export type FileOwnershipController = {
  path: string | null;
  ownership: CommentFileOwnershipView | null;
  autoPickReason: string | null;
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
  /** Confirmed-failed stuck attempts for a retired/other agent that can be safely cleared or retargeted. */
  retargetableOtherCount: number;
  /** Number of comments already sent in the latest batch round (cleared when new drafts appear or file changes). */
  lastBatchSent: { count: number; ownerLabel: string; humanLocal: boolean; entryIds: readonly string[] } | null;
  batchSending: boolean;
  batchError: string | null;
  /** Delivery wrapper whose default recipient follows the file owner (never auto-pings on Owner/unassigned/missing). */
  ownerDelivery: CommentDelivery | null;
  setOwner: (owner: CommentFileOwnerView | null) => Promise<boolean>;
  assignPm: () => Promise<boolean>;
  sendBatch: () => Promise<FileBatchSendResult | null>;
  clearStuckBatch: () => Promise<boolean>;
  retargetAndSendBatch: () => Promise<FileBatchSendResult | null>;
  saveLocalForHuman: () => void;
};

type Visit = { readonly port: CommentsPort | null; readonly path: string | null };

export function useFileOwnership({
  port,
  path,
  marks,
  delivery,
  allowHandleOnlyOwnerResolution = true,
  autoPickCandidates,
  lastSent,
  onCommentsUpdated,
}: {
  port: CommentsPort | null;
  path: string | null;
  marks: readonly FileCommentMark[];
  delivery: CommentDelivery | null;
  allowHandleOnlyOwnerResolution?: boolean;
  autoPickCandidates?: readonly FileOwnerAutoPickCandidate[];
  lastSent?: CommentLastSentView | null;
  onCommentsUpdated?: () => void;
}): FileOwnershipController {
  const visit = useMemo<Visit>(() => ({ port, path }), [port, path]);
  const live = useRef<Visit | null>(null);
  const ownerSeq = useRef(0);
  const unsentSeq = useRef(0);
  const [state, setState] = useState<{
    visit: Visit | null;
    ownership: CommentFileOwnershipView | null;
    locallyCleared: boolean;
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
    locallyCleared: false,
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
        locallyCleared: false,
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
                locallyCleared: false,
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
          locallyCleared: result.owner ? false : current.locallyCleared,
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

  const rawOwnership = own.ownership as FileOwnershipRecordWithHints | null;
  const persistedOwner = rawOwnership?.owner ?? null;
  const explicitlyCleared = Boolean(rawOwnership?.explicitlyCleared) || own.locallyCleared;
  const readSettled = rawOwnership !== null && !own.loading && !own.error;
  const targets = delivery?.targets ?? [];

  const autoPick = useMemo(() => {
    if (!AUTO_PICK_OWNER_ENABLED || !readSettled || persistedOwner !== null || explicitlyCleared || !targets.length) {
      return null;
    }
    const candidates: FileOwnerAutoPickCandidate[] = [];
    if (autoPickCandidates) {
      for (const candidate of autoPickCandidates) {
        if (candidate.tier === 1) candidates.push(candidate);
      }
    }
    const lw = rawOwnership?.lastWriter;
    if (lw && lw.agentId) {
      candidates.push({
        tier: 1,
        reason: "wrote or edited this file",
        agentId: lw.agentId,
        agentName: lw.agentName,
        projectId: lw.projectId,
        source: lw.source ?? null,
      });
    }
    if (autoPickCandidates) {
      for (const candidate of autoPickCandidates) {
        if (candidate.tier === 2 || candidate.tier === 3) candidates.push(candidate);
      }
    }
    if (lastSent) {
      candidates.push({
        tier: 3,
        reason: "last commented agent",
        recipient: lastSent,
      });
    }
    return resolveAutoPickTarget(candidates, targets);
  }, [autoPickCandidates, explicitlyCleared, lastSent, persistedOwner, rawOwnership?.lastWriter, readSettled, targets]);

  const effectiveOwnership = useMemo<CommentFileOwnershipView | null>(() => {
    if (!own.ownership) return null;
    if (!autoPick) return own.ownership;
    const cleanName = autoPick.target.label.replace(/^@/, "").trim() || autoPick.target.recipient.targetId;
    return {
      ...own.ownership,
      owner: {
        kind: "agent",
        id: cleanName,
        label: cleanName,
        recipient: autoPick.target.recipient,
      },
    };
  }, [autoPick, own.ownership]);

  const owner = effectiveOwnership?.owner ?? null;
  const ownerTarget = useMemo(
    () =>
      resolveOwnerTarget(owner, targets, {
        allowHandleOnly: allowHandleOnlyOwnerResolution,
      }),
    [allowHandleOnlyOwnerResolution, owner, targets],
  );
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
    if (ownerTarget?.direct || (!ownerTarget &&
      (own.ownership?.owner?.direct || delivery.targets.some((target) => target.direct)))) {
      const storedDirect = own.ownership?.owner?.direct ?? null;
      const healedDirect =
        storedDirect &&
        ownerTarget?.direct &&
        (storedDirect.agentId !== ownerTarget.direct.agentId ||
          storedDirect.gatewayUrl !== ownerTarget.direct.gatewayUrl ||
          storedDirect.providerId !== ownerTarget.direct.providerId ||
          storedDirect.node !== ownerTarget.direct.node)
          ? { endpoint: storedDirect, label: own.ownership!.owner!.label }
          : null;
      return {
        ...delivery,
        fileOwnerOnly: true,
        ...(healedDirect ? { expectedFileOwner: healedDirect } : {}),
        targets: ownerTarget ? [ownerTarget] : [],
        askerLinkId: ownerTarget?.linkId ?? null,
        projectManagerLinkId: null,
        assigneeLinkId: null,
        unavailableReason: ownerTarget ? null : own.ownership?.owner?.kind === "agent"
          ? "The assigned file owner is unavailable." : "Assign a file owner to send to an agent.",
      };
    }
    if (own.ownership !== null && ownerTarget) {
      return {
        ...delivery,
        targets: delivery.targets.filter((target) => !target.direct),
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
          locallyCleared: nextOwner === null,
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
        delivery: ownerDelivery ?? delivery,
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
  }, [delivery, marks, onCommentsUpdated, own.batchSending, owner, ownerDelivery, ownerTarget, publish, readUnsent, visit]);

  const clearStuckBatch = useCallback(async (): Promise<boolean> => {
    const { port: sender, path: shown } = visit;
    if (!sender || !shown || typeof sender.resetDelivery !== "function") return false;
    const stuck = unsentPartition.retargetableMismatched;
    if (!stuck.length) return false;
    publish(visit, (current) => ({ ...current, batchSending: true, batchError: null }));
    try {
      for (const item of stuck) {
        await sender.resetDelivery(item.entry.id);
      }
      publish(visit, (current) => ({ ...current, batchSending: false, batchError: null }));
      if (typeof sender.listFileUnsent === "function") {
        await readUnsent(visit);
      }
      onCommentsUpdated?.();
      return true;
    } catch (err) {
      publish(visit, (current) => ({
        ...current,
        batchSending: false,
        batchError: err instanceof Error ? err.message : "Could not clear stuck comments.",
      }));
      return false;
    }
  }, [onCommentsUpdated, publish, readUnsent, unsentPartition.retargetableMismatched, visit]);

  const retargetAndSendBatch = useCallback(async (): Promise<FileBatchSendResult | null> => {
    const cleared = await clearStuckBatch();
    if (!cleared) return null;
    return sendBatch();
  }, [clearStuckBatch, sendBatch]);

  return {
    path,
    ownership: effectiveOwnership,
    autoPickReason: autoPick?.reason ?? null,
    loading: own.loading,
    saving: own.saving,
    error: own.error,
    ownerTarget,
    pmTarget,
    unsent,
    freshCount: unsentPartition.freshItems.length,
    retryCount: unsentPartition.frozenSameOwner.length,
    otherOwnerCount: unsentPartition.mismatchedItems.length,
    retargetableOtherCount: unsentPartition.retargetableMismatched.length,
    lastBatchSent: own.lastBatchSent,
    batchSending: own.batchSending,
    batchError: own.batchError,
    ownerDelivery,
    setOwner,
    assignPm,
    sendBatch,
    clearStuckBatch,
    retargetAndSendBatch,
    saveLocalForHuman,
  };
}
