import { useEffect, useState } from "react";
import {
  ChevronDown,
  ExternalLink,
  FileCode2,
  FilePlus2,
  RotateCcw,
} from "lucide-react";
import { ChatDockRow, type ChatDockEntryProps } from "./ChatDock";
import {
  Button,
  IconButton,
} from "@/ui/design/primitives";
import { EmptyState } from "@/ui/design/patterns";
import { useLayoutMax } from "@/stores/workbench/layout";
import { useChatPort } from "@/stores/session/sessions";
import { useScaffoldState } from "@/stores/ai/scaffolds";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import type { FileBlock, FileManagerState } from "@/lib/types";

// Shows "N file(s) changed +X -Y" when the file_manager scaffold reports
// modified files for the active turn. Opening it expands into a compact
// Codex-shaped diff preview without moving the user out of chat.

export function ChangesDockRow({ dismiss }: ChatDockEntryProps) {
  const summary = useDiffSummary();
  const [open, setOpen] = useState(false);
  const { sideOpen, toggleSide } = useLayoutMax();

  useEffect(() => {
    if (!summary) setOpen(false);
  }, [summary]);

  if (!summary) return null;

  const openReview = () => {
    if (!sideOpen) toggleSide();
    const activate = () => {
      requestPaneActivation(FILES_SURFACE_ID);
    };
    activate();
    window.requestAnimationFrame(() => {
      activate();
      window.requestAnimationFrame(activate);
    });
  };

  if (!open) {
    return (
      <ChatDockRow
        icon={<FilePlus2 className="lens-dock-icon" />}
        onDismiss={dismiss}
        onOpen={() => setOpen(true)}
      >
        <span>
          {summary.fileCount} file{summary.fileCount === 1 ? "" : "s"} changed
        </span>
        <span className="lens-dock-changes-added">+{summary.added}</span>
        <span className="lens-dock-changes-removed">-{summary.removed}</span>
      </ChatDockRow>
    );
  }

  return (
    <div className="lens-dock-changes-panel">
      <div className="lens-dock-changes-header u-row u-gap-2">
        <FilePlus2 className="lens-dock-icon lens-dock-changes-file-icon u-shrink-0" />
        <span className="lens-dock-changes-title u-min-w-0 u-flex-1">
          {summary.fileCount} file{summary.fileCount === 1 ? "" : "s"} changed
        </span>
        <span className="lens-dock-changes-stat lens-dock-changes-added">+{summary.added}</span>
        <span className="lens-dock-changes-stat lens-dock-changes-removed">-{summary.removed}</span>
        <Button
          type="button"
          disabled
          variant="ghost"
          size="xs"
          className="lens-dock-changes-action lens-dock-changes-undo"
          title="File undo is not wired yet"
        >
          <span>Undo</span>
          <RotateCcw className="lens-dock-icon-sm" />
        </Button>
        <Button
          type="button"
          onClick={openReview}
          variant="ghost"
          size="xs"
          className="lens-dock-changes-action lens-dock-changes-review"
          title="Open file manager"
        >
          <span>Review</span>
          <ExternalLink className="lens-dock-icon-sm" />
        </Button>
        <IconButton
          type="button"
          onClick={() => setOpen(false)}
          variant="ghost"
          size="icon-xs"
          className="lens-dock-changes-collapse"
          title="Collapse changes"
          aria-label="Collapse changes"
        >
          <ChevronDown className="lens-dock-icon" />
        </IconButton>
      </div>
      <ChangedFilesPreview summary={summary} />
    </div>
  );
}

interface DiffSummary {
  fileCount: number;
  added: number;
  removed: number;
  cwd?: string | null;
  files: ChangedFile[];
}

interface ChangedFile {
  key: string;
  path: string;
  label: string;
  added: number;
  removed: number;
  lines: DiffLine[];
}

type DiffLineKind = "context" | "add" | "remove";

interface DiffLine {
  key: string;
  kind: DiffLineKind;
  number: number | null;
  text: string;
}

function ChangedFilesPreview({ summary }: { summary: DiffSummary }) {
  const firstKey = summary.files[0]?.key ?? null;
  const [openFiles, setOpenFiles] = useState<Set<string>>(
    () => new Set(firstKey ? [firstKey] : []),
  );

  useEffect(() => {
    setOpenFiles(new Set(firstKey ? [firstKey] : []));
  }, [firstKey]);

  return (
    <div className="lens-dock-changes-list">
      {summary.files.map((file) => {
        const expanded = openFiles.has(file.key);
        return (
          <div key={file.key} className="lens-dock-changes-file">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() =>
                setOpenFiles((prev) => {
                  const next = new Set(prev);
                  if (next.has(file.key)) next.delete(file.key);
                  else next.add(file.key);
                  return next;
                })
              }
              className="lens-dock-changes-file-toggle"
              title={file.path}
            >
              <FileCode2 className="lens-dock-icon lens-dock-changes-file-icon u-shrink-0" />
              <span className="lens-dock-changes-file-label u-min-w-0 u-flex-1 u-truncate">
                {file.label}
              </span>
              <span className="lens-dock-changes-stat lens-dock-changes-added">
                +{file.added}
              </span>
              <span className="lens-dock-changes-stat lens-dock-changes-removed">
                -{file.removed}
              </span>
              <ChevronDown
                className="lens-dock-icon lens-dock-changes-chevron u-shrink-0"
                data-expanded={expanded ? "true" : "false"}
              />
            </Button>
            {expanded && <DiffPreview lines={file.lines} />}
          </div>
        );
      })}
    </div>
  );
}

function DiffPreview({ lines }: { lines: DiffLine[] }) {
  if (lines.length === 0) {
    return (
      <EmptyState
        className="lens-dock-changes-empty"
        body="No line-level diff available for this file."
      />
    );
  }

  return (
    <div className="lens-dock-changes-diff">
      {lines.map((line) => (
        <div
          key={line.key}
          className="lens-dock-changes-line u-gap-3"
          data-kind={line.kind}
        >
          <span className="lens-dock-changes-line-number">
            {line.number ?? ""}
          </span>
          <span className="lens-dock-changes-line-text u-min-w-0">
            {line.text || " "}
          </span>
        </div>
      ))}
    </div>
  );
}

function useDiffSummary(): DiffSummary | null {
  const { sessionId } = useChatPort();
  const fileManager = useScaffoldState<FileManagerState>(
    sessionId,
    "file_manager",
  );
  const state = fileManager.state;
  if (!state) return null;
  const files = collectFiles(state.files)
    .filter((block) => block.modified && block.path)
    .map((block) => toChangedFile(block, state.working_dir));

  if (files.length === 0) return null;
  const added = files.reduce((sum, file) => sum + file.added, 0);
  const removed = files.reduce((sum, file) => sum + file.removed, 0);
  return {
    fileCount: files.length,
    added,
    removed,
    cwd: state.working_dir,
    files,
  };
}

function collectFiles(files: FileManagerState["files"]): FileBlock[] {
  if (!files) return [];
  return Array.isArray(files) ? files : Object.values(files);
}

function toChangedFile(block: FileBlock, cwd?: string | null): ChangedFile {
  const path = block.path ?? "untitled";
  const lines = buildDiffLines(block.previous_content, block.content);
  const added = lines.filter((line) => line.kind === "add").length;
  const removed = lines.filter((line) => line.kind === "remove").length;
  return {
    key: path,
    path,
    label: relativePath(path, cwd),
    added,
    removed,
    lines,
  };
}

function buildDiffLines(
  before: string | null | undefined,
  after: string | null | undefined,
): DiffLine[] {
  if (before == null || after == null || before === after) return [];

  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }

  let oldSuffix = oldLines.length - 1;
  let newSuffix = newLines.length - 1;
  while (
    oldSuffix >= prefix &&
    newSuffix >= prefix &&
    oldLines[oldSuffix] === newLines[newSuffix]
  ) {
    oldSuffix -= 1;
    newSuffix -= 1;
  }

  const startContext = Math.max(0, prefix - 2);
  const endNewContext = Math.min(newLines.length - 1, newSuffix + 2);
  const out: DiffLine[] = [];

  for (let i = startContext; i < prefix; i += 1) {
    out.push({
      key: `c-before-${i}`,
      kind: "context",
      number: i + 1,
      text: oldLines[i] ?? "",
    });
  }
  for (let i = prefix; i <= oldSuffix; i += 1) {
    out.push({
      key: `r-${i}`,
      kind: "remove",
      number: i + 1,
      text: oldLines[i] ?? "",
    });
  }
  for (let i = prefix; i <= newSuffix; i += 1) {
    out.push({
      key: `a-${i}`,
      kind: "add",
      number: i + 1,
      text: newLines[i] ?? "",
    });
  }
  for (let i = newSuffix + 1; i <= endNewContext; i += 1) {
    out.push({
      key: `c-after-${i}`,
      kind: "context",
      number: i + 1,
      text: newLines[i] ?? "",
    });
  }

  return out;
}

function relativePath(path: string, cwd?: string | null): string {
  if (!cwd) return path;
  const normalizedCwd = cwd.endsWith("/") ? cwd : `${cwd}/`;
  return path.startsWith(normalizedCwd) ? path.slice(normalizedCwd.length) : path;
}
