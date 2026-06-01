import {
  ChevronDown,
  Code2,
  FileText,
} from "lucide-react";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
} from "@/ui/design/primitives";
import type { ToolCallChip } from "@/lib/types";
import { useLayoutMax } from "@/stores/workbench/layout";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { ShellView } from "./ShellView";
import type { ParsedXml } from "./types";
import {
  isFileManagerTool,
  isInternalNotesTool,
  isShellTool,
} from "./toolKinds";
import {
  fileManagerTargetFromTool,
  noteTargetFromTool,
} from "./toolTargets";
import { CodeBlock } from "./RawView";

export function FriendlyView({
  chip,
  rawResponse,
  xml,
  onRawRequest,
}: {
  chip: ToolCallChip;
  rawResponse: string | null;
  xml: ParsedXml | null;
  onRawRequest: () => void;
}) {
  if (isShellTool(chip)) {
    return <ShellView chip={chip} rawResponse={rawResponse} xml={xml} />;
  }

  if (isInternalNotesTool(chip, xml)) {
    return (
      <InternalNotesToolView
        chip={chip}
        xml={xml}
        onRawRequest={onRawRequest}
      />
    );
  }

  if (isFileManagerTool(chip, xml)) {
    return (
      <FileManagerToolView
        chip={chip}
        xml={xml}
        rawResponse={rawResponse}
        onRawRequest={onRawRequest}
      />
    );
  }

  if (chip.status === "running") {
    return (
      <div className="rounded border border-border/30 bg-background/35 px-2 py-1.5 text-xs text-muted-foreground">
        Running...
      </div>
    );
  }

  if (chip.status === "error") {
    return (
      <CodeBlock tone="destructive">
        {chip.error ?? "Tool call failed."}
      </CodeBlock>
    );
  }

  return (
    <div className="rounded border border-border/30 bg-background/35 px-2 py-1.5 text-xs text-muted-foreground">
      Completed. Open <span className="font-medium text-foreground">Raw</span> to
      inspect the call and response payload.
    </div>
  );
}

function FileManagerToolView({
  chip,
  xml,
  rawResponse,
  onRawRequest,
}: {
  chip: ToolCallChip;
  xml: ParsedXml | null;
  rawResponse: string | null;
  onRawRequest: () => void;
}) {
  const { sideOpen, toggleSide } = useLayoutMax();
  const target = fileManagerTargetFromTool(chip, xml, rawResponse);

  const openFile = () => {
    if (!target.path) return;
    if (!sideOpen) toggleSide();
    const activate = () => {
      requestPaneActivation("file_manager");
      window.dispatchEvent(
        new CustomEvent("lens:open-file", {
          detail: { path: target.path },
        }),
      );
    };

    activate();
    window.requestAnimationFrame(() => {
      activate();
      window.requestAnimationFrame(activate);
    });
  };

  return (
    <div className="lens-tool-card flex min-w-0 items-center gap-3 rounded-lg border border-border/50 bg-card/70 p-3 text-sm text-foreground shadow-sm">
      <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-secondary text-muted-foreground">
        <FileText className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium" title={target.path || target.title}>
          {target.title}
        </div>
        <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <span className="truncate">{target.subtitle}</span>
          {target.stats && (
            <span className="shrink-0 font-mono">
              {target.stats.added > 0 && (
                <span className="text-emerald-400">+{target.stats.added}</span>
              )}
              {target.stats.added > 0 && target.stats.removed > 0 && " "}
              {target.stats.removed > 0 && (
                <span className="text-red-400">-{target.stats.removed}</span>
              )}
            </span>
          )}
        </div>
      </div>
      <div className="flex shrink-0 overflow-hidden rounded-md border border-border/60 bg-background/30 text-xs text-foreground">
        <Button
          type="button"
          onClick={openFile}
          disabled={!target.path}
          variant="ghost"
          size="xs"
          className="h-7 px-2.5 hover:bg-accent focus:outline-none focus-visible:ring-1 focus-visible:ring-border/70 disabled:cursor-not-allowed disabled:text-muted-foreground"
        >
          Open
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton
              type="button"
              title="File action views"
              aria-label="File action views"
              variant="ghost"
              size="icon-sm"
              className="flex h-7 w-7 items-center justify-center border-l border-border/60 text-muted-foreground hover:bg-accent hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-border/70"
            >
              <ChevronDown className="size-3.5" />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-40">
            <DropdownMenuItem
              disabled={!target.path}
              onSelect={(event) => {
                event.preventDefault();
                openFile();
              }}
            >
              <FileText className="size-3.5" />
              <span>Open file</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={(event) => {
                event.preventDefault();
                onRawRequest();
              }}
            >
              <Code2 className="size-3.5" />
              <span>View raw request</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

function InternalNotesToolView({
  chip,
  xml,
  onRawRequest,
}: {
  chip: ToolCallChip;
  xml: ParsedXml | null;
  onRawRequest: () => void;
}) {
  const { sideOpen, toggleSide } = useLayoutMax();
  const target = noteTargetFromTool(chip, xml);

  const openNote = () => {
    if (!sideOpen) toggleSide();
    const activate = () => {
      requestPaneActivation("internal_notes");
      window.dispatchEvent(
        new CustomEvent("lens:open-note", {
          detail: {
            noteId: target.noteId,
            content: target.content,
            operation: target.operation,
          },
        }),
      );
    };

    activate();
    window.requestAnimationFrame(() => {
      activate();
      window.requestAnimationFrame(activate);
    });
  };

  return (
    <div className="lens-tool-card flex min-w-0 items-center gap-3 rounded-lg border border-border/50 bg-card/70 p-3 text-sm text-foreground shadow-sm">
      <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-secondary text-muted-foreground">
        <FileText className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium">{target.title}</div>
        <div className="mt-0.5 text-xs text-muted-foreground">
          {target.subtitle}
        </div>
      </div>
      <div className="flex shrink-0 overflow-hidden rounded-md border border-border/60 bg-background/30 text-xs text-foreground">
        <Button
          type="button"
          onClick={openNote}
          variant="ghost"
          size="xs"
          className="h-7 px-2.5 hover:bg-accent focus:outline-none focus-visible:ring-1 focus-visible:ring-border/70"
        >
          Open
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton
              type="button"
              title="Note actions"
              aria-label="Note actions"
              variant="ghost"
              size="icon-sm"
              className="flex h-7 w-7 items-center justify-center border-l border-border/60 text-muted-foreground hover:bg-accent hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-border/70"
            >
              <ChevronDown className="size-3.5" />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-40">
            <DropdownMenuItem
              onSelect={(event) => {
                event.preventDefault();
                openNote();
              }}
            >
              <FileText className="size-3.5" />
              <span>Open note</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={(event) => {
                event.preventDefault();
                onRawRequest();
              }}
            >
              <Code2 className="size-3.5" />
              <span>View raw request</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
