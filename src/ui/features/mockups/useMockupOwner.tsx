import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { CommentFileOwnershipView, CommentFileOwnerView } from "@/ports/comments/CommentsPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import type { ReviewFile } from "@/runtime/types/reviews";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import { FileOwnerChip } from "@/ui/features/comments/FileOwnerChip";
import type { FileCommentMark } from "@/ui/features/comments/useFileComments";
import {
  fileOwnerForTarget,
  useFileOwnership,
  type FileOwnershipController,
} from "@/ui/features/comments/useFileOwnership";
import { useCrossProjectCommentDelivery } from "@/ui/features/explorer/crossProjectCommentDelivery";
import { fileCommentProjectId, useActiveProjectId } from "@/ui/features/explorer/useFileReaderComments";

// (C47 N2): who a mock-up's notes go to. The owner lives in Lens's own file-owner store
//, exactly as in Files; a mock-up only adds a default: its maker, named by the folder's
// legacy `.mockup-owner`, else the agent whose chat message opened it (
// "by default the owner should be the one that made them"). Nothing is written to the folder.

const NO_MARKS: readonly FileCommentMark[] = [];

function cleanHandle(value: string): string {
  return value.replace(/^@/, "").trim().toLowerCase();
}

/**
 * The one agent a bare handle names among a mock-up's own candidates: local roster agents for a
 * mock-up in no project, that project's links otherwise. Ambiguous, remote or unknown: none.
 */
export function mockupHandleTarget(
  handle: string,
  targets: readonly CommentDeliveryTarget[],
  standalone: boolean,
): CommentDeliveryTarget | null {
  const needle = cleanHandle(handle);
  if (!needle || needle.includes("@")) return null;
  const pool = targets.filter(
    (target) =>
      target.state !== "unresolved" &&
      !target.shadowedByRoster &&
      (standalone ? target.direct?.node === null : !target.direct),
  );
  const byLabel = pool.filter((target) => cleanHandle(target.label) === needle);
  if (byLabel.length) return byLabel.length === 1 ? byLabel[0]! : null;
  const byId = pool.filter(
    (target) => (target.direct ? target.direct.agentId : target.recipient.targetId).toLowerCase() === needle,
  );
  return byId.length === 1 ? byId[0]! : null;
}

/**
 * The owner a mock-up gets when Lens has none stored: its maker in the folder's `.mockup-owner`,
 * else the agent whose chat message opened it. A folder that names a maker never takes the chat
 * agent, even when the maker is Operator or cannot be reached: the default is saved, and a saved owner
 * hides `.mockup-owner` for good. A stored owner, or one Operator cleared, is never replaced.
 */
export function mockupDefaultOwner({
  ownership,
  sourceAgent,
  targets,
  standalone,
}: {
  ownership: CommentFileOwnershipView | null;
  sourceAgent: string | null;
  targets: readonly CommentDeliveryTarget[];
  standalone: boolean;
}): CommentDeliveryTarget | null {
  if (!ownership || ownership.source === "record" || ownership.explicitlyCleared) return null;
  const handle =
    ownership.source === "mockup_owner"
      ? ownership.owner?.kind === "agent" ? ownership.owner.id : null
      : sourceAgent;
  return handle ? mockupHandleTarget(handle, targets, standalone) : null;
}

/**
 * Whom the notes of a mock-up can be sent to, as Files offers it: its project's agents, or for a
 * mock-up in no project everyone on Nexus. `fileProjectId` is undefined until the file was read.
 */
export function useMockupRecipients(fileProjectId: string | null | undefined): {
  project: string | null;
  standalone: boolean;
  delivery: CommentDelivery | null;
} {
  const port = useRuntimeCommentsPort();
  const activeProject = useActiveProjectId();
  const settled = fileProjectId !== undefined;
  const standalone = typeof port?.getFileOwner === "function" && fileProjectId === null;
  const project = standalone
    ? null
    : fileCommentProjectId({ fileProjectId: fileProjectId ?? null, activeProjectId: activeProject, settled });
  const projectDelivery = useProjectCommentDelivery({ projectId: project });
  const crossDelivery = useCrossProjectCommentDelivery({ enabled: standalone, includeRoster: true });
  return { project, standalone, delivery: standalone ? crossDelivery : projectDelivery };
}

export type MockupOwner = {
  /** The mock-up's project for new notes; null for a mock-up in no project. */
  project: string | null;
  /** The mock-up is in no project and its owner is a local agent (Files' standalone mode). */
  standalone: boolean;
  /** Recipients for notes and @mentions, as Files offers them for this file. */
  delivery: CommentDelivery | null;
  ownership: FileOwnershipController;
  /** The mock-up's owner: every note goes to it plus whom the note @mentions (no other default). */
  target: CommentDeliveryTarget | null;
  chip: ReactNode;
};

export function useMockupOwner({
  path,
  file,
  sourceAgent = null,
  hasDrafts,
}: {
  path: string;
  file: ReviewFile | null;
  sourceAgent?: string | null;
  hasDrafts: boolean;
}): MockupOwner {
  const port = useRuntimeCommentsPort();
  const ownershipSupported = typeof port?.getFileOwner === "function";
  const { project, standalone, delivery: ownerDelivery } = useMockupRecipients(file ? file.project_id ?? null : undefined);
  const ownership = useFileOwnership({
    port: ownershipSupported ? port : null,
    path,
    marks: NO_MARKS,
    delivery: ownerDelivery,
    allowHandleOnlyOwnerResolution: !standalone,
  });
  const ownerTarget = ownership.saving ? null : ownership.ownerTarget;
  const storedOwner = ownership.ownership?.owner ?? null;
  // the owner is the stored exact id (never the project manager, never a
  // name); Send resolves it against the live delivery at the click.
  const ownerId = ownership.saving
    ? null
    : ownerTarget
      ? ownerTarget.direct?.agentId ?? (ownerTarget.recipient.targetId || null)
      : storedOwner?.kind === "agent" && ownership.ownership?.source === "record"
        ? storedOwner.direct?.agentId ?? storedOwner.id
        : null;
  const delivery = useMemo<CommentDelivery | null>(() => {
    if (!ownerDelivery) return null;
    return {
      ...ownerDelivery,
      targets: standalone
        ? ownerDelivery.targets.filter((target) => !target.shadowedByRoster || target === ownerTarget)
        : ownerDelivery.targets,
      ownerLinkId: ownerTarget?.linkId ?? null,
      ownerId,
    };
  }, [standalone, ownerDelivery, ownerTarget, ownerId]);

  // The default is saved once per visit, through the same store the chip writes: a standalone
  // mock-up's notes are delivered only to a stored owner.
  const defaultTarget = useMemo(
    () =>
      ownerDelivery?.loading || ownership.loading || ownership.saving
        ? null
        : mockupDefaultOwner({
            ownership: ownership.ownership,
            sourceAgent,
            targets: ownerDelivery?.targets ?? [],
            standalone,
          }),
    [ownerDelivery, ownership.loading, ownership.saving, ownership.ownership, sourceAgent, standalone],
  );
  const applied = useRef<string | null>(null);
  const { setOwner } = ownership;
  useEffect(() => {
    if (!defaultTarget || applied.current === path) return;
    applied.current = path;
    void setOwner(fileOwnerForTarget(defaultTarget));
  }, [defaultTarget, path, setOwner]);

  //: no project-manager fallback; with no owner a note goes only to whom it mentions.
  const target = ownerTarget;

  const [chipOpen, setChipOpen] = useState(false);
  const selectOwner = useCallback((next: CommentFileOwnerView | null) => void setOwner(next), [setOwner]);
  const chip = useMemo(
    () =>
      ownershipSupported ? (
        <FileOwnerChip
          ownership={ownership.ownership}
          targets={ownerDelivery?.targets ?? []}
          pmLinkId={ownerDelivery?.projectManagerLinkId ?? null}
          hasDrafts={hasDrafts}
          allowHandleOnly={!standalone}
          loading={ownership.loading}
          saving={ownership.saving}
          error={ownership.error}
          open={chipOpen}
          onOpenChange={setChipOpen}
          onSelectOwner={selectOwner}
        />
      ) : null,
    [
      ownershipSupported,
      ownership.ownership,
      ownership.loading,
      ownership.saving,
      ownership.error,
      ownerDelivery,
      hasDrafts,
      standalone,
      chipOpen,
      selectOwner,
    ],
  );

  return { project, standalone, delivery, ownership, target, chip };
}
