import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowRight, Code2, Eye, FileText, Search, X } from "lucide-react";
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
import { contentTypeFor, type BrowserTab, type ContentRoute, type FileDomainType } from "./browserTabs";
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
  onOpenAddress,
  webTabs = [],
  activeWebTabId,
  onSelectWebTab,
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
  onOpenAddress?: (address: string) => void;
  webTabs?: BrowserTab[];
  activeWebTabId?: string | null;
  onSelectWebTab?: (id: string) => void;
  syncedPaths?: Set<string>;
  readingPaths?: Set<string>;
  localhostEntries?: LocalhostTrackerEntry[];
  onSyncFile?: (path: string) => Promise<void>;
  onRemoveFromContext?: (path: string) => Promise<void>;
}) {
  const [viewModesByPath, setViewModesByPath] = useState<Record<string, FileViewMode>>({});
  const [addressDraft, setAddressDraft] = useState(activePath ?? "");
  const [addressError, setAddressError] = useState<string | null>(null);
  const activeWebTab = webTabs.find((tab) => tab.id === activeWebTabId) ?? null;
  const contentType = useMemo(() => contentTypeFor(file?.path ?? ""), [file?.path]);
  const fileType = isFilesRoute(contentType) ? contentType.fileType : "code";
  const hasPreviewMode = fileType === "markdown" || fileType === "html";
  const activeMode: FileViewMode =
    file && hasPreviewMode ? viewModesByPath[file.path] ?? "preview" : "source";

  useEffect(() => {
    setAddressDraft(activeWebTab?.source.url ?? activePath ?? file?.path ?? "");
    setAddressError(null);
  }, [activePath, activeWebTab?.source.url, file?.path]);

  const setActiveViewMode = (mode: FileViewMode) => {
    if (!file) return;
    setViewModesByPath((current) => ({ ...current, [file.path]: mode }));
  };

  const submitAddress = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextAddress = addressDraft.trim();
    if (!isAbsolutePath(nextAddress) && !isLikelyUrl(nextAddress)) {
      setAddressError("Enter an absolute path or URL.");
      return;
    }
    setAddressError(null);
    onOpenAddress?.(nextAddress);
  };

  let mainContent: ReactNode;
  let header: ReactNode = null;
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
  } else if (activeWebTab) {
    header = <WebPreviewHeader tab={activeWebTab} />;
    mainContent = <WebPreview tab={activeWebTab} />;
    status = <FilePreviewStatus file={null} webTab={activeWebTab} />;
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
    status = <FilePreviewStatus file={file} />;
  } else {
    mainContent = (
      <EmptyState
        title="Open a page"
        body="Enter an absolute path or URL, or use the tree to open a file."
      />
    );
  }

  return (
    <div className="file-viewer file-preview">
      <form className="file-path-bar" onSubmit={submitAddress}>
        <Input
          aria-label="Path or URL"
          value={addressDraft}
          onChange={(event) => setAddressDraft(event.target.value)}
          placeholder="Path or URL"
        />
        <Button
          aria-label="Open path or URL"
          className="file-path-submit"
          title="Open path or URL"
          type="submit"
          variant="ghost"
        >
          <ArrowRight size={14} />
          <span>Open</span>
        </Button>
        {addressError ? <span className="file-path-error">{addressError}</span> : null}
      </form>
      <OpenFileTabs
        files={openFiles}
        activePath={activePath}
        activeWebTabId={activeWebTabId}
        webTabs={webTabs}
        treeOpen={treeOpen}
        onToggleTree={onToggleTree}
        onSelectFile={onSelectFile}
        onSelectWebTab={onSelectWebTab}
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
      {status}
    </div>
  );
}

function WebPreviewHeader({ tab }: { tab: BrowserTab }) {
  return (
    <div className="file-preview-header">
      <div className="file-preview-title">
        <strong title={tab.source.url}>{tab.title}</strong>
      </div>
      <div className="file-preview-actions" />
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
  webTab,
}: {
  file: WorkspaceFileReadResult | null;
  webTab?: BrowserTab | null;
}) {
  return (
    <div className="file-preview-status-bar" aria-live="polite">
      {webTab ? (
        <span>{webTab.source.url}</span>
      ) : file ? (
        <span>
          {file.lines} lines · {file.tokens} tokens
          {file.truncated ? " · truncated" : ""}
          {file.binary ? " · binary preview" : ""}
        </span>
      ) : (
        <span>No page</span>
      )}
    </div>
  );
}

function OpenFileTabs({
  files,
  activePath,
  webTabs,
  activeWebTabId,
  treeOpen,
  onToggleTree,
  onSelectFile,
  onSelectWebTab,
  onCloseFile,
  syncedPaths,
  readingPaths,
  onSyncFile,
  onRemoveFromContext,
}: {
  files: WorkspaceFileReadResult[];
  activePath: string | null;
  webTabs?: BrowserTab[];
  activeWebTabId?: string | null;
  treeOpen: boolean;
  onToggleTree: () => void;
  onSelectFile: (path: string) => void;
  onSelectWebTab?: (id: string) => void;
  onCloseFile: (path: string) => void;
  syncedPaths?: Set<string>;
  readingPaths?: Set<string>;
  onSyncFile?: (path: string) => Promise<void>;
  onRemoveFromContext?: (path: string) => Promise<void>;
}) {
  const hasContextMenu = Boolean(syncedPaths && onSyncFile && onRemoveFromContext);

  return (
    <>
    <div className="file-preview-tabs lens-tab-strip" aria-label="Open pages">
      <div className="file-preview-tab-list" role="tablist" aria-label="Open pages">
        {files.map((openFile) => {
          const inContext = Boolean(syncedPaths?.has(openFile.path));
          const isReading = Boolean(readingPaths?.has(openFile.path));
          const tabContent = (
            <div className="file-preview-tab-shell">
              <Button
                aria-selected={openFile.path === activePath && !activeWebTabId}
                className="file-preview-tab lens-button"
                data-active={openFile.path === activePath && !activeWebTabId}
                onClick={() => onSelectFile(openFile.path)}
                role="tab"
                title={openFile.path}
                type="button"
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
        {webTabs && webTabs.length > 0 ? (
          <div className="file-preview-tab-shell">
            <Button
              aria-selected={Boolean(activeWebTabId)}
              className="file-preview-tab lens-button"
              data-active={Boolean(activeWebTabId)}
              onClick={() => onSelectWebTab?.(activeWebTabId ?? webTabs[0]?.id)}
              role="tab"
              title="Web"
              type="button"
              variant="ghost"
            >
              <FileText size={13} />
              <span>Web</span>
              <span className="file-preview-tab-meta">URL</span>
            </Button>
          </div>
        ) : null}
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
    {webTabs && webTabs.length > 0 ? (
      <div className="file-preview-web-tabs" role="tablist" aria-label="Open websites">
        {webTabs.map((tab) => (
          <Button
            aria-selected={tab.id === activeWebTabId}
            className="file-preview-web-tab"
            data-active={tab.id === activeWebTabId}
            key={tab.id}
            onClick={() => onSelectWebTab?.(tab.id)}
            role="tab"
            title={tab.source.url}
            type="button"
            variant="ghost"
          >
            {tab.title}
          </Button>
        ))}
      </div>
    ) : null}
    </>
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

function WebPreview({ tab }: { tab: BrowserTab }) {
  return (
    <div className="routed-preview-stub">
      <strong>URL tab shell</strong>
      <span>{tab.source.url}</span>
      <span>Native web guest rendering lands in the WebContentsView slice.</span>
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

function isLikelyUrl(value: string): boolean {
  if (!value.trim()) return false;
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function fileExtension(path: string): string {
  const name = fileName(path);
  const extension = name.includes(".") ? name.split(".").pop() : "";
  return extension ? extension.toUpperCase() : "TXT";
}
