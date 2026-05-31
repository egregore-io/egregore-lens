import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  FileText,
  Loader,
  SquareTerminal,
  X,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ToolCallChip } from "@/lib/types";
import { useLayoutMax } from "@/shell/LayoutMaxContext";

// Inline tool-call row in the chat stream. Three layers:
//   header  — name · status · duration · expand caret
//   friendly — tool-specific output, e.g. shell transcript
//   raw     — raw call args + raw response string, verbatim
//
// Operations (scaffold @operation methods) return XML-shaped strings —
// raw view exposes the full envelope for when something looks off.

interface Props {
  chip: ToolCallChip;
  open?: boolean;
  raw?: boolean;
  onOpenChange?: (open: boolean) => void;
  onRawChange?: (raw: boolean) => void;
}

function ToolCallRowImpl({
  chip,
  onOpenChange,
  onRawChange,
  open,
  raw,
}: Props) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [uncontrolledRaw, setUncontrolledRaw] = useState(false);
  const isOpen = open ?? uncontrolledOpen;
  const isRaw = raw ?? uncontrolledRaw;
  const isAuxiliaryTool = chip.rowSource === "auxiliary_pact";
  const Status = statusGlyph(chip.status);
  const rawResponse =
    chip.status === "done" || chip.result != null
      ? stringifyResult(chip.result)
      : null;
  const xml = rawResponse ? tryParseXml(rawResponse) : null;
  const paramsSettled = useToolParamsSettled(chip);
  const canExpand =
    chip.status !== "running" || isPassiveReadTool(chip, xml) || paramsSettled;
  const showBody = canExpand && isOpen;
  const isNotesTool = isInternalNotesTool(chip, xml);
  const setOpen = (nextOpen: boolean) => {
    if (!canExpand) return;
    if (onOpenChange) onOpenChange(nextOpen);
    else setUncontrolledOpen(nextOpen);
  };
  const setRaw = (nextRaw: boolean) => {
    if (onRawChange) onRawChange(nextRaw);
    else setUncontrolledRaw(nextRaw);
  };

  return (
    <div
      className={`lens-tool-call-row min-w-0 rounded border text-xs ${
        isAuxiliaryTool
          ? "border-sky-400/35 bg-sky-400/[0.055] text-sky-100/75 shadow-[0_0_18px_rgba(56,189,248,0.08)]"
          : "border-border/40 bg-muted/20 text-muted-foreground"
      }`}
    >
      <button
        type="button"
        disabled={!canExpand}
        onClick={() => setOpen(!isOpen)}
        title={
          canExpand
            ? undefined
            : "Details will be available once the tool parameters settle."
        }
        className={`flex w-full min-w-0 items-center gap-1.5 px-2 py-1 text-left focus:outline-none focus-visible:ring-1 disabled:cursor-default ${
          canExpand
            ? isAuxiliaryTool
              ? "hover:bg-sky-400/10 focus-visible:ring-sky-400/50"
              : "hover:bg-muted/40 focus-visible:ring-border/70"
            : "opacity-80"
        }`}
      >
        <ChevronRight
          className={`size-3 shrink-0 transition-transform ${
            showBody ? "rotate-90" : ""
          } ${canExpand ? "" : "opacity-25"}`}
        />
        <Status />
        <span
          className={`min-w-0 truncate font-mono text-[11px] ${
            isAuxiliaryTool ? "text-sky-100" : "text-foreground/80"
          }`}
        >
          {chip.name}
        </span>
        {xml && (
          <span
            className={`shrink-0 rounded px-1 py-0 font-mono text-[10px] ${
              isAuxiliaryTool
                ? "bg-sky-400/10 text-sky-200/75"
                : "bg-secondary/60 text-muted-foreground"
            }`}
          >
            {xml.tag}
          </span>
        )}
        <span
          className={`ml-auto flex shrink-0 items-center gap-1.5 text-[10px] ${
            isAuxiliaryTool ? "text-sky-200/65" : "text-muted-foreground"
          }`}
        >
          {chip.status === "done" && chip.durationMs != null && (
            <span>{chip.durationMs}ms</span>
          )}
          {chip.status !== "done" && (
            <span className="capitalize">{chip.status}</span>
          )}
        </span>
      </button>

      <DisclosureBody open={showBody}>
        <div
          className={`flex min-w-0 flex-col gap-2 border-t px-2 py-2 ${
            isAuxiliaryTool ? "border-sky-400/25" : "border-border/40"
          }`}
        >
          {(!isNotesTool || isRaw) && (
            <div className="flex justify-end">
              <RawViewMenu isRaw={isRaw} onRawChange={setRaw} />
            </div>
          )}

          {isRaw && (
            <RawView
              chip={chip}
              rawResponse={rawResponse}
              error={chip.error}
            />
          )}
          {!isRaw && (
            <FriendlyView
              chip={chip}
              rawResponse={rawResponse}
              xml={xml}
              onRawRequest={() => setRaw(true)}
            />
          )}
        </div>
      </DisclosureBody>
    </div>
  );
}

export const ToolCallRow = memo(ToolCallRowImpl);

const DISCLOSURE_ANIMATION_MS = 160;
const TOOL_PARAM_SETTLE_MS = 350;

function useToolParamsSettled(chip: ToolCallChip): boolean {
  const paramsSignature = stableToolParamsKey(chip.params);
  const [state, setState] = useState(() => ({
    chipId: chip.id,
    settled: chip.status !== "running",
  }));
  const settled = state.chipId === chip.id ? state.settled : chip.status !== "running";

  useEffect(() => {
    if (chip.status !== "running") {
      setState({ chipId: chip.id, settled: true });
      return;
    }
    if (settled) return;
    setState({ chipId: chip.id, settled: false });
    const timer = window.setTimeout(() => {
      setState({ chipId: chip.id, settled: true });
    }, TOOL_PARAM_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [chip.id, chip.status, paramsSignature, settled]);

  return settled;
}

function DisclosureBody({
  children,
  open,
}: {
  children: ReactNode;
  open: boolean;
}) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [mounted, setMounted] = useState(open);
  const [height, setHeight] = useState(open ? "auto" : "0px");

  useLayoutEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }

    const node = bodyRef.current;
    if (!node) {
      setMounted(false);
      return;
    }

    setHeight(`${node.getBoundingClientRect().height}px`);
    let secondFrame = 0;
    let timer = 0;
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        setHeight("0px");
        timer = window.setTimeout(() => {
          setMounted(false);
        }, DISCLOSURE_ANIMATION_MS);
      });
    });

    return () => {
      window.cancelAnimationFrame(firstFrame);
      window.cancelAnimationFrame(secondFrame);
      window.clearTimeout(timer);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!mounted || !open) return;

    const node = bodyRef.current;
    if (!node) return;

    setHeight("0px");
    let secondFrame = 0;
    let timer = 0;
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        setHeight(`${node.scrollHeight}px`);
        timer = window.setTimeout(() => {
          setHeight("auto");
        }, DISCLOSURE_ANIMATION_MS);
      });
    });

    return () => {
      window.cancelAnimationFrame(firstFrame);
      window.cancelAnimationFrame(secondFrame);
      window.clearTimeout(timer);
    };
  }, [mounted, open]);

  if (!mounted) return null;

  return (
    <div
      aria-hidden={!open}
      className="min-w-0 overflow-hidden transition-[height,opacity] duration-150 ease-[cubic-bezier(0.2,0,0,1)]"
      style={{ height, opacity: open ? 1 : 0 }}
    >
      <div ref={bodyRef} className="min-w-0">
        {children}
      </div>
    </div>
  );
}

function FriendlyView({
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
      window.dispatchEvent(
        new CustomEvent("lens:activate-surface", {
          detail: { surfaceId: "file_manager" },
        }),
      );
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
        <button
          type="button"
          onClick={openFile}
          disabled={!target.path}
          className="h-7 px-2.5 hover:bg-accent focus:outline-none focus-visible:ring-1 focus-visible:ring-border/70 disabled:cursor-not-allowed disabled:text-muted-foreground"
        >
          Open
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              title="File action views"
              aria-label="File action views"
              className="flex h-7 w-7 items-center justify-center border-l border-border/60 text-muted-foreground hover:bg-accent hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-border/70"
            >
              <ChevronDown className="size-3.5" />
            </button>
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
      window.dispatchEvent(
        new CustomEvent("lens:activate-surface", {
          detail: { surfaceId: "internal_notes" },
        }),
      );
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
        <button
          type="button"
          onClick={openNote}
          className="h-7 px-2.5 hover:bg-accent focus:outline-none focus-visible:ring-1 focus-visible:ring-border/70"
        >
          Open
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              title="Note actions"
              aria-label="Note actions"
              className="flex h-7 w-7 items-center justify-center border-l border-border/60 text-muted-foreground hover:bg-accent hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-border/70"
            >
              <ChevronDown className="size-3.5" />
            </button>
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

function RawViewMenu({
  isRaw,
  onRawChange,
}: {
  isRaw: boolean;
  onRawChange: (raw: boolean) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title="Choose tool payload view"
          aria-pressed={isRaw}
          className={`flex h-5 items-center gap-1 rounded px-1.5 text-[10px] hover:bg-muted focus:outline-none focus-visible:ring-1 focus-visible:ring-border/70 ${
            isRaw
              ? "bg-secondary text-foreground"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <Code2 className="size-3" />
          <span>{isRaw ? "Raw" : "View"}</span>
          <ChevronDown className="size-3 opacity-70" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuItem onSelect={() => onRawChange(false)}>
          Formatted output
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onRawChange(true)}>
          View raw request
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ShellView({
  chip,
  rawResponse,
  xml,
}: {
  chip: ToolCallChip;
  rawResponse: string | null;
  xml: ParsedXml | null;
}) {
  const shell = parseShellTranscript(chip, rawResponse, xml);
  const statusLabel =
    chip.status === "running"
      ? "running"
      : chip.status === "error"
        ? "error"
        : "done";

  return (
    <div className="lens-shell-transcript overflow-hidden rounded-md border border-border/40 bg-[#050505] text-[11px] text-zinc-200 shadow-inner">
      <div className="flex min-w-0 items-center gap-2 border-b border-white/10 bg-white/[0.03] px-2 py-1.5">
        <SquareTerminal className="size-3.5 shrink-0 text-zinc-400" />
        <span className="font-medium text-zinc-200">Shell</span>
        {shell.cwd && (
          <span
            className="min-w-0 truncate font-mono text-zinc-500"
            title={shell.cwd}
          >
            {shell.cwd}
          </span>
        )}
        <span
          className={`ml-auto shrink-0 rounded px-1.5 py-0.5 text-[10px] ${
            chip.status === "error"
              ? "bg-red-500/15 text-red-300"
              : chip.status === "running"
                ? "bg-amber-400/15 text-amber-200"
                : "bg-emerald-400/10 text-emerald-200"
          }`}
        >
          {statusLabel}
        </span>
      </div>
      <pre className="m-0 max-h-72 min-w-0 max-w-full overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono leading-5">
        <code>{shell.transcript}</code>
      </pre>
    </div>
  );
}

function RawView({
  chip,
  rawResponse,
  error,
}: {
  chip: ToolCallChip;
  rawResponse: string | null;
  error?: string;
}) {
  const requestPayload = rawRequestPayload(chip);
  return (
    <>
      <Section label="request">
        <CodeBlock>{paramsAsString(requestPayload) || "{}"}</CodeBlock>
      </Section>
      {error && (
        <Section label="error">
          <CodeBlock tone="destructive">{error}</CodeBlock>
        </Section>
      )}
      {rawResponse !== null && (
        <Section label="response">
          <CodeBlock>{rawResponse}</CodeBlock>
        </Section>
      )}
    </>
  );
}

function Section({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-[10px] text-muted-foreground">
        {label}
      </span>
      {children}
    </div>
  );
}

function CodeBlock({
  children,
  tone,
}: {
  children: React.ReactNode;
  tone?: "destructive";
}) {
  const colorCls =
    tone === "destructive"
      ? "border border-destructive/40 bg-destructive/10 text-destructive"
      : "border border-border/30 bg-background/35 text-foreground/80";
  return (
    <pre
      className={`lens-raw-code m-0 max-h-64 min-w-0 max-w-full overflow-auto whitespace-pre-wrap break-words rounded p-2 font-mono text-[11px] leading-snug ${colorCls}`}
    >
      <code>{children}</code>
    </pre>
  );
}

function isShellTool(chip: ToolCallChip): boolean {
  const name = chip.name.toLowerCase();
  return (
    name.includes("shell") ||
    typeof chip.params.command === "string" ||
    typeof chip.params.cmd === "string"
  );
}

function isPassiveReadTool(chip: ToolCallChip, xml: ParsedXml | null): boolean {
  if (isShellTool(chip)) return false;
  const haystack = [
    chip.name,
    stringParam(chip.params.operation),
    stringParam(chip.params.action),
    stringParam(chip.params.mode),
    xmlAttr(xml, "tool_name"),
    xmlAttr(xml, "operation"),
  ]
    .join(" ")
    .toLowerCase();
  return /\b(read|open|list|search|grep|find|preview|inspect)\b/.test(haystack);
}

function isInternalNotesTool(chip: ToolCallChip, xml: ParsedXml | null): boolean {
  const name = chip.name.toLowerCase();
  const scaffoldType = xmlAttr(xml, "scaffold_type").toLowerCase();
  const toolName = xmlAttr(xml, "tool_name").toLowerCase();
  return (
    name.includes("internal_notes") ||
    scaffoldType === "internal_notes" ||
    toolName.includes("internal_notes")
  );
}

function isFileManagerTool(chip: ToolCallChip, xml: ParsedXml | null): boolean {
  const name = chip.name.toLowerCase();
  const scaffoldType = xmlAttr(xml, "scaffold_type").toLowerCase();
  const toolName = xmlAttr(xml, "tool_name").toLowerCase();
  return (
    name.includes("file_manager") ||
    name.includes("file-manager") ||
    scaffoldType === "file_manager" ||
    toolName.includes("file_manager") ||
    toolName.includes("file-manager")
  );
}

function fileManagerTargetFromTool(
  chip: ToolCallChip,
  xml: ParsedXml | null,
  rawResponse: string | null,
) {
  const operation = fileManagerOperation(chip, xml);
  const path = fileManagerPath(chip, xml, rawResponse);
  const title = path ? filenameFromPath(path) || path : titleForFileManagerOperation(operation);
  const subtitle = fileManagerSubtitle(operation, path);
  const stats = fileManagerStats(chip, operation);
  return { operation, path, stats, subtitle, title };
}

function fileManagerOperation(chip: ToolCallChip, xml: ParsedXml | null): string {
  const joined = `${chip.name} ${xmlAttr(xml, "tool_name")}`.toLowerCase();
  if (joined.includes("edit") || joined.includes("patch")) return "edit";
  if (joined.includes("write") || joined.includes("create")) return "write";
  if (joined.includes("read") || joined.includes("open")) return "read";
  if (joined.includes("close") || joined.includes("remove")) return "close";
  return "file";
}

function fileManagerPath(
  chip: ToolCallChip,
  xml: ParsedXml | null,
  rawResponse: string | null,
): string {
  const fromParams =
    stringParam(chip.params.path) ||
    stringParam(chip.params.file_path) ||
    stringParam(chip.params.file) ||
    stringParam(chip.params.target_path);
  if (fromParams) return fromParams;

  const fromXml =
    xmlAttr(xml, "path") ||
    xmlAttr(xml, "file_path") ||
    xmlAttr(xml, "target_path");
  if (fromXml) return fromXml;

  const decoded = decodeXmlEntities(rawResponse ?? xml?.body ?? "");
  const quotedPath = decoded.match(
    /(?:path|file_path|target_path)\s*[:=]\s*["']([^"'\n]+)["']/i,
  );
  if (quotedPath?.[1]) return quotedPath[1];

  const linePath = decoded.match(
    /(?:read|wrote|written|edited|updated|closed|opened)\s+(?:file\s+)?`?([~/.\w -][^`\n]+?)`?(?:\.|\n|$)/i,
  );
  return linePath?.[1]?.trim() ?? "";
}

function fileManagerSubtitle(operation: string, path: string): string {
  const suffix = path ? "file" : "file_manager";
  if (operation === "edit") return `Edited ${suffix}`;
  if (operation === "write") return `Wrote ${suffix}`;
  if (operation === "read") return `Opened ${suffix}`;
  if (operation === "close") return `Closed ${suffix}`;
  return "File manager";
}

function titleForFileManagerOperation(operation: string): string {
  if (operation === "edit") return "Edited file";
  if (operation === "write") return "Wrote file";
  if (operation === "read") return "Opened file";
  if (operation === "close") return "Closed file";
  return "File operation";
}

function fileManagerStats(
  chip: ToolCallChip,
  operation: string,
): { added: number; removed: number } | null {
  const oldText =
    stringParam(chip.params.old_text) ||
    stringParam(chip.params.before) ||
    stringParam(chip.params.search);
  const newText =
    stringParam(chip.params.new_text) ||
    stringParam(chip.params.after) ||
    stringParam(chip.params.replace);
  if (operation === "edit" && (oldText || newText)) {
    return {
      added: countLogicalLines(newText),
      removed: countLogicalLines(oldText),
    };
  }

  const content = stringParam(chip.params.content) || stringParam(chip.params.text);
  if (operation === "write" && content) {
    return { added: countLogicalLines(content), removed: 0 };
  }

  return null;
}

function countLogicalLines(value: string): number {
  if (!value) return 0;
  const normalized = value.replace(/\r\n/g, "\n");
  if (!normalized) return 0;
  return normalized.endsWith("\n")
    ? normalized.split("\n").length - 1
    : normalized.split("\n").length;
}

function noteTargetFromTool(chip: ToolCallChip, xml: ParsedXml | null) {
  const operation = noteOperation(chip, xml);
  const content =
    stringParam(chip.params.content) ||
    stringParam(chip.params.note) ||
    stringParam(chip.params.text);
  const explicitTitle =
    stringParam(chip.params.title) ||
    filenameFromPath(stringParam(chip.params.path)) ||
    stringParam(chip.params.name);
  const title = explicitTitle || titleFromContent(content) || titleForOperation(operation);
  const noteId = stringParam(chip.params.id) || xmlAttr(xml, "note_id");
  const subtitle =
    operation === "update"
      ? "Updated document · MD"
      : operation === "remove"
        ? "Removed document · MD"
        : "Document · MD";

  return { content, noteId, operation, subtitle, title };
}

function noteOperation(chip: ToolCallChip, xml: ParsedXml | null): string {
  const joined = `${chip.name} ${xmlAttr(xml, "tool_name")}`.toLowerCase();
  if (joined.includes("update")) return "update";
  if (joined.includes("remove") || joined.includes("delete")) return "remove";
  if (joined.includes("append") || joined.includes("add")) return "append";
  return "note";
}

function titleForOperation(operation: string): string {
  if (operation === "update") return "Updated internal note";
  if (operation === "remove") return "Removed internal note";
  return "Internal note";
}

function titleFromContent(content: string): string {
  const first = content.split(/\r?\n/).find((line) => line.trim()) ?? "";
  const clean = stripMarkdownInline(first);
  if (!clean) return "";
  const words = clean.split(/\s+/).slice(0, 8).join(" ");
  return words.length >= clean.length ? words : `${words}...`;
}

function stripMarkdownInline(content: string): string {
  return content
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function filenameFromPath(path: string): string {
  if (!path) return "";
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function xmlAttr(xml: ParsedXml | null, key: string): string {
  return xml?.attrs.find((attr) => attr.key === key)?.value ?? "";
}

interface ShellTranscript {
  cwd: string | null;
  transcript: string;
}

function parseShellTranscript(
  chip: ToolCallChip,
  rawResponse: string | null,
  xml: ParsedXml | null,
): ShellTranscript {
  const command = stringParam(chip.params.command) || stringParam(chip.params.cmd);
  const rawBody = xml?.body ?? rawResponse ?? "";
  const shellMatch = rawBody.match(/<shell\b([^>]*)>([\s\S]*?)<\/shell>/i);
  const shellAttrs = shellMatch ? parseXmlAttrs(shellMatch[1]) : new Map();
  const shellBody = shellMatch ? shellMatch[2] : rawBody;
  const historyMatch = shellBody.match(
    /<shell_history\b[^>]*>([\s\S]*?)<\/shell_history>/i,
  );
  const history = historyMatch ? decodeXmlEntities(historyMatch[1]).trim() : "";
  const cwd = shellAttrs.get("cwd") ?? stringParam(chip.params.cwd) ?? null;

  if (chip.status === "running" && !history && !rawBody.trim()) {
    return {
      cwd,
      transcript: command ? `$ ${command}\n\nrunning...` : "running...",
    };
  }

  if (chip.status === "running") {
    const currentOutputMatch = shellBody.match(
      /<current_output\b[^>]*>([\s\S]*?)<\/current_output>/i,
    );
    const liveOutput = history
      ? shellHistoryOutputForCommand(history, command)
      : currentOutputMatch
        ? decodeXmlEntities(currentOutputMatch[1]).trim()
        : decodeXmlEntities(rawBody)
            .replace(/<\/?shell[^>]*>/gi, "")
            .replace(/<current_input\b[^>]*>[\s\S]*?<\/current_input>/gi, "")
            .replace(/<\/?current_output[^>]*>/gi, "")
            .trim();
    return {
      cwd,
      transcript:
        [formatShellTranscript(command, liveOutput), "running..."]
          .filter(Boolean)
          .join("\n\n"),
    };
  }

  if (chip.status === "error") {
    const error = chip.error ?? "Shell command failed.";
    return {
      cwd,
      transcript: command ? `$ ${command}\n\n${error}` : error,
    };
  }

  if (history) {
    const output = shellHistoryOutputForCommand(history, command);
    return {
      cwd,
      transcript: formatShellTranscript(command, output || history),
    };
  }

  const cleanedBody = decodeXmlEntities(rawBody)
    .replace(/^✅\s*\*\*shell::execute\*\*\s*/i, "")
    .replace(/<\/?shell[^>]*>/gi, "")
    .replace(/<\/?shell_history[^>]*>/gi, "")
    .trim();
  return {
    cwd,
    transcript: formatShellTranscript(command, cleanedBody) || "No shell output.",
  };
}

function formatShellTranscript(command: string, output: string): string {
  const prompt = command ? `$ ${command}` : "";
  const body = output.trim();
  return [prompt, body].filter(Boolean).join("\n\n");
}

function stripShellHistoryPrompt(history: string): string {
  const normalized = history.replace(/\r\n/g, "\n").trim();
  if (!normalized.startsWith("$ ")) return normalized;
  return normalized.split("\n").slice(1).join("\n").trimStart();
}

function shellHistoryOutputForCommand(history: string, command: string): string {
  const normalized = history.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  if (!normalized.includes("\n$ ")) {
    return stripShellHistoryPrompt(normalized);
  }

  const blocks = normalized.split(/\n(?=\$ )/g);
  const target = normalizeShellCommand(command);
  const matchingBlock = target
    ? [...blocks]
        .reverse()
        .find((block) => {
          const firstLine = block.split("\n", 1)[0] ?? "";
          const blockCommand = firstLine.replace(/^\$\s*/, "");
          return normalizeShellCommand(blockCommand) === target;
        })
    : null;

  return stripShellHistoryPrompt(matchingBlock ?? blocks[blocks.length - 1] ?? "");
}

function normalizeShellCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function statusGlyph(status: ToolCallChip["status"]) {
  if (status === "running") {
    return () => <Loader className="size-3 shrink-0 animate-spin text-muted-foreground" />;
  }
  if (status === "error") {
    return () => <X className="size-3 shrink-0 text-destructive" />;
  }
  return () => <Check className="size-3 shrink-0 text-muted-foreground" />;
}

function paramsAsString(params: Record<string, unknown>): string {
  if (!params || Object.keys(params).length === 0) return "";
  try {
    return JSON.stringify(params, null, 2);
  } catch {
    return String(params);
  }
}

function rawRequestPayload(chip: ToolCallChip): Record<string, unknown> {
  const params =
    chip.params && typeof chip.params === "object" ? chip.params : {};
  return {
    ...params,
    tool_call_id: chip.toolCallId ?? null,
  };
}

function stringifyResult(result: unknown): string {
  if (result == null) return "null";
  if (typeof result === "string") return result;
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

function stringParam(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function stableToolParamsKey(params: Record<string, unknown>): string {
  try {
    return JSON.stringify(params, Object.keys(params).sort());
  } catch {
    return String(params);
  }
}

interface ParsedXml {
  tag: string;
  attrs: { key: string; value: string }[];
  body: string;
}

// Match `<tag attr="..." ...>BODY</tag>` — the shape the LLM sees for
// rendered scaffold @operation results. Single top-level tag only.
function tryParseXml(text: string): ParsedXml | null {
  const m = text.trim().match(/^<([a-zA-Z_][\w-]*)\s*([^>]*?)>([\s\S]*)<\/\1>\s*$/);
  if (!m) return null;
  const [, tag, attrsRaw, body] = m;
  const attrs = Array.from(parseXmlAttrs(attrsRaw), ([key, value]) => ({
    key,
    value,
  }));
  return { tag, attrs, body: body.trim() };
}

function parseXmlAttrs(attrsRaw: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const attrRe = /([a-zA-Z_][\w-]*)\s*=\s*"([^"]*)"/g;
  let am: RegExpExecArray | null;
  while ((am = attrRe.exec(attrsRaw)) !== null) {
    attrs.set(am[1], decodeXmlEntities(am[2]));
  }
  return attrs;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
