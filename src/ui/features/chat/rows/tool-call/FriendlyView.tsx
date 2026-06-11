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
      <div className="lens-tool-note">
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
    <div className="lens-tool-note">
      Completed. Open <span className="lens-tool-note-em">Raw</span> to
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
    <div className="lens-tool-card u-row u-gap-3 u-p-3">
      <div className="lens-tool-card-icon u-center u-shrink-0">
        <FileText className="lens-tool-icon-lg" />
      </div>
      <div className="u-min-w-0 u-flex-1">
        <div className="lens-tool-card-title u-truncate" title={target.path || target.title}>
          {target.title}
        </div>
        <div className="lens-tool-card-sub u-row u-wrap">
          <span className="u-truncate">{target.subtitle}</span>
          {target.stats && (
            <span className="lens-tool-card-stats u-shrink-0">
              {target.stats.added > 0 && (
                <span className="lens-tool-card-added">+{target.stats.added}</span>
              )}
              {target.stats.added > 0 && target.stats.removed > 0 && " "}
              {target.stats.removed > 0 && (
                <span className="lens-tool-card-removed">-{target.stats.removed}</span>
              )}
            </span>
          )}
        </div>
      </div>
      <div className="lens-tool-card-actions u-shrink-0">
        <Button
          type="button"
          onClick={openFile}
          disabled={!target.path}
          variant="ghost"
          size="xs"
          className="lens-tool-card-open"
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
              className="lens-tool-card-more"
            >
              <ChevronDown className="lens-tool-icon-md" />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="lens-tool-card-menu">
            <DropdownMenuItem
              disabled={!target.path}
              onSelect={(event) => {
                event.preventDefault();
                openFile();
              }}
            >
              <FileText className="lens-tool-icon-md" />
              <span>Open file</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={(event) => {
                event.preventDefault();
                onRawRequest();
              }}
            >
              <Code2 className="lens-tool-icon-md" />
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
    <div className="lens-tool-card u-row u-gap-3 u-p-3">
      <div className="lens-tool-card-icon u-center u-shrink-0">
        <FileText className="lens-tool-icon-lg" />
      </div>
      <div className="u-min-w-0 u-flex-1">
        <div className="lens-tool-card-title u-truncate">{target.title}</div>
        <div className="lens-tool-card-sub">
          {target.subtitle}
        </div>
      </div>
      <div className="lens-tool-card-actions u-shrink-0">
        <Button
          type="button"
          onClick={openNote}
          variant="ghost"
          size="xs"
          className="lens-tool-card-open"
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
              className="lens-tool-card-more"
            >
              <ChevronDown className="lens-tool-icon-md" />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="lens-tool-card-menu">
            <DropdownMenuItem
              onSelect={(event) => {
                event.preventDefault();
                openNote();
              }}
            >
              <FileText className="lens-tool-icon-md" />
              <span>Open note</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={(event) => {
                event.preventDefault();
                onRawRequest();
              }}
            >
              <Code2 className="lens-tool-icon-md" />
              <span>View raw request</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
