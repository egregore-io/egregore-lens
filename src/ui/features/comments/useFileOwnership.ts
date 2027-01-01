// Per-file synthetic ownership state, exact owner-target resolution, and the Send of a
// file's waiting comments (simplified).
//
// Ownership lives exclusively in Lens's own store (plus read-only legacy
// .mockup-owner fallback) and never writes to any file on disk. A stored owner
// with an exact identity resolves to that identity only: never to a namesake.
// Waiting comments are enumerated across ALL open entries via `port.listFileUnsent`;
// Send hands each to `sendComment` (owner plus its own @mentions, resolved at the click).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { humanAgentName, isOpaqueInternalId } from "@/lib/humanLabels";
import { humanErrorMessage } from "@/lib/humanErrors";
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
  isWaitingFileComment,
  notSentComment,
  parentAddress,
  sendFileComments,
  unsentFileComments,
  withReplyParents,
  type FileCommentSendResult,
  type NotSentComment,
  type UnsentFileComment,
} from "./sendFileComments";
import type { FileCommentMark } from "./useFileComments";
import { sameRecipient } from "./useCommentThreads";
import { canSend } from "./sendComment";
import { discussionName, sayUnseen, sayUnsent } from "./unseenResult";
import { deliveryTargetsOf } from "./recipientDecision";

export const HUMAN_OWNER_DEFAULT: CommentFileOwnerView = {
  kind: "human",
  id: "operator",
  label: "Operator",
  recipient: null,
};

function humanOwner(owner: CommentFileOwnerView): CommentFileOwnerView {
  return {
    ...HUMAN_OWNER_DEFAULT,
    label: owner.label || HUMAN_OWNER_DEFAULT.label,
  };
}

/**
 * Resolve an agent file owner against delivery targets:
 * - Persisted exact recipient/direct identity: matches that exact identity ONLY. If it is
 * gone (relinked, relaunched), the owner is not reachable: never a namesake (Operator
 *   12-10: "no way to address an outdated owner").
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
  if (owner.direct) {
    const identity = fileOwnerRecipient(owner.direct);
    return targets.find((target) => target.direct && sameRecipient(target.recipient, identity)) ?? null;
  }
  if (owner.recipient) {
    return targets.find((target) => !target.direct && sameRecipient(target.recipient, owner.recipient!)) ?? null;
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
  const name = humanAgentName(target.label.replace(/^@/, ""), target.recipient.targetId);
  return { kind: "agent", id: name, label: name,
    ...(target.direct ? { direct: target.direct } : { recipient: target.recipient }) };
}

export function formatOwnerDisplay(owner: CommentFileOwnerView | null): string {
  if (!owner) return "Unassigned";
  if (owner.kind === "human") return humanOwner(owner).label;
  const rawLabel = owner.label?.replace(/^@/, "").trim() || "";
  const rawId = owner.id?.replace(/^@/, "").trim() || "";
  const internalId = owner.recipient?.targetId ?? (isOpaqueInternalId(rawId) ? rawId : null);
  const candidate = rawLabel || (!isOpaqueInternalId(rawId) ? rawId : null);
  const clean = humanAgentName(candidate, internalId);
  return clean ? `@${clean}` : "Unassigned";
}

/**
 * (Manager m_dceeffbc): automatic file-owner selection is gated OFF until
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
  /**
   * The `revision` the shown ownership was read (or written) for. An owner inferred
   * from the file's text is only evidence for that revision.
   */
  ownershipRevision?: string;
  /** Resolved live linked target for an agent owner, or null when human/unassigned/not found. */
  ownerTarget: CommentDeliveryTarget | null;
  /** Project manager fallback target when linked in the active project. */
  pmTarget: CommentDeliveryTarget | null;
  /** The file's waiting comments: open local user comments never sent (earlier drafts included). */
  unsent: readonly UnsentFileComment[];
  unsentTo: readonly string[];
  /** Per discussion, its comment that is meant for somebody and has not arrived. */
  notSent: ReadonlyMap<string, NotSentComment>;
  /** The latest Send (or local save for Operator): per comment, what happened. Cleared when new drafts appear. */
  lastSend: FileLastSend | null;
  sending: boolean;
  sendError: string | null;
  /** Delivery wrapper whose owner is the file owner (never the project's manager). */
  ownerDelivery: CommentDelivery | null;
  setOwner: (owner: CommentFileOwnerView | null) => Promise<boolean>;
  assignPm: () => Promise<boolean>;
  /** Send each waiting comment to the file owner plus its own @mentions (resolved now). */
  sendWaiting: (threadId?: string) => Promise<FileCommentSendResult[] | null>;
  saveLocalForHuman: () => void;
};

export type FileLastSend = {
  humanLocal: boolean;
  count: number;
  ownerLabel: string;
  entryIds: readonly string[];
  /** Per comment, for an agent send (empty for a local save). */
  results: readonly FileCommentSendResult[];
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
  revision,
}: {
  port: CommentsPort | null;
  path: string | null;
  marks: readonly FileCommentMark[];
  delivery: CommentDelivery | null;
  allowHandleOnlyOwnerResolution?: boolean;
  autoPickCandidates?: readonly FileOwnerAutoPickCandidate[];
  lastSent?: CommentLastSentView | null;
  onCommentsUpdated?: () => void;
  /**
   * The file's content revision as shown (optional). A new revision reads the owner
   * again: a fallback derived from the file's text (a page's header author) can change
   * with the text while no owner-change event fires.
   */
  revision?: string;
}): FileOwnershipController {
  const visit = useMemo<Visit>(() => ({ port, path }), [port, path]);
  const revisionNow = useRef(revision);
  revisionNow.current = revision;
  const live = useRef<Visit | null>(null);
  const ownerSeq = useRef(0);
  const unsentSeq = useRef(0);
  const [state, setState] = useState<{
    visit: Visit | null;
    ownership: CommentFileOwnershipView | null;
    locallyCleared: boolean;
    ownershipRevision?: string;
    loading: boolean;
    saving: boolean;
    error: string | null;
    listedUnsent: readonly UnsentFileComment[] | null;
    sending: boolean;
    sendError: string | null;
    lastSend: FileLastSend | null;
  }>({
    visit: null,
    ownership: null,
    locallyCleared: false,
    loading: false,
    saving: false,
    error: null,
    listedUnsent: null,
    sending: false,
    sendError: null,
    lastSend: null,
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
        sending: false,
        sendError: null,
        lastSend: null,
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
                sending: false,
                sendError: null,
                lastSend: null,
              },
        ),
      );
    },
    [],
  );

  /** The owner could not be read. Whatever says that something changed, or that the connection is back, asks again. */
  const ownerOwed = useRef(false);
  const readOwner = useCallback(
    async (ownerVisit: Visit) => {
      const { port: reader, path: shown } = ownerVisit;
      if (live.current !== ownerVisit || !reader || !shown || typeof reader.getFileOwner !== "function") {
        return;
      }
      const mine = ++ownerSeq.current;
      ownerOwed.current = false;
      const readFor = revisionNow.current;
      publish(ownerVisit, (current) => ({ ...current, loading: true }));
      try {
        const result = await reader.getFileOwner(shown);
        if (live.current !== ownerVisit || mine !== ownerSeq.current) return;
        publish(ownerVisit, (current) => ({
          ...current,
          ownership: result,
          locallyCleared: result.owner ? false : current.locallyCleared,
          ownershipRevision: readFor,
          loading: false,
          error: null,
        }));
      } catch (err) {
        if (live.current !== ownerVisit || mine !== ownerSeq.current) return;
        publish(ownerVisit, (current) => ({
          ...current,
          loading: false,
          error: humanErrorMessage(err, "Could not read file owner."),
        }));
        // The line goes away once it was read.
        ownerOwed.current = true;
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
        const waiting = await reader.listFileUnsent(shown);
        if (live.current !== ownerVisit || mine !== unsentSeq.current) return;
        const items = await withReplyParents(reader, waiting);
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
        if (ownerOwed.current) void readOwner(visit);
        if (typeof visit.port?.listFileUnsent === "function") {
          void readUnsent(visit);
        }
      }, { kind: "file", path: visit.path });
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

  const readRevision = useRef(revision);
  useEffect(() => {
    if (readRevision.current === revision) return;
    readRevision.current = revision;
    if (!visit.port || !visit.path || typeof visit.port.getFileOwner !== "function") return;
    void readOwner(visit);
  }, [readOwner, revision, visit]);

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
    const cleanName = humanAgentName(autoPick.target.label.replace(/^@/, ""), autoPick.target.recipient.targetId);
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
  const agentRosterTargets = useMemo(
    () => (delivery?.rosterTargets ?? []).filter((target) => target.memberKind !== "human"),
    [delivery?.rosterTargets],
  );
  const ownerTarget = useMemo(
    () =>
      resolveOwnerTarget(owner, targets, {
        allowHandleOnly: allowHandleOnlyOwnerResolution,
      }) ??
      (agentRosterTargets.length
        ? resolveOwnerTarget(owner, agentRosterTargets, {
            allowHandleOnly: allowHandleOnlyOwnerResolution,
          })
        : null),
    [agentRosterTargets, allowHandleOnlyOwnerResolution, owner, targets],
  );
  const pmTarget = useMemo(
    () =>
      delivery?.projectManagerLinkId
        ? targets.find((target) => target.linkId === delivery.projectManagerLinkId) ?? null
        : null,
    [delivery?.projectManagerLinkId, targets],
  );

  // A port without a file-wide list still has the addressed entry and its thread.
  // Match cached parent reads to the current marks only, never to a different visit.
  const marked = useMemo(() => unsentFileComments(marks), [marks]);
  const [readMarks, setReadMarks] = useState<{ visit: Visit; items: UnsentFileComment[] }>();
  const markedWithParents = useMemo(() => {
    if (visit.port?.listFileUnsent || readMarks?.visit !== visit) return marked;
    const previous = new Map(readMarks.items.map(item => [item.entry.id, item.answered]));
    return marked.map(item => ({ ...item, answered: previous.get(item.entry.id) }));
  }, [marked, readMarks, visit]);
  useEffect(() => {
    if (!visit.port || visit.port.listFileUnsent || !markedWithParents.some(item =>
      item.answered === undefined && parentAddress(item.entry))) return;
    let active = true;
    void withReplyParents(visit.port, markedWithParents).then(items => {
      if (active) setReadMarks({ visit, items });
    }).catch(() => { /* An unknown parent is never redirected to the owner. */ });
    return () => { active = false; };
  }, [visit, markedWithParents]);
  // The store lists every comment not accepted yet. One that may have arrived is not offered again.
  const unsent = useMemo(
    () => (own.listedUnsent ?? markedWithParents).filter(isWaitingFileComment),
    [markedWithParents, own.listedUnsent],
  );

  // Clear the "sent" record only when a genuinely new waiting draft appears.
  useEffect(() => {
    if (own.lastSend === null) return;
    const hasNewDraft = unsent.some((item) => !own.lastSend!.entryIds.includes(item.entry.id));
    if (hasNewDraft) {
      publish(visit, (current) => ({ ...current, lastSend: null }));
    }
  }, [own.lastSend, publish, unsent, visit]);

  // The file's comments have the file's agent owner as their owner (each
  // comment goes to the owner plus whom it @mentions; the owner's chip leads). The owner
  // is its stored exact id (`ownerId`); `ownerLinkId` names it only while that exact
  // identity is among the targets. With no agent owner (pending/failed read, Operator,
  // Unassigned) there is no owner: a comment goes only to whom it mentions. The
  // project's owner (its manager) is never the file's.
  const storedOwner = own.ownership?.owner ?? null;
  const ownerId = storedOwner?.kind === "agent"
    ? storedOwner.direct?.agentId ?? storedOwner.recipient?.targetId ?? storedOwner.id
    : null;
  const ownerDelivery = useMemo<CommentDelivery | null>(() => {
    if (!delivery) return null;
    const displayPm = delivery.displayProjectManagerLinkId ?? delivery.projectManagerLinkId ?? null;
    if (ownerTarget?.direct || (!ownerTarget &&
      (storedOwner?.direct || delivery.targets.some((target) => target.direct)))) {
      // Preserve project-linked targets alongside a direct file owner so "In this project"
      // never loses linked agents (e.g., the project PM). For projectless files (no non-direct
      // targets), keep the owner leading in `targets` and every other live roster target in
      // `rosterTargets`.
      const projectTargets = delivery.targets.filter((target) => !target.direct);
      const roster = deliveryTargetsOf(delivery).filter((target) =>
        target.direct && target.linkId !== ownerTarget?.linkId);
      const dedupedRoster = roster.filter(
        (target, index) => roster.findIndex((other) => other.linkId === target.linkId) === index,
      );
      if (projectTargets.length > 0) {
        return {
          ...delivery,
          fileOwnerOnly: true,
          targets: projectTargets,
          rosterTargets: ownerTarget ? [ownerTarget, ...dedupedRoster] : dedupedRoster,
          projectManagerLinkId: null,
          ...(displayPm ? { displayProjectManagerLinkId: displayPm } : {}),
          ownerLinkId: ownerTarget?.linkId ?? null,
          ownerId: own.ownership !== null ? ownerId : null,
          unavailableReason: ownerTarget ? null : storedOwner?.kind === "agent"
            ? "The assigned file owner is unavailable." : "Assign a file owner to send to an agent.",
        };
      }
      return {
        ...delivery,
        fileOwnerOnly: true,
        targets: ownerTarget ? [ownerTarget] : [],
        rosterTargets: dedupedRoster,
        projectManagerLinkId: null,
        ...(displayPm ? { displayProjectManagerLinkId: displayPm } : {}),
        ownerLinkId: ownerTarget?.linkId ?? null,
        ownerId: own.ownership !== null ? ownerId : null,
        unavailableReason: ownerTarget ? null : storedOwner?.kind === "agent"
          ? "The assigned file owner is unavailable." : "Assign a file owner to send to an agent.",
      };
    }
    if (own.ownership !== null && ownerTarget) {
      return {
        ...delivery,
        targets: delivery.targets.filter((target) => !target.direct),
        projectManagerLinkId: null,
        ...(displayPm ? { displayProjectManagerLinkId: displayPm } : {}),
        ownerLinkId: ownerTarget.linkId,
        ownerId,
      };
    }
    return {
      ...delivery,
      projectManagerLinkId: null,
      ...(displayPm ? { displayProjectManagerLinkId: displayPm } : {}),
      ownerLinkId: null,
      ownerId: own.ownership !== null ? ownerId : null,
    };
  }, [delivery, own.ownership, ownerId, ownerTarget, storedOwner]);
  // The Send reads the delivery as it is at the click (never a copy from an earlier render).
  const latestDelivery = useRef(ownerDelivery);
  latestDelivery.current = ownerDelivery;
  const ownerLabels = useRef<(string | null | undefined)[]>([]);
  ownerLabels.current = [ownerTarget?.label, owner?.label, owner?.id];

  const setOwner = useCallback(
    async (nextOwner: CommentFileOwnerView | null): Promise<boolean> => {
      const { port: writer, path: shown } = visit;
      if (!writer || !shown || typeof writer.setFileOwner !== "function") return false;
      publish(visit, (current) => ({ ...current, saving: true, error: null, sendError: null }));
      try {
        const result = await writer.setFileOwner(shown, nextOwner?.kind === "human" ? humanOwner(nextOwner) : nextOwner);
        publish(visit, (current) => ({
          ...current,
          ownership: result,
          locallyCleared: nextOwner === null,
          ownershipRevision: revisionNow.current,
          saving: false,
          error: null,
          lastSend: null,
        }));
        return true;
      } catch (err) {
        const message = humanErrorMessage(err, "Could not update file owner.");
        publish(visit, (current) => ({ ...current, saving: false, error: message }));
        if (live.current !== visit) sayUnseen(`The owner of ${discussionName({ kind: "file", path: shown })} was not changed. ${message}`);
        return false;
      }
    },
    [publish, visit],
  );

  const assignPm = useCallback(async (): Promise<boolean> => {
    if (!pmTarget) return false;
    return setOwner({
      kind: "agent",
      id: humanAgentName(pmTarget.label.replace(/^@/, ""), pmTarget.recipient.targetId),
      label: pmTarget.label,
      recipient: pmTarget.recipient,
    });
  }, [pmTarget, setOwner]);

  const saveLocalForHuman = useCallback(() => {
    const count = unsent.length;
    if (count === 0) return;
    publish(visit, (current) => ({
      ...current,
      sendError: null,
      lastSend: {
        humanLocal: true,
        count,
        ownerLabel: owner?.label || HUMAN_OWNER_DEFAULT.label,
        entryIds: unsent.map((item) => item.entry.id),
        results: [],
      },
    }));
  }, [owner?.label, publish, unsent, visit]);

  const sendingRef = useRef(false);
  const sendWaiting = useCallback(async (threadId?: string): Promise<FileCommentSendResult[] | null> => {
    const { port: sender, path: shown } = visit;
    // Before anything is awaited: by then another file with another owner can be shown.
    const { current: chosen } = latestDelivery;
    const { current: labels } = ownerLabels;
    if (!sender || !shown || !chosen || !canSend(sender)) return null;
    if (sendingRef.current) return null;
    sendingRef.current = true;
    publish(visit, (current) => ({ ...current, sending: true, sendError: null }));
    try {
      // The one that was picked is sent again too. If Nexus gave no answer it goes under the same key, so it arrives once.
      const which = threadId ? (item: UnsentFileComment) => item.thread.id === threadId && isWaitingFileComment(item) : isWaitingFileComment;
      const listed =
        typeof sender.listFileUnsent === "function"
          ? (await sender.listFileUnsent(shown)).filter(which)
          : unsentFileComments(marks, which);
      if (!listed.length) {
        publish(visit, (current) => ({ ...current, sending: false }));
        return null;
      }
      const results = await sendFileComments({
        port: sender,
        delivery: chosen,
        items: listed,
        ownerLabels: labels,
      });
      publish(visit, (current) => ({
        ...current,
        sending: false,
        lastSend: {
          humanLocal: false,
          count: results.filter((result) => result.sent.length > 0).length,
          ownerLabel: formatOwnerDisplay(owner),
          entryIds: listed.map((item) => item.entry.id),
          results,
        },
      }));
      if (live.current !== visit) {
        sayUnsent(discussionName({ kind: "file", path: shown }),
          results.flatMap(({ failed, pending }) => [
            ...failed.map(item => ({ ...item, ok: false })),
            ...(pending ?? []).map(label => ({ label, ok: false, pending: true as const, error: null })),
          ]), results.flatMap(({ unreachable }) => unreachable));
      }
      if (typeof sender.listFileUnsent === "function") {
        void readUnsent(visit);
      }
      onCommentsUpdated?.();
      return results;
    } catch (err) {
      const message = humanErrorMessage(err, "Could not send comments.");
      publish(visit, (current) => ({ ...current, sending: false, sendError: message }));
      if (live.current !== visit) sayUnseen(`The comments on ${discussionName({ kind: "file", path: shown })} were not sent. ${message}`);
      return null;
    } finally {
      sendingRef.current = false;
    }
  }, [marks, onCommentsUpdated, owner, publish, readUnsent, visit]);

  const unsentTo = useMemo(() => {
    const labels = [ownerTarget?.label, owner?.label, owner?.id];
    return [...new Set(unsent.flatMap(item => notSentComment(item, ownerDelivery, labels)?.to ?? []))];
  }, [unsent, ownerDelivery, ownerTarget, owner]);

  const notSent = useMemo(() => {
    const found = new Map<string, NotSentComment>();
    for (const item of own.listedUnsent?.filter(isWaitingFileComment) ?? markedWithParents) {
      const waits = notSentComment(item, ownerDelivery, [ownerTarget?.label, owner?.label, owner?.id]);
      if (waits) found.set(item.thread.id, { ...waits, send: waits.to.length && !own.sending ? () => void sendWaiting(item.thread.id) : null });
    }
    return found;
  }, [markedWithParents, own.listedUnsent, own.sending, owner, ownerDelivery, ownerTarget, sendWaiting]);

  return {
    path,
    ownership: effectiveOwnership,
    autoPickReason: autoPick?.reason ?? null,
    ownershipRevision: own.ownershipRevision,
    loading: own.loading,
    saving: own.saving,
    error: own.error,
    ownerTarget,
    pmTarget,
    unsent,
    unsentTo,
    notSent,
    lastSend: own.lastSend,
    sending: own.sending,
    sendError: own.sendError,
    ownerDelivery,
    setOwner,
    assignPm,
    sendWaiting,
    saveLocalForHuman,
  };
}
