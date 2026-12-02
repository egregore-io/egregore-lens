// Comments in the Files reader: the host side. It picks the file that can
// carry comments (a current, rendered Markdown file), watches it through the
// comments port, builds the delivery of the file's project (the project whose
// linked folder holds it, else the active project) and owns what the side
// pane shows.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { IconButton } from "@/ui/design/primitives";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import { useSessionStore } from "@/stores/session/sessions";
import { useLayoutPort } from "@/stores/workbench/layout";
import {
  canDeliver,
  detachedListItem,
  FileChangeLog,
  FileCommentPanel,
  FileOwnerChip,
  FileOwnershipBar,
  useFileComments,
  useFileOwnership,
  type FileCommentFocus,
  type FileReaderComments,
} from "@/ui/features/comments/fileReader";
import { activeProjectIdForRail } from "@/ui/features/projects/rail/projectRailScope";
import { contentTypeFor } from "./browserTabs";

/** Text files shown as rendered Markdown or in the code view carry comments. */
const COMMENTABLE_TYPES = new Set(["markdown", "code", "html"]);

export function commentablePath(file: WorkspaceFileReadResult | null, historical: boolean): string | null {
  if (!file || historical || file.binary || !file.path.startsWith("/")) return null;
  const route = contentTypeFor(file.path);
  return typeof route !== "string" && COMMENTABLE_TYPES.has(route.fileType) ? file.path : null;
}

/**
 * The window's active project, as the projects rail scopes to it: the
 * project of the main surface (a project dashboard or other project-scoped
 * surface), or of the chat session shown there.
 */
export function useActiveProjectId(): string | null {
  const layout = useLayoutPort();
  const { sessionId, activeSessionMeta } = useSessionStore();
  const mainId = layout.state.regions.main.activeSurfaceId;
  const surface = mainId ? layout.state.surfaces[mainId] ?? null : null;
  return activeProjectIdForRail({
    currentSessionId: sessionId ?? null,
    sessions: activeSessionMeta ? [activeSessionMeta] : [],
    surface,
  });
}

/**
 * Whose agents a file's comments can be sent to: the project whose linked
 * folder holds the file; once the backend has said there is none, the
 * active project (its manager is then preselected like any task's).
 */
export function fileCommentProjectId({
  fileProjectId,
  settled,
  activeProjectId,
}: {
  fileProjectId: string | null;
  settled: boolean;
  activeProjectId: string | null;
}): string | null {
  if (fileProjectId) return fileProjectId;
  return settled ? activeProjectId : null;
}

export function useFileReaderComments({
  file,
  historical,
  refreshFile,
}: {
  file: WorkspaceFileReadResult | null;
  /** An earlier version is shown: no comments on it. */
  historical: boolean;
  refreshFile: (path: string) => Promise<unknown>;
}): {
  margin: FileReaderComments | null;
  panel: ReactNode;
  panelOpen: boolean;
  commentCount: number;
  canTogglePanel: boolean;
  togglePanel: () => void;
  close: () => void;
  ownerControl: ReactNode;
  ownershipBar: ReactNode;
} {
  const port = useRuntimeCommentsPort();
  const path = commentablePath(file, historical);
  const ownerPath = !historical && file?.path?.startsWith("/") ? file.path : null;
  const reload = useCallback(() => {
    const targetPath = path ?? ownerPath;
    if (targetPath) void refreshFile(targetPath).catch(() => undefined);
  }, [ownerPath, path, refreshFile]);
  const comments = useFileComments(port, path, reload);
  const activeProjectId = useActiveProjectId();
  const [ownerProjectState, setOwnerProjectState] = useState<{ path: string | null; projectId: string | null; settled: boolean }>({
    path: null,
    projectId: null,
    settled: false,
  });
  const effectiveFileProjectId =
    comments.projectId ?? (ownerProjectState.path === ownerPath ? ownerProjectState.projectId : null);
  const effectiveSettled =
    comments.projectSettled || (path === null && ownerProjectState.path === ownerPath && ownerProjectState.settled);
  const projectId = fileCommentProjectId({
    fileProjectId: effectiveFileProjectId,
    settled: effectiveSettled,
    activeProjectId,
  });
  const projectDelivery = useProjectCommentDelivery({ projectId });
  // Outside every linked folder with no active project there are no agents:
  // comments are saved here only, with no send controls.
  const delivery: CommentDelivery | null = projectId ? projectDelivery : null;
  const ownership = useFileOwnership({
    port,
    path: ownerPath,
    marks: comments.marks,
    delivery,
    onCommentsUpdated: comments.refresh,
  });
  useEffect(() => {
    if (!ownerPath || !ownership.ownership || ownership.ownership.path !== ownerPath) return;
    setOwnerProjectState((current) =>
      current.path === ownerPath &&
      current.projectId === ownership.ownership!.projectId &&
      current.settled
        ? current
        : { path: ownerPath, projectId: ownership.ownership!.projectId, settled: true },
    );
  }, [ownerPath, ownership.ownership]);
  const [ownerPickerOpen, setOwnerPickerOpen] = useState(false);
  useEffect(() => {
    setOwnerPickerOpen(false);
  }, [ownerPath]);
  // A new thread on a file in no linked folder names the project whose
  // agents it offers; a linked folder's project is the backend's to find.
  const subjectProjectId = effectiveFileProjectId ? null : projectId;
  const [focus, setFocus] = useState<FileCommentFocus | null>(null);
  const [overviewOpenPath, setOverviewOpenPath] = useState<string | null>(null);
  // The code view's refusal of new exact-line comments (draft differs from the saved file).
  const [sourceBlocked, setSourceBlocked] = useState<string | null>(null);
  useEffect(() => {
    setFocus((current) => (current && current.path === path ? current : null));
    setOverviewOpenPath((current) => (current === path ? current : null));
    setSourceBlocked(null);
  }, [path]);
  const close = useCallback(() => {
    setFocus(null);
    setOverviewOpenPath(null);
  }, []);
  // A fresh read of the saved file (also refreshing what the reader shows).
  const readSaved = useCallback(async () => {
    if (!path) return null;
    const read = (await refreshFile(path)) as Partial<WorkspaceFileReadResult> | null | undefined;
    return read && read.path === path && typeof read.contents === "string" && read.binary !== true
      ? { contents: read.contents, truncated: read.truncated === true, contentHash: read.content_hash ?? null }
      : null;
  }, [path, refreshFile]);
  const current = focus && focus.path === path ? focus : null;
  const alias = current && current.kind !== "changes" ? current.threadAlias : undefined;
  const location = alias ? comments.marks.find(mark => mark.thread.alias === alias)?.thread.location : null;
  const detached = detachedListItem(location, file?.content_hash);
  const marginFocus = detached ? null : current;
  const margin = useMemo<FileReaderComments | null>(
    () => (path ? { path, marks: comments.marks, focus: marginFocus, onFocus: setFocus, onSourceBlock: setSourceBlocked } : null),
    [comments.marks, marginFocus, path],
  );
  // The change log addresses the discussion by alias. A detached thread has
  // a panel at its captured range, without selecting anything in the document.
  const panelFocus = useMemo<Extract<FileCommentFocus, { kind: "place" }> | null>(() => {
    if (detached && location && alias && path) {
      const start = location.placedStartLine;
      const end = location.placedEndLine;
      return {
        kind: "place", path, block: { start, end, kind: "list_item" }, blocks: [], originalOnly: true,
        placement: { startLine: start, endLine: end, block: "list_item", anchor: location.anchor, quote: location.quote },
        threadAlias: alias, threadAliases: [alias], intent: "open",
      };
    }
    return current?.kind === "place" ? current : null;
  }, [alias, current, detached, location, path]);
  // A thread asked for by alias that is not among the loaded threads (the
  // newest 200) is reported, never silently dropped.
  const missingThread = current?.kind === "thread" && comments.loaded
    && !comments.marks.some((mark) => mark.thread.alias === current.threadAlias)
    ? current.threadAlias
    : null;
  const panel = panelFocus ? (
    <FileCommentPanel
      focus={panelFocus}
      marks={comments.marks}
      port={port}
      delivery={ownership.ownerDelivery ?? delivery}
      projectId={subjectProjectId}
      contents={file?.contents ?? null}
      contentHash={file?.content_hash}
      truncated={file?.truncated === true}
      sourceBlocked={sourceBlocked}
      readSaved={readSaved}
      fileOwner={ownership.ownership?.owner ?? null}
      fileOwnerSettled={Boolean(ownership.ownership)}
      fileOwnerResolved={Boolean(ownership.ownerTarget)}
      onClose={close}
      onFocus={setFocus}
    />
  ) : missingThread ? (
    <aside className="lens-file-comment-panel" aria-label="File comments">
      <header className="lens-file-comment-panel-head">
        <p className="lens-file-comment-panel-lines" role="status">
          {missingThread} is not among this file&apos;s loaded comments.
        </p>
        <IconButton aria-label="Close comments" title="Close comments" variant="ghost" onClick={close}>
          <X aria-hidden="true" />
        </IconButton>
      </header>
    </aside>
  ) : current?.kind === "changes" ? (
    <FileChangeLog
      path={current.path}
      port={port}
      focusAlias={current.changeAlias}
      contentHash={file?.content_hash}
      marks={comments.marks}
      onClose={close}
      onOpenThread={(threadAlias) => setFocus({ kind: "thread", path: current.path, threadAlias })}
    />
  ) : path && overviewOpenPath === path ? (
    <aside className="lens-file-comment-panel" aria-label="File comments" data-testid="file-comments-overview">
      <header className="lens-file-comment-panel-head">
        <p className="lens-file-comment-panel-lines">
          Comments{comments.marks.length > 0 ? ` · ${comments.marks.length}` : ""}
        </p>
        <IconButton aria-label="Close comments" title="Close comments" variant="ghost" onClick={close}>
          <X aria-hidden="true" />
        </IconButton>
      </header>
      <div className="lens-file-comment-overview-body">
        {comments.marks.length === 0 ? (
          <p className="lens-file-comment-overview-empty">
            No comments on this file yet. Select text or click a line marker to start a thread.
          </p>
        ) : (
          <ul className="lens-file-comment-overview-list">
            {comments.marks.map((mark) => {
              const startLine = mark.thread.location?.placedStartLine ?? 1;
              const endLine = mark.thread.location?.placedEndLine ?? startLine;
              const excerpt =
                mark.latest?.body?.trim() ||
                mark.thread.location?.quote?.trim() ||
                mark.thread.alias;
              const count = mark.thread.entryCount;
              return (
                <li key={mark.thread.id}>
                  <button
                    type="button"
                    className="lens-file-comment-overview-item"
                    onClick={() => {
                      setOverviewOpenPath(null);
                      setFocus({
                        kind: "thread",
                        path,
                        threadAlias: mark.thread.alias,
                      });
                    }}
                  >
                    <span className="lens-file-comment-overview-meta">
                      <span>{startLine === endLine ? `Line ${startLine}` : `Lines ${startLine}–${endLine}`}</span>
                      <span>{count} {count === 1 ? "note" : "notes"}</span>
                    </span>
                    <span className="lens-file-comment-overview-excerpt">{excerpt}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  ) : null;
  const panelOpen = Boolean(panel);
  const canTogglePanel = Boolean(path);
  const togglePanel = useCallback(() => {
    if (!path) return;
    if (panelOpen || current) {
      setFocus(null);
      setOverviewOpenPath(null);
      return;
    }
    if (comments.marks.length > 0) {
      const first = comments.marks[0];
      setOverviewOpenPath(null);
      setFocus({
        kind: "thread",
        path,
        threadAlias: first.thread.alias,
      });
      return;
    }
    setFocus(null);
    setOverviewOpenPath(path);
  }, [comments.marks, current, panelOpen, path]);
  const ownershipSupported = Boolean(ownerPath && port && typeof port.getFileOwner === "function");
  const ownerControl = ownershipSupported ? (
    <FileOwnerChip
      ownership={ownership.ownership}
      targets={delivery?.targets ?? []}
      pmLinkId={delivery?.projectManagerLinkId ?? null}
      hasDrafts={ownership.unsent.length > 0}
      loading={ownership.loading}
      saving={ownership.saving}
      error={ownership.error}
      open={ownerPickerOpen}
      onOpenChange={setOwnerPickerOpen}
      onSelectOwner={(next) => void ownership.setOwner(next)}
    />
  ) : null;
  const ownershipBar = ownershipSupported ? (
    <FileOwnershipBar
      ownership={ownership.ownership}
      ownerTarget={ownership.ownerTarget}
      pmTarget={ownership.pmTarget}
      unsentCount={ownership.unsent.length}
      freshCount={ownership.freshCount}
      retryCount={ownership.retryCount}
      otherOwnerCount={ownership.otherOwnerCount}
      lastBatchSent={ownership.lastBatchSent}
      batchSending={ownership.batchSending}
      batchError={ownership.batchError}
      ownerError={ownership.error}
      canDeliver={Boolean(port && canDeliver(port) && delivery)}
      onSendBatch={() => void ownership.sendBatch()}
      onSaveLocalForHuman={ownership.saveLocalForHuman}
      onAssignPm={() => void ownership.assignPm()}
      onOpenOwnerPicker={() => setOwnerPickerOpen(true)}
    />
  ) : null;
  return {
    margin,
    panel,
    panelOpen,
    commentCount: comments.marks.length,
    canTogglePanel,
    togglePanel,
    close,
    ownerControl,
    ownershipBar,
  };
}
