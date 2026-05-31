import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { FileText, X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { EmptyState } from "@/ui/design/patterns";
import { Button, IconButton } from "@/ui/design/primitives";
import type { WorkspaceFileReadResult } from "@/lib/types";

const CodeMirrorViewer = lazy(() => import("@/ui/features/editor/CodeMirrorViewer"));
type FileViewMode = "preview" | "source";

export function FileViewer({
  file,
  openFiles,
  activePath,
  loading,
  error,
  onSelectFile,
  onCloseFile,
}: {
  file: WorkspaceFileReadResult | null;
  openFiles: WorkspaceFileReadResult[];
  activePath: string | null;
  loading: boolean;
  error: string | null;
  onSelectFile: (path: string) => void;
  onCloseFile: (path: string) => void;
}) {
  const [viewMode, setViewMode] = useState<FileViewMode>("preview");
  const isMarkdown = useMemo(() => isMarkdownPath(file?.path ?? ""), [file?.path]);

  useEffect(() => {
    setViewMode("preview");
  }, [file?.path]);

  if (loading) {
    return (
      <div className="file-viewer">
        <EmptyState title="Loading file" body="Reading preview from Egregore." />
      </div>
    );
  }

  if (error) {
    return (
      <div className="file-viewer">
        <EmptyState title="Could not open file" body={error} />
      </div>
    );
  }

  if (file) {
    const activeMode: FileViewMode = isMarkdown ? viewMode : "source";

    return (
      <div className="file-viewer file-preview">
        <OpenFileTabs
          files={openFiles}
          activePath={activePath}
          onSelectFile={onSelectFile}
          onCloseFile={onCloseFile}
        />
        <div className="file-preview-header">
          <div className="file-preview-title">
            <strong title={file.path}>{file.path}</strong>
            <span>
              {file.lines} lines · {file.tokens} tokens
              {file.truncated ? " · truncated" : ""}
              {file.binary ? " · binary preview" : ""}
            </span>
          </div>
          {isMarkdown ? (
            <div className="file-preview-mode" aria-label="Markdown view mode">
              <Button
                type="button"
                className="file-preview-mode-button"
                data-active={activeMode === "preview"}
                onClick={() => setViewMode("preview")}
                variant="ghost"
              >
                Preview
              </Button>
              <Button
                type="button"
                className="file-preview-mode-button"
                data-active={activeMode === "source"}
                onClick={() => setViewMode("source")}
                variant="ghost"
              >
                Source
              </Button>
            </div>
          ) : null}
        </div>
        {activeMode === "preview" ? (
          <MarkdownFilePreview contents={file.contents} />
        ) : (
          <Suspense fallback={<div className="code-editor-loading">Loading editor...</div>}>
            <CodeMirrorViewer contents={file.contents} path={file.path} />
          </Suspense>
        )}
      </div>
    );
  }

  return (
    <div className="file-viewer">
      <EmptyState
        title="No file open"
        body="Pick a file from the file list to preview it here."
      />
    </div>
  );
}

function OpenFileTabs({
  files,
  activePath,
  onSelectFile,
  onCloseFile,
}: {
  files: WorkspaceFileReadResult[];
  activePath: string | null;
  onSelectFile: (path: string) => void;
  onCloseFile: (path: string) => void;
}) {
  if (files.length === 0) return null;

  return (
    <div className="file-preview-tabs" aria-label="Open files">
      {files.map((openFile) => (
        <div
          key={openFile.path}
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
      ))}
    </div>
  );
}

function MarkdownFilePreview({ contents }: { contents: string }) {
  return (
    <div className="markdown-file-preview">
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]}>
        {contents}
      </ReactMarkdown>
    </div>
  );
}

function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(path);
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function fileExtension(path: string): string {
  const name = fileName(path);
  const extension = name.includes(".") ? name.split(".").pop() : "";
  return extension ? extension.toUpperCase() : "TXT";
}
