import { lazy, Suspense, useMemo, useState, type ReactNode } from "react";
import { Code2, Eye, FileText, Plus, Search, X } from "lucide-react";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { katexMathPlugin } from "@/ui/features/chat/rendering/katexMathPlugin";
import { EmptyState, LoadingPlaceholder } from "@/ui/design/patterns";
import { IconButton, Skeleton } from "@/ui/design/primitives";
import { TabStrip, type TabStripItem } from "@/ui/design/patterns/navigation/TabStrip";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/ui/design/primitives/overlays";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { contentTypeFor, type ContentRoute, type FileDomainType } from "./browserTabs";
import { AddressBar } from "./AddressBar";
import { PdfFileViewer } from "./PdfFileViewer";
import { ImageFileViewer } from "./ImageFileViewer";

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
  onOpenDefault,
  newFileTabActive = false,
  onNewTab,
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
  onOpenDefault?: (path: string) => Promise<void> | void;
  newFileTabActive?: boolean;
  onNewTab?: () => void;
  syncedPaths?: Set<string>;
  readingPaths?: Set<string>;
  localhostEntries?: LocalhostTrackerEntry[];
  onSyncFile?: (path: string) => Promise<void>;
  onRemoveFromContext?: (path: string) => Promise<void>;
}) {
  const [viewModesByPath, setViewModesByPath] = useState<Record<string, FileViewMode>>({});
  const contentType = useMemo(() => contentTypeFor(file?.path ?? ""), [file?.path]);
  const fileType = isFilesRoute(contentType) ? contentType.fileType : "code";
  const hasPreviewMode = fileType === "markdown" || fileType === "html";
  const activeMode: FileViewMode =
    file && hasPreviewMode ? viewModesByPath[file.path] ?? "preview" : "source";

  const setActiveViewMode = (mode: FileViewMode) => {
    if (!file) return;
    setViewModesByPath((current) => ({ ...current, [file.path]: mode }));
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
    mainContent = <EmptyState title="Could not open file" body={error} />;
  } else if (file) {
    mainContent =
      fileType === "pdf" ? (
        <PdfFileViewer file={file} />
      ) : fileType === "image" ? (
        <ImageFileViewer file={file} />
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
    status = <FilePreviewStatus file={file} />;
  } else {
    mainContent = (
      <EmptyState
        title="Open a file"
        body="Enter an absolute path, or use the tree to open a file."
      />
    );
  }

  return (
    <div className="file-viewer file-preview">
      <OpenFileTabs
        files={openFiles}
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
        trailing={
          file && hasPreviewMode ? (
            <FileViewModeToggle
              viewMode={activeMode}
              onViewModeChange={setActiveViewMode}
            />
          ) : null
        }
        validate={isAbsolutePath}
      />
      <div
        className="file-preview-body"
        data-file-tree-open={treeOpen ? "true" : "false"}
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
  files,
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
}: {
  files: WorkspaceFileReadResult[];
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
}) {
  const hasContextMenu = Boolean(syncedPaths && onSyncFile && onRemoveFromContext);
  const items: TabStripItem[] = files.map((openFile) => {
    const inContext = Boolean(syncedPaths?.has(openFile.path));
    const isReading = Boolean(readingPaths?.has(openFile.path));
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
        <span>{fileName(openFile.path)}</span>
        <span className="file-preview-tab-meta">{fileExtension(openFile.path)}</span>
      </>
    );
    const action = (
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
    );
    const item: TabStripItem = {
      action,
      className: "file-preview-tab lens-button",
      id: openFile.path,
      label,
      shellClassName: "file-preview-tab-shell",
      title: openFile.path,
    };
    if (!hasContextMenu || !syncedPaths || !onSyncFile || !onRemoveFromContext) {
      return item;
    }
    const synced = syncedPaths.has(openFile.path);
    return {
      ...item,
      wrap: (node) => (
        <ContextMenu key={openFile.path}>
          <ContextMenuTrigger asChild>{node}</ContextMenuTrigger>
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
      />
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
