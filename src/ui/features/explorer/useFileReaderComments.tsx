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
  detachedListItem,
  FileChangeLog,
  FileCommentPanel,
  useFileComments,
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
}): { margin: FileReaderComments | null; panel: ReactNode; close: () => void } {
  const port = useRuntimeCommentsPort();
  const path = commentablePath(file, historical);
  const reload = useCallback(() => {
    if (path) void refreshFile(path).catch(() => undefined);
  }, [path, refreshFile]);
  const comments = useFileComments(port, path, reload);
  const activeProjectId = useActiveProjectId();
  const projectId = fileCommentProjectId({
    fileProjectId: comments.projectId,
    settled: comments.projectSettled,
    activeProjectId,
  });
  const projectDelivery = useProjectCommentDelivery({ projectId });
  // Outside every linked folder with no active project there are no agents:
  // comments are saved here only, with no send controls.
  const delivery: CommentDelivery | null = projectId ? projectDelivery : null;
  // A new thread on a file in no linked folder names the project whose
  // agents it offers; a linked folder's project is the backend's to find.
  const subjectProjectId = comments.projectId ? null : projectId;
  const [focus, setFocus] = useState<FileCommentFocus | null>(null);
  // The code view's refusal of new exact-line comments (draft differs from the saved file).
  const [sourceBlocked, setSourceBlocked] = useState<string | null>(null);
  useEffect(() => {
    setFocus((current) => (current && current.path === path ? current : null));
    setSourceBlocked(null);
  }, [path]);
  const close = useCallback(() => setFocus(null), []);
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
      delivery={delivery}
      projectId={subjectProjectId}
      contents={file?.contents ?? null}
      contentHash={file?.content_hash}
      truncated={file?.truncated === true}
      sourceBlocked={sourceBlocked}
      readSaved={readSaved}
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
  ) : null;
  return { margin, panel, close };
}
