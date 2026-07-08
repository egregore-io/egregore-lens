import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import { Code2, Eye, FileText, Search, X } from "lucide-react";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { katexMathPlugin } from "@/ui/features/chat/rendering/katexMathPlugin";
import { EmptyState, LoadingPlaceholder } from "@/ui/design/patterns";
import { Button, IconButton, Input, Skeleton } from "@/ui/design/primitives";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/ui/design/primitives/overlays";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { contentTypeFor, type ContentRoute, type FileDomainType } from "./browserTabs";
import { PdfFileViewer } from "./PdfFileViewer";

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
  openFiles,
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
  syncedPaths,
  readingPaths,
  localhostEntries = [],
  onSyncFile,
  onRemoveFromContext,
}: {
  file: WorkspaceFileReadResult | null;
  openFiles: WorkspaceFileReadResult[];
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
  syncedPaths?: Set<string>;
  readingPaths?: Set<string>;
  localhostEntries?: LocalhostTrackerEntry[];
  onSyncFile?: (path: string) => Promise<void>;
  onRemoveFromContext?: (path: string) => Promise<void>;
}) {
  const [viewModesByPath, setViewModesByPath] = useState<Record<string, FileViewMode>>({});
  const [pathDraft, setPathDraft] = useState(activePath ?? "");
  const [pathError, setPathError] = useState<string | null>(null);
  const contentType = useMemo(() => contentTypeFor(file?.path ?? ""), [file?.path]);
  const fileType = isFilesRoute(contentType) ? contentType.fileType : "code";
  const hasPreviewMode = fileType === "markdown" || fileType === "html";
  const activeMode: FileViewMode =
    file && hasPreviewMode ? viewModesByPath[file.path] ?? "preview" : "source";

  useEffect(() => {
    setPathDraft(activePath ?? file?.path ?? "");
    setPathError(null);
  }, [activePath, file?.path]);

  const setActiveViewMode = (mode: FileViewMode) => {
    if (!file) return;
    setViewModesByPath((current) => ({ ...current, [file.path]: mode }));
  };

  const submitPath = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextPath = pathDraft.trim();
    if (!isAbsolutePath(nextPath)) {
      setPathError("Enter an absolute path.");
      return;
    }
    setPathError(null);
    onOpenPath?.(nextPath);
  };

  let mainContent: ReactNode;
  let header: ReactNode = <FilePreviewHeader />;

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
    mainContent = <EmptyState title="Could not open file" body={error} />;
  } else if (file) {
    header = (
      <FilePreviewHeader
        file={file}
        canPreview={hasPreviewMode}
        viewMode={activeMode}
        onViewModeChange={setActiveViewMode}
      />
    );
    mainContent =
      fileType === "pdf" ? (
        <PdfFileViewer file={file} />
      ) : isStubPreviewType(fileType) ? (
        <RoutedPreviewStub fileType={fileType} />
      ) : activeMode === "preview" ? (
          hasPreviewMode ? (
            fileType === "html" ? (
              <HtmlFilePreview contents={file.contents} path={file.path} />
            ) : (
              <MarkdownFilePreview contents={file.contents} />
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
              <CodeMirrorViewer contents={file.contents} path={file.path} />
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
            <CodeMirrorViewer contents={file.contents} path={file.path} />
          </Suspense>
        );
  } else {
    mainContent = (
      <EmptyState
        title="No file open"
        body="Select a file from the tree to preview it here."
      />
    );
  }

  return (
    <div className="file-viewer file-preview">
      <form className="file-path-bar" onSubmit={submitPath}>
        <Input
          aria-label="File path"
          value={pathDraft}
          onChange={(event) => setPathDraft(event.target.value)}
          placeholder="/absolute/path/to/file"
        />
        <Button type="submit" variant="ghost">Open</Button>
        {pathError ? <span className="file-path-error">{pathError}</span> : null}
      </form>
      <OpenFileTabs
        files={openFiles}
        activePath={activePath}
        treeOpen={treeOpen}
        onToggleTree={onToggleTree}
        onSelectFile={onSelectFile}
        onCloseFile={onCloseFile}
        syncedPaths={syncedPaths}
        readingPaths={readingPaths}
        onSyncFile={onSyncFile}
        onRemoveFromContext={onRemoveFromContext}
      />
      {header}
      <div
        className="file-preview-body"
        data-file-tree-open={treeOpen ? "true" : "false"}
      >
        <div className="file-preview-main">{mainContent}</div>
        {treeResizeHandle}
        {treePane}
      </div>
      <LocalhostTracker entries={localhostEntries} />
      <FilePreviewStatus file={file} />
    </div>
  );
}

function FilePreviewHeader({
  file,
  canPreview = false,
  viewMode = "source",
  onViewModeChange,
}: {
  file?: WorkspaceFileReadResult | null;
  canPreview?: boolean;
  viewMode?: FileViewMode;
  onViewModeChange?: (mode: FileViewMode) => void;
}) {
  return (
    <div className="file-preview-header">
      <div className="file-preview-title">
        {file ? (
          <>
            <strong title={file.path}>{file.path}</strong>
          </>
        ) : (
          <span className="file-preview-title-placeholder">No file selected</span>
        )}
      </div>
      <div className="file-preview-actions">
        {canPreview && onViewModeChange ? (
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
        ) : null}
      </div>
    </div>
  );
}

function FilePreviewStatus({
  file,
}: {
  file: WorkspaceFileReadResult | null;
}) {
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
  files,
  activePath,
  treeOpen,
  onToggleTree,
  onSelectFile,
  onCloseFile,
  syncedPaths,
  readingPaths,
  onSyncFile,
  onRemoveFromContext,
}: {
  files: WorkspaceFileReadResult[];
  activePath: string | null;
  treeOpen: boolean;
  onToggleTree: () => void;
  onSelectFile: (path: string) => void;
  onCloseFile: (path: string) => void;
  syncedPaths?: Set<string>;
  readingPaths?: Set<string>;
  onSyncFile?: (path: string) => Promise<void>;
  onRemoveFromContext?: (path: string) => Promise<void>;
}) {
  const hasContextMenu = Boolean(syncedPaths && onSyncFile && onRemoveFromContext);

  return (
    <div className="file-preview-tabs" aria-label="Open files">
      <div className="file-preview-tab-list">
        {files.map((openFile) => {
          const inContext = Boolean(syncedPaths?.has(openFile.path));
          const isReading = Boolean(readingPaths?.has(openFile.path));
          const tabContent = (
            <div
              className="file-preview-tab"
              data-active={openFile.path === activePath}
              title={openFile.path}
            >
              <Button
                type="button"
                className="file-preview-tab-button"
                onClick={() => onSelectFile(openFile.path)}
                variant="ghost"
              >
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
                <span>{fileName(openFile.path)}</span>
                <span className="file-preview-tab-meta">{fileExtension(openFile.path)}</span>
              </Button>
              <IconButton
                aria-label={`Close ${fileName(openFile.path)}`}
                className="file-preview-tab-close"
                onClick={(event) => {
                  event.stopPropagation();
                  onCloseFile(openFile.path);
                }}
                title={`Close ${fileName(openFile.path)}`}
                type="button"
                variant="ghost"
              >
                <X size={12} />
              </IconButton>
            </div>
          );

          if (!hasContextMenu || !syncedPaths || !onSyncFile || !onRemoveFromContext) {
            return <div key={openFile.path}>{tabContent}</div>;
          }

          const synced = syncedPaths.has(openFile.path);
          return (
            <ContextMenu key={openFile.path}>
              <ContextMenuTrigger asChild>{tabContent}</ContextMenuTrigger>
              <ContextMenuContent>
                {synced ? (
                  <ContextMenuItem
                    variant="destructive"
                    onSelect={() => void onRemoveFromContext(openFile.path)}
                  >
                    Remove from context
                  </ContextMenuItem>
                ) : (
                  <ContextMenuItem onSelect={() => void onSyncFile(openFile.path)}>
                    Sync to context
                  </ContextMenuItem>
                )}
              </ContextMenuContent>
            </ContextMenu>
          );
        })}
      </div>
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

function MarkdownFilePreview({ contents }: { contents: string }) {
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
    fileType === "presentation" ||
    fileType === "image"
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
    case "image":
      return { title: "Image preview", body: "image viewer pending" };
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
