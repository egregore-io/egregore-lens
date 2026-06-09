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
import { useLayoutMax } from "@/stores/workbench/layout";
import { cn } from "@/lib/utils";
import { useChatPort } from "@/stores/session/sessions";
import { useScaffoldState } from "@/stores/ai/scaffolds";
import { requestPaneActivation } from "@/ui/workbench/routing";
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
      requestPaneActivation("file_manager");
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
        icon={<FilePlus2 className="size-3.5" />}
        onDismiss={dismiss}
        onOpen={() => setOpen(true)}
      >
        <span>
          {summary.fileCount} file{summary.fileCount === 1 ? "" : "s"} changed
        </span>
        <span className="text-emerald-400">+{summary.added}</span>
        <span className="text-destructive">-{summary.removed}</span>
      </ChatDockRow>
    );
  }

  return (
    <div className="overflow-hidden rounded-lg border border-border/70 bg-card/95 text-xs shadow-sm">
      <div className="flex min-h-9 items-center gap-2 border-b border-border/60 px-3">
        <FilePlus2 className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 font-medium text-foreground">
          {summary.fileCount} file{summary.fileCount === 1 ? "" : "s"} changed
        </span>
        <span className="font-mono text-emerald-400">+{summary.added}</span>
        <span className="font-mono text-destructive">-{summary.removed}</span>
        <Button
          type="button"
          disabled
          variant="ghost"
          size="xs"
          className="ml-2 inline-flex h-6 items-center gap-1 rounded px-1.5 text-muted-foreground/55"
          title="File undo is not wired yet"
        >
          <span>Undo</span>
          <RotateCcw className="size-3" />
        </Button>
        <Button
          type="button"
          onClick={openReview}
          variant="ghost"
          size="xs"
          className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          title="Open file manager"
        >
          <span>Review</span>
          <ExternalLink className="size-3" />
        </Button>
        <IconButton
          type="button"
          onClick={() => setOpen(false)}
          variant="ghost"
          size="icon-xs"
          className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
          title="Collapse changes"
          aria-label="Collapse changes"
        >
          <ChevronDown className="size-3.5" />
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
    <div className="max-h-[19rem] overflow-y-auto">
      {summary.files.map((file) => {
        const expanded = openFiles.has(file.key);
        return (
          <div key={file.key} className="border-b border-border/45 last:border-b-0">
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
              className="flex min-h-8 w-full items-center gap-2 bg-secondary/45 px-3 text-left hover:bg-secondary/70"
              title={file.path}
            >
              <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground">
                {file.label}
              </span>
              <span className="font-mono text-[11px] text-emerald-400">
                +{file.added}
              </span>
              <span className="font-mono text-[11px] text-destructive">
                -{file.removed}
              </span>
              <ChevronDown
                className={cn(
                  "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
                  !expanded && "-rotate-90",
                )}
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
      <div className="px-3 py-4 text-center text-xs text-muted-foreground">
        No line-level diff available for this file.
      </div>
    );
  }

  return (
    <div className="max-h-56 overflow-auto bg-background/70 py-1 font-mono text-[11px] leading-5">
      {lines.map((line) => (
        <div
          key={line.key}
          className={cn(
            "grid grid-cols-[3.75rem_minmax(0,1fr)] gap-3 px-2",
            line.kind === "add" &&
              "border-l-2 border-emerald-500 bg-emerald-500/18 text-emerald-50",
            line.kind === "remove" &&
              "border-l-2 border-destructive bg-destructive/14 text-red-50",
            line.kind === "context" && "border-l-2 border-transparent",
          )}
        >
          <span className="select-none text-right text-muted-foreground">
            {line.number ?? ""}
          </span>
          <span className="min-w-0 whitespace-pre-wrap break-words">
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
