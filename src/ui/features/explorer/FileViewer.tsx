import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import { Code2, Eye, FileText, History, Pencil, Plus, Search, X } from "lucide-react";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { katexMathPlugin } from "@/ui/features/chat/rendering/katexMathPlugin";
import { EmptyState, LoadingPlaceholder } from "@/ui/design/patterns";
import { Button, IconButton, Skeleton } from "@/ui/design/primitives";
import { TabStrip, type TabStripItem } from "@/ui/design/patterns/navigation/TabStrip";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/ui/design/primitives/overlays";
import type { WorkspaceFileReadResult } from "@/lib/types";
import {
  useFileEditing,
  type FileEditWriter,
  type FileVersionPreview,
  type OpenFileEdit,
  type SaveFileEdit,
} from "@/stores/workbench/explorer";
import { contentTypeFor, type ContentRoute, type FileDomainType } from "./browserTabs";
import { AddressBar } from "./AddressBar";
import { PdfFileViewer } from "./PdfFileViewer";
import { ImageFileViewer } from "./ImageFileViewer";
import { FileVersionPreviewBar } from "./FileVersionPreviewBar";
import { FileEditBar } from "./FileEditBar";
import { SourceMappedMarkdown } from "./SourceMappedMarkdown";
import {
  CODE_LINE_REFUSALS,
  codeLineFocus,
  codeLineThreads,
  syncedCodeLineFocus,
  FileCommentMarks,
  type FileReaderComments,
} from "@/ui/features/comments/fileReader";

const CodeMirrorViewer = lazy(() => import("@/ui/features/editor/CodeMirrorViewer"));
type FileViewMode = "preview" | "source";
export type LocalhostTrackerEntry = Readonly<{
  port: number;
  owner: string;
  purpose: string;
  pid?: number | null;
}>;

export function FileViewer({
  file,
  openPaths,
  activePath,
  loading,
  error,
  treeOpen,
  treePane,
  treeResizeHandle,
  onToggleTree,
  onSelectFile,
  onCloseFile,
  onOpenPath,
  onOpenDefault,
  newFileTabActive = false,
  onNewTab,
  syncedPaths,
  readingPaths,
  localhostEntries = [],
  onSyncFile,
  onRemoveFromContext,
  sidePaneOpen = treeOpen,
  versionHistoryOpen = false,
  versionPreview,
  versionCompare = false,
  versionRestoreConfirmation = false,
  versionRestorePending = false,
  onBackToCurrentVersion,
  onToggleVersionCompare,
  onBeginVersionRestore,
  onCancelVersionRestore,
  onConfirmVersionRestore,
  hasFileVersions,
  onPrefetchFileVersions,
  onOpenFileVersions,
  canEditFile = false,
  fileEditWriter = "workspace",
  fileEditOwner,
  fileVisit,
  onOpenFileEdit,
  onOpenWorkspaceFileEdit,
  onSaveFile,
  fileComments,
}: {
  file: WorkspaceFileReadResult | null;
  openPaths: readonly string[];
  activePath: string | null;
  loading: boolean;
  error: string | null;
  treeOpen: boolean;
  treePane?: ReactNode;
  treeResizeHandle?: ReactNode;
  onToggleTree: () => void;
  onSelectFile: (path: string) => void;
  onCloseFile: (path: string) => void;
  onOpenPath?: (path: string) => void;
  onOpenDefault?: (path: string) => Promise<void> | void;
  newFileTabActive?: boolean;
  onNewTab?: () => void;
  syncedPaths?: Set<string>;
  readingPaths?: Set<string>;
  localhostEntries?: LocalhostTrackerEntry[];
  onSyncFile?: (path: string) => Promise<void>;
  onRemoveFromContext?: (path: string) => Promise<void>;
  sidePaneOpen?: boolean;
  versionHistoryOpen?: boolean;
  versionPreview?: FileVersionPreview | null;
  versionCompare?: boolean;
  versionRestoreConfirmation?: boolean;
  versionRestorePending?: boolean;
  onBackToCurrentVersion?: () => void;
  onToggleVersionCompare?: () => void;
  onBeginVersionRestore?: () => void;
  onCancelVersionRestore?: () => void;
  onConfirmVersionRestore?: () => void;
  hasFileVersions?: (path: string) => boolean;
  onPrefetchFileVersions?: (path: string) => void;
  onOpenFileVersions?: (path: string) => void;
  canEditFile?: boolean;
  /**
   * The writer an edit started now would use, when it is known before Edit
   * (`workspace` with no session bound); null when Edit decides it.
   */
  fileEditWriter?: FileEditWriter | null;
  /** Moves on every new visit of a file; fences late edit results. */
  fileVisit?: number;
  /** The pane visit (mount and session) edits started now belong to. */
  fileEditOwner?: string | null;
  onOpenFileEdit?: OpenFileEdit;
  /** The workspace route only, for the explicit "save on disk instead" choice. */
  onOpenWorkspaceFileEdit?: OpenFileEdit;
  onSaveFile?: SaveFileEdit;
  /** Comment margin for the rendered Markdown of this file (its panel is the host's side pane). */
  fileComments?: FileReaderComments | null;
}) {
  const [viewModesByPath, setViewModesByPath] = useState<Record<string, FileViewMode>>({});
  const displayedFile = versionPreview?.file ?? file;
  const contentType = useMemo(
    () => contentTypeFor(displayedFile?.path ?? ""),
    [displayedFile?.path],
  );
  const fileType = isFilesRoute(contentType) ? contentType.fileType : "code";
  const hasPreviewMode = fileType === "markdown" || fileType === "html";
  const activeMode: FileViewMode =
    displayedFile && hasPreviewMode
      ? viewModesByPath[displayedFile.path] ?? "preview"
      : "source";
  const fileEditing = useFileEditing({
    canEdit: canEditFile && !versionPreview,
    file,
    openEdit: onOpenFileEdit,
    openWorkspaceEdit: onOpenWorkspaceFileEdit,
    saveFile: onSaveFile,
    visit: fileVisit,
    owner: fileEditOwner,
  });
  // Locked from Save file until the save settles.
  const editorWritable = fileEditing.editing && !fileEditing.savePending;

  // Comments on lines of the code view: the same file threads as the
  // rendered Markdown margin, on the current file only (never a past version).
  const lineCommentHost =
    !versionPreview && fileComments && displayedFile && fileComments.path === displayedFile.path
      ? fileComments
      : null;
  // Comments are placed on the saved file only, so what the editor shows must
  // be the saved file: a draft that differs (typed, or the file refreshed on
  // disk under an open edit) turns starting one off; marks still follow the
  // draft and open their threads where those are in the saved file.
  const hostMarks = lineCommentHost?.marks;
  const shownIsSaved = !fileEditing.editing || !displayedFile || fileEditing.draft === displayedFile.contents;
  const sourceBlock = shownIsSaved
    ? null
    : fileEditing.dirty ? CODE_LINE_REFUSALS.unsaved : CODE_LINE_REFUSALS.changedOnDisk;
  const lineComments = useMemo(
    () => (hostMarks ? { threads: codeLineThreads(hostMarks), blocked: sourceBlock } : undefined),
    [hostMarks, sourceBlock],
  );
  const lineCommentKind = fileType === "code" ? "code" : "block";
  const savedTruncated = displayedFile?.truncated === true;
  const codeLineComments = lineCommentHost && displayedFile
    ? {
        lineComments,
        onLineRangeComment: (
          range: { start: number; end: number },
          threadAliases?: readonly string[],
          quote?: string,
        ) => {
          if (!threadAliases?.length && sourceBlock) return;
          lineCommentHost.onFocus(codeLineFocus({
            path: lineCommentHost.path,
            contents: displayedFile.contents,
            range,
            marks: lineCommentHost.marks,
            kind: lineCommentKind,
            truncated: savedTruncated,
            ...(threadAliases?.length ? { threadAliases } : quote ? { quote } : {}),
          }));
        },
      }
    : {};
  // A panel opened before the draft changed hears the refusal too (checked at save).
  const hostOnSourceBlock = lineCommentHost?.onSourceBlock;
  useEffect(() => {
    if (!hostOnSourceBlock) return;
    hostOnSourceBlock(sourceBlock);
    return () => hostOnSourceBlock(null);
  }, [hostOnSourceBlock, sourceBlock]);
  // In the code view (source mode), a thread asked for elsewhere (the change
  // log) opens at its lines, and an open thread's panel follows its thread.
  const sourceShown = activeMode === "source";
  const hostFocus = lineCommentHost?.focus ?? null;
  const hostPath = lineCommentHost?.path ?? null;
  const hostOnFocus = lineCommentHost?.onFocus;
  const savedContents = lineCommentHost ? displayedFile?.contents : undefined;
  useEffect(() => {
    if (!sourceShown || !hostPath || !hostOnFocus || !hostMarks || savedContents === undefined) return;
    const next = syncedCodeLineFocus({
      focus: hostFocus, path: hostPath, contents: savedContents, marks: hostMarks, kind: lineCommentKind,
      truncated: savedTruncated,
    });
    if (next) hostOnFocus(next);
  }, [hostFocus, hostMarks, hostOnFocus, hostPath, lineCommentKind, savedContents, savedTruncated, sourceShown]);

  const setActiveViewMode = (mode: FileViewMode) => {
    if (!displayedFile) return;
    setViewModesByPath((current) => ({ ...current, [displayedFile.path]: mode }));
  };

  const beginEditing = () => {
    if (file && hasPreviewMode) {
      setViewModesByPath((current) => ({ ...current, [file.path]: "source" }));
    }
    void fileEditing.begin();
  };

  let mainContent: ReactNode;
  let status: ReactNode = null;

  if (loading) {
    mainContent = (
      <div role="status" aria-busy="true" aria-label="Loading file" className="lens-skeleton-doc">
        <Skeleton width="40%" height={14} />
        <Skeleton width="80%" height={10} />
        <Skeleton width="65%" height={10} />
        <Skeleton width="72%" height={10} />
      </div>
    );
  } else if (error) {
    // A failed read says so and offers the same read again (never a spinner).
    const retryPath = activePath;
    mainContent = (
      <EmptyState className="file-preview-error" title="Could not open file" body={error}>
        {retryPath && onOpenPath ? (
          <Button
            className="file-preview-retry"
            onClick={() => onOpenPath(retryPath)}
            size="xs"
            variant="secondary"
          >
            Try again
          </Button>
        ) : null}
      </EmptyState>
    );
  } else if (versionPreview && !versionPreview.result.exists) {
    mainContent = (
      <EmptyState
        title="File did not exist"
        body="This file was absent at the selected point in its history."
      />
    );
    status = <FilePreviewStatus file={displayedFile} />;
  } else if (versionPreview?.result.binary) {
    mainContent = (
      <EmptyState
        title="Binary version"
        body="This earlier binary version can be restored, but not previewed here."
      />
    );
    status = <FilePreviewStatus file={displayedFile} />;
  } else if (versionPreview && versionCompare && file) {
    mainContent = (
      <FileVersionCompare current={file} historical={versionPreview.file} />
    );
    status = <FilePreviewStatus file={versionPreview.file} />;
  } else if (displayedFile) {
    mainContent =
      fileType === "pdf" ? (
        <PdfFileViewer file={displayedFile} />
      ) : fileType === "image" ? (
        <ImageFileViewer file={displayedFile} />
      ) : isStubPreviewType(fileType) ? (
        <RoutedPreviewStub fileType={fileType} />
      ) : activeMode === "preview" ? (
          hasPreviewMode ? (
            fileType === "html" ? (
              <HtmlFilePreview contents={displayedFile.contents} path={displayedFile.path} />
            ) : (
              <MarkdownFilePreview
                contents={displayedFile.contents}
                comments={
                  !versionPreview && fileComments?.path === displayedFile.path ? fileComments : null
                }
              />
            )
          ) : (
            <Suspense
              fallback={
                <LoadingPlaceholder
                  className="code-editor-loading"
                  label="Loading editor..."
                />
              }
            >
              <CodeMirrorViewer
                contents={fileEditing.editing ? fileEditing.draft : displayedFile.contents}
                editable={editorWritable}
                onChange={editorWritable ? fileEditing.setDraft : undefined}
                onSave={editorWritable ? fileEditing.requestSave : undefined}
                path={displayedFile.path}
                {...codeLineComments}
              />
            </Suspense>
          )
        ) : (
          <Suspense
            fallback={
              <LoadingPlaceholder
                className="code-editor-loading"
                label="Loading editor..."
              />
            }
          >
            <CodeMirrorViewer
              contents={fileEditing.editing ? fileEditing.draft : displayedFile.contents}
              editable={editorWritable}
              onChange={editorWritable ? fileEditing.setDraft : undefined}
              onSave={editorWritable ? fileEditing.requestSave : undefined}
              path={displayedFile.path}
              {...codeLineComments}
            />
          </Suspense>
        );
    status = <FilePreviewStatus file={displayedFile} />;
  } else {
    mainContent = (
      <EmptyState
        title="Open a file"
        body="Enter an absolute path, or use the tree to open a file."
      />
    );
  }

  return (
    <div
      className="file-viewer file-preview"
      data-version-preview={versionPreview ? "true" : "false"}
      data-file-editing={fileEditing.editing ? "true" : "false"}
    >
      <OpenFileTabs
        paths={openPaths}
        activePath={activePath}
        treeOpen={treeOpen}
        onToggleTree={onToggleTree}
        onSelectFile={onSelectFile}
        onCloseFile={onCloseFile}
        onNewTab={onNewTab}
        syncedPaths={syncedPaths}
        readingPaths={readingPaths}
        onSyncFile={onSyncFile}
        onRemoveFromContext={onRemoveFromContext}
        hasFileVersions={hasFileVersions}
        onPrefetchFileVersions={onPrefetchFileVersions}
        onOpenFileVersions={onOpenFileVersions}
      />
      <AddressBar
        key={newFileTabActive ? "new-file-tab" : activePath ?? "empty-file-path"}
        ariaLabel="File path"
        autoFocus={newFileTabActive}
        copiedLabel="File path copied"
        copyLabel="Copy file path"
        errorMessage="Enter an absolute path."
        initialValue={activePath ?? file?.path ?? ""}
        onOpenDefault={onOpenDefault}
        onSubmit={(path) => onOpenPath?.(path)}
        openDefaultLabel="Open file in default application"
        placeholder="File path"
        submitLabel="Open file path"
        trailing={file ? (
          <div className="file-path-trailing-actions">
            {hasPreviewMode && !fileEditing.editing ? (
              <FileViewModeToggle
                viewMode={activeMode}
                onViewModeChange={setActiveViewMode}
              />
            ) : null}
            {!versionPreview && fileComments?.path === file.path && fileComments.marks.length > 0 ? (
              <IconButton
                aria-label="Changes to this commented file"
                className="file-preview-mode-toggle"
                onClick={() => fileComments.onFocus({ kind: "changes", path: file.path })}
                title="Changes to this commented file"
                type="button"
                variant="ghost"
              >
                <History className="file-preview-mode-glyph" />
              </IconButton>
            ) : null}
            {!versionPreview && !fileEditing.editing ? (
              <IconButton
                aria-label="Edit file"
                className="file-preview-edit-toggle"
                aria-busy={fileEditing.opening}
                disabled={
                  !canEditFile ||
                  file.binary ||
                  file.truncated ||
                  !onSaveFile ||
                  !onOpenFileEdit ||
                  fileEditing.opening ||
                  (fileEditing.hasPendingEdit && fileEditing.pendingPath !== file.path)
                }
                onClick={beginEditing}
                title={
                  !canEditFile || !onSaveFile || !onOpenFileEdit
                    ? "Editing is not available here"
                    : file.binary || file.truncated
                      ? "Only complete text files can be edited"
                      : fileEditing.hasPendingEdit && fileEditing.pendingPath !== file.path
                        ? `Finish editing ${fileName(fileEditing.pendingPath ?? "another file")} first`
                      : fileEditing.openError
                        ? fileEditing.openError
                      : fileEditWriter === "workspace"
                        ? "Edit file (saves to the file on disk)"
                        : "Edit file"
                }
                type="button"
                variant="ghost"
              >
                <Pencil className="file-preview-mode-glyph" />
              </IconButton>
            ) : null}
          </div>
        ) : null}
        validate={isAbsolutePath}
      />
      {versionPreview && onBackToCurrentVersion && onToggleVersionCompare && onBeginVersionRestore && onCancelVersionRestore && onConfirmVersionRestore ? (
        <FileVersionPreviewBar
          preview={versionPreview}
          compare={versionCompare}
          confirmingRestore={versionRestoreConfirmation}
          restorePending={versionRestorePending}
          onBack={onBackToCurrentVersion}
          onCompare={onToggleVersionCompare}
          onBeginRestore={onBeginVersionRestore}
          onCancelRestore={onCancelVersionRestore}
          onConfirmRestore={onConfirmVersionRestore}
        />
      ) : null}
      {/* Pane-local: an earlier visit's unsaved text stays recoverable whatever
          file (or none) is shown now. It has no editor and no Save. */}
      {fileEditing.retiredDrafts.map((kept) => (
        <div className="file-edit-bar" data-retired-draft={kept.path} key={kept.id} role="status">
          <div className="file-edit-label">
            <Pencil aria-hidden="true" size={13} />
            <span>
              Unsaved text for {kept.name} from an earlier visit (another chat or pane) is kept.
              It cannot be saved from here.
            </span>
          </div>
          <div className="file-edit-actions">
            <Button
              aria-label="Discard kept text"
              disabled={kept.pending}
              onClick={() => fileEditing.discardRetired(kept.id)}
              title={kept.pending ? "Its save is still in progress" : undefined}
              size="xs"
              variant="ghost"
            >
              Discard
            </Button>
            <Button
              aria-label="Copy kept text"
              onClick={() => void navigator.clipboard?.writeText(kept.text)}
              size="xs"
              variant="primary"
            >
              Copy text
            </Button>
          </div>
        </div>
      ))}
      {!fileEditing.editing && fileEditing.diskChoice && file ? (
        <div className="file-edit-bar" role="status">
          <div className="file-edit-label">
            <Pencil aria-hidden="true" size={13} />
            <span>{fileEditing.diskChoice}</span>
          </div>
          <div className="file-edit-actions">
            <Button onClick={fileEditing.dismissDiskChoice} size="xs" variant="ghost">
              Not now
            </Button>
            <Button
              onClick={() => void fileEditing.editOnDisk()}
              size="xs"
              title={`Edit ${fileName(file.path)} and save it straight to disk, without the chat`}
              variant="primary"
            >
              Edit on disk
            </Button>
          </div>
        </div>
      ) : null}
      {fileEditing.editing && file ? (
        <FileEditBar
          confirmingSave={fileEditing.confirmingSave}
          dirty={fileEditing.dirty}
          error={fileEditing.error}
          fileName={fileName(file.path)}
          savePending={fileEditing.savePending}
          writer={fileEditing.writer}
          busy={fileEditing.opening}
          onChooseWorkspaceSave={
            fileEditing.canChooseWorkspaceSave
              ? () => void fileEditing.chooseWorkspaceSave()
              : undefined
          }
          onCancel={() => fileEditing.cancel()}
          onCancelSave={fileEditing.cancelSaveConfirmation}
          onConfirmSave={() => void fileEditing.confirmSave()}
          onRequestSave={() => fileEditing.requestSave()}
        />
      ) : null}
      <div
        className="file-preview-body"
        data-file-tree-open={sidePaneOpen ? "true" : "false"}
        data-version-history-open={versionHistoryOpen ? "true" : "false"}
      >
        <div className="file-preview-main">{mainContent}</div>
        {treeResizeHandle}
        {treePane}
      </div>
      <LocalhostTracker entries={localhostEntries} />
      {status}
    </div>
  );
}

function FileViewModeToggle({
  viewMode,
  onViewModeChange,
}: {
  viewMode: FileViewMode;
  onViewModeChange: (mode: FileViewMode) => void;
}) {
  return (
    <IconButton
      aria-label={
        viewMode === "preview" ? "Switch to source view" : "Switch to preview"
      }
      className="file-preview-mode-toggle"
      onClick={() => onViewModeChange(viewMode === "preview" ? "source" : "preview")}
      title={viewMode === "preview" ? "Switch to source view" : "Switch to preview"}
      type="button"
      variant="ghost"
    >
      {viewMode === "preview" ? (
        <Code2 className="file-preview-mode-glyph" />
      ) : (
        <FileText className="file-preview-mode-glyph" />
      )}
    </IconButton>
  );
}

function FilePreviewStatus({ file }: { file: WorkspaceFileReadResult | null }) {
  return (
    <div className="file-preview-status-bar" aria-live="polite">
      {file ? (
        <span>
          {file.lines} lines · {file.tokens} tokens
          {file.truncated ? " · truncated" : ""}
          {file.binary ? " · binary preview" : ""}
        </span>
      ) : (
        <span>No file</span>
      )}
    </div>
  );
}

function OpenFileTabs({
  paths,
  activePath,
  treeOpen,
  onToggleTree,
  onSelectFile,
  onCloseFile,
  onNewTab,
  syncedPaths,
  readingPaths,
  onSyncFile,
  onRemoveFromContext,
  hasFileVersions,
  onPrefetchFileVersions,
  onOpenFileVersions,
}: {
  paths: readonly string[];
  activePath: string | null;
  treeOpen: boolean;
  onToggleTree: () => void;
  onSelectFile: (path: string) => void;
  onCloseFile: (path: string) => void;
  onNewTab?: () => void;
  syncedPaths?: Set<string>;
  readingPaths?: Set<string>;
  onSyncFile?: (path: string) => Promise<void>;
  onRemoveFromContext?: (path: string) => Promise<void>;
  hasFileVersions?: (path: string) => boolean;
  onPrefetchFileVersions?: (path: string) => void;
  onOpenFileVersions?: (path: string) => void;
}) {
  const hasContextMenu = Boolean(
    (syncedPaths && onSyncFile && onRemoveFromContext) || onOpenFileVersions,
  );
  const items: TabStripItem[] = paths.map((path) => {
    const inContext = Boolean(syncedPaths?.has(path));
    const isReading = Boolean(readingPaths?.has(path));
    const label = (
      <>
        <FileText size={13} />
        {(inContext || isReading) ? (
          <span
            aria-label={isReading ? "Agent is reading" : "In agent context"}
            className={isReading ? "file-context-eye file-context-eye--reading" : "file-context-eye"}
            title={isReading ? "Agent is reading" : "In agent context"}
          >
            <Eye size={10} aria-hidden="true" />
          </span>
        ) : null}
        <span>{fileName(path)}</span>
        <span className="file-preview-tab-meta">{fileExtension(path)}</span>
      </>
    );
    const action = (
      <IconButton
        aria-label={`Close ${fileName(path)}`}
        className="file-preview-tab-close"
        onClick={(event) => {
          event.stopPropagation();
          onCloseFile(path);
        }}
        title={`Close ${fileName(path)}`}
        type="button"
        variant="ghost"
      >
        <X size={12} />
      </IconButton>
    );
    const item: TabStripItem = {
      action,
      className: "file-preview-tab lens-button",
      id: path,
      label,
      shellClassName: "file-preview-tab-shell",
      title: path,
    };
    if (!hasContextMenu) {
      return item;
    }
    const synced = Boolean(syncedPaths?.has(path));
    const canSync = Boolean(syncedPaths && onSyncFile && onRemoveFromContext);
    const canOpenVersions = Boolean(hasFileVersions?.(path));
    return {
      ...item,
      wrap: (node) => (
        <ContextMenu
          key={path}
          onOpenChange={(open) => {
            if (open) onPrefetchFileVersions?.(path);
          }}
        >
          <ContextMenuTrigger asChild>{node}</ContextMenuTrigger>
          <ContextMenuContent>
            {canSync && synced ? (
              <ContextMenuItem
                variant="destructive"
                onSelect={() => void onRemoveFromContext?.(path)}
              >
                Remove from context
              </ContextMenuItem>
            ) : canSync ? (
              <ContextMenuItem onSelect={() => void onSyncFile?.(path)}>
                Sync to context
              </ContextMenuItem>
            ) : null}
            {canSync && canOpenVersions ? <ContextMenuSeparator /> : null}
            {canOpenVersions ? (
              <ContextMenuItem onSelect={() => onOpenFileVersions?.(path)}>
                File versions…
              </ContextMenuItem>
            ) : null}
          </ContextMenuContent>
        </ContextMenu>
      ),
    };
  });

  return (
    <div className="file-preview-tabs lens-tab-strip" aria-label="Open files">
      <TabStrip
        activeId={activePath}
        ariaLabel="Open files"
        className="file-preview-tab-list"
        items={items}
        onSelect={onSelectFile}
        trailingAction={
          <IconButton
            aria-label="New file tab"
            className="file-preview-new-tab"
            onClick={onNewTab}
            title="New file tab"
            type="button"
            variant="ghost"
          >
            <Plus size={14} />
          </IconButton>
        }
      />
      <div className="file-preview-tab-actions">
        <IconButton
          aria-pressed={treeOpen}
          aria-label={treeOpen ? "Hide file tree" : "Show file tree"}
          className="file-preview-tree-toggle"
          onClick={onToggleTree}
          title={treeOpen ? "Hide file tree" : "Show file tree"}
          type="button"
          variant="ghost"
        >
          <Search className="file-preview-mode-glyph" />
        </IconButton>
      </div>
    </div>
  );
}

function FileVersionCompare({
  current,
  historical,
}: {
  current: WorkspaceFileReadResult;
  historical: WorkspaceFileReadResult;
}) {
  return (
    <div className="file-version-compare" aria-label="Compare file versions">
      <section>
        <header>Current</header>
        <Suspense fallback={<LoadingPlaceholder className="code-editor-loading" label="Loading current file…" />}>
          <CodeMirrorViewer contents={current.contents} path={current.path} />
        </Suspense>
      </section>
      <section>
        <header>Earlier version</header>
        <Suspense fallback={<LoadingPlaceholder className="code-editor-loading" label="Loading earlier version…" />}>
          <CodeMirrorViewer contents={historical.contents} path={historical.path} />
        </Suspense>
      </section>
    </div>
  );
}

function MarkdownFilePreview({
  contents,
  comments,
}: {
  contents: string;
  comments?: FileReaderComments | null;
}) {
  if (comments) {
    return (
      <FileCommentMarks
        path={comments.path}
        contents={contents}
        marks={comments.marks}
        focus={comments.focus}
        onFocus={comments.onFocus}
        readOnly={comments.readOnly}
        scrollClassName="markdown-file-preview markdown-body"
      >
        <SourceMappedMarkdown markdown={contents} />
      </FileCommentMarks>
    );
  }
  return (
    <div className="markdown-file-preview markdown-body">
      <StreamdownMarkdown content={contents} plugins={{ math: katexMathPlugin }} />
    </div>
  );
}

function HtmlFilePreview({ contents, path }: { contents: string; path: string }) {
  return (
    <iframe
      className="html-file-preview"
      sandbox=""
      srcDoc={contents}
      title={`${fileName(path)} HTML preview`}
    />
  );
}

function RoutedPreviewStub({ fileType }: { fileType: FileDomainType }) {
  const copy = stubCopy(fileType);
  return (
    <div className="routed-preview-stub">
      <strong>{copy.title}</strong>
      <span>{copy.body}</span>
    </div>
  );
}

function LocalhostTracker({ entries }: { entries: LocalhostTrackerEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <div className="localhost-tracker" aria-label="Localhost tracker">
      <strong>Localhost tracker</strong>
      <div className="localhost-tracker-list">
        {entries.map((entry) => (
          <div className="localhost-tracker-row" key={entry.port}>
            <span className="localhost-tracker-port">:{entry.port}</span>
            <span>{entry.owner}</span>
            <span>{entry.purpose}</span>
            {entry.pid ? <span>pid {entry.pid}</span> : null}
          </div>
        ))}
      </div>
    </div>
  );
}

function isFilesRoute(route: ContentRoute): route is Extract<ContentRoute, { domain: "files" }> {
  return typeof route !== "string";
}

function isStubPreviewType(fileType: FileDomainType): boolean {
  return (
    fileType === "document" ||
    fileType === "spreadsheet" ||
    fileType === "presentation"
  );
}

function stubCopy(fileType: FileDomainType): { title: string; body: string } {
  switch (fileType) {
    case "document":
      return { title: "Document preview", body: "Univer Docs / officecli viewer pending" };
    case "spreadsheet":
      return { title: "Spreadsheet preview", body: "Univer Sheets editor pending" };
    case "presentation":
      return { title: "Presentation preview", body: "Univer Slides / officecli viewer pending" };
    default:
      return { title: "Preview", body: "preview pending" };
  }
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function fileExtension(path: string): string {
  const name = fileName(path);
  const extension = name.includes(".") ? name.split(".").pop() : "";
  return extension ? extension.toUpperCase() : "TXT";
}
