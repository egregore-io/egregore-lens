import {
  memo,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  CheckCircle2,
  ChevronRight,
  Loader2,
  XCircle,
} from "lucide-react";
import { Button } from "@/ui/design/primitives";
import type { ToolCallChip } from "@/lib/types";
import { ToolCallRow } from "./ToolCallRow";

interface Props {
  calls: ToolCallChip[];
  open?: boolean;
  bodyHeightPx?: number;
  openCalls?: ReadonlySet<string>;
  rawCalls?: ReadonlySet<string>;
  onOpenChange?: (open: boolean) => void;
  onCallOpenChange?: (id: string, open: boolean) => void;
  onCallRawChange?: (id: string, raw: boolean) => void;
}

function ToolCallGroupRowImpl({
  bodyHeightPx,
  calls,
  onCallOpenChange,
  onCallRawChange,
  onOpenChange,
  open,
  openCalls,
  rawCalls,
}: Props) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const summary = useMemo(() => summarizeToolCalls(calls), [calls]);
  const hasRunning = calls.some((call) => call.status === "running");
  const canOpen = !hasRunning;
  const isOpen = canOpen && (open ?? uncontrolledOpen);
  const hasError = calls.some((call) => call.status === "error");
  const isAuxiliaryGroup =
    calls.length > 0 && calls.every((call) => call.rowSource === "auxiliary_pact");
  const bodyConstrained =
    bodyHeightPx != null && !isNaturalHeightToolGroup(calls, rawCalls);
  const setOpen = (nextOpen: boolean) => {
    if (!canOpen) return;
    if (onOpenChange) onOpenChange(nextOpen);
    else setUncontrolledOpen(nextOpen);
  };

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={() => setOpen(!isOpen)}
        disabled={!canOpen}
        className={`group flex min-w-0 max-w-full items-center gap-1.5 self-start rounded px-1 py-0.5 text-left text-[11px] leading-5 focus:outline-none focus-visible:ring-1 ${
          isAuxiliaryGroup
            ? "text-sky-200/80 hover:bg-sky-400/10 hover:text-sky-100 focus-visible:ring-sky-400/50"
            : "text-muted-foreground hover:bg-muted/30 hover:text-foreground focus-visible:ring-border/70"
        } ${
          canOpen ? "" : "cursor-default opacity-75 hover:bg-transparent"
        }`}
        title={canOpen ? summary.detail : `${summary.detail} Complete before opening.`}
      >
        <StatusIcon running={hasRunning} error={hasError} auxiliary={isAuxiliaryGroup} />
        <span className="min-w-0 truncate">{summary.label}</span>
        <ChevronRight
          className={`size-3 shrink-0 opacity-50 transition group-hover:opacity-100 ${
            isOpen ? "rotate-90" : ""
          }`}
        />
      </Button>
      <DisclosureBody open={isOpen}>
        <div
          className={`ml-4 flex min-w-0 flex-col gap-1 border-l pl-2 pr-1 ${
            hasError
              ? "border-[color-mix(in_srgb,var(--lens-danger)_48%,transparent)]"
              : hasRunning
                ? "border-[color-mix(in_srgb,var(--lens-accent)_38%,transparent)]"
                : isAuxiliaryGroup
                  ? "border-sky-400/30"
                  : "border-border/40"
          } ${
            bodyConstrained ? "overflow-y-auto" : "overflow-visible"
          }`}
          style={
            bodyConstrained
              ? { height: bodyHeightPx, maxHeight: bodyHeightPx }
              : undefined
          }
        >
          {calls.map((call) => (
            <ToolCallRow
              key={call.id}
              chip={call}
              open={openCalls?.has(call.id)}
              raw={rawCalls?.has(call.id)}
              onOpenChange={
                onCallOpenChange
                  ? (nextOpen) => onCallOpenChange(call.id, nextOpen)
                  : undefined
              }
              onRawChange={
                onCallRawChange
                  ? (nextRaw) => onCallRawChange(call.id, nextRaw)
                  : undefined
              }
            />
          ))}
        </div>
      </DisclosureBody>
    </div>
  );
}

export const ToolCallGroupRow = memo(ToolCallGroupRowImpl);

const DISCLOSURE_ANIMATION_MS = 160;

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

function StatusIcon({
  auxiliary,
  error,
  running,
}: {
  auxiliary?: boolean;
  error: boolean;
  running: boolean;
}) {
  const cls = "size-3.5 shrink-0";
  if (running) {
    return (
      <Loader2
        className={`${cls} animate-spin ${auxiliary ? "text-sky-300" : "text-muted-foreground"}`}
      />
    );
  }
  if (error) return <XCircle className={`${cls} text-destructive`} />;
  return (
    <CheckCircle2
      className={`${cls} ${auxiliary ? "text-sky-300" : "text-muted-foreground"}`}
    />
  );
}

interface ToolCallSummary {
  label: string;
  detail: string;
}

function summarizeToolCalls(calls: ToolCallChip[]): ToolCallSummary {
  const counts = {
    approvals: 0,
    commands: 0,
    edits: new Set<string>(),
    files: new Set<string>(),
    searches: 0,
    errors: 0,
    running: 0,
    other: 0,
  };

  for (const call of calls) {
    const kind = classifyToolCall(call);
    if (call.status === "error") counts.errors += 1;
    if (call.status === "running") counts.running += 1;

    if (kind === "approval") counts.approvals += 1;
    else if (kind === "command") counts.commands += 1;
    else if (kind === "edit") counts.edits.add(pathForCall(call) ?? call.id);
    else if (kind === "file") counts.files.add(pathForCall(call) ?? call.id);
    else if (kind === "search") counts.searches += 1;
    else counts.other += 1;
  }

  const parts: string[] = [];
  if (counts.edits.size > 0) {
    parts.push(`edited ${formatCount(counts.edits.size, "file")}`);
  }
  if (counts.files.size > 0) {
    parts.push(`explored ${formatCount(counts.files.size, "file")}`);
  }
  if (counts.approvals > 0) {
    parts.push(`approved ${formatCount(counts.approvals, "request")}`);
  }
  if (counts.commands > 0) {
    parts.push(`ran ${formatCount(counts.commands, "command")}`);
  }
  if (counts.searches > 0) {
    parts.push(formatCount(counts.searches, "search"));
  }
  if (counts.other > 0) {
    parts.push(`used ${formatCount(counts.other, "tool")}`);
  }
  if (counts.errors > 0) {
    parts.push(`${formatCount(counts.errors, "error")}`);
  }
  if (counts.running > 0) {
    parts.push(`${formatCount(counts.running, "running call")}`);
  }

  const label =
    parts.length > 0
      ? capitalize(parts.join(", "))
      : `Used ${formatCount(calls.length, "tool")}`;

  return {
    label,
    detail: calls.map((call) => call.name).join(", "),
  };
}

type ToolCallKind =
  | "approval"
  | "command"
  | "edit"
  | "file"
  | "search"
  | "other";

function classifyToolCall(call: ToolCallChip): ToolCallKind {
  const haystack = `${call.name} ${stringParam(call.params.operation)} ${stringParam(
    call.params.action,
  )}`.toLowerCase();

  if (haystack.includes("approval") || haystack.includes("request")) {
    return "approval";
  }
  if (
    haystack.includes("edit") ||
    haystack.includes("write") ||
    haystack.includes("patch")
  ) {
    return "edit";
  }
  if (
    haystack.includes("shell") ||
    haystack.includes("terminal") ||
    typeof call.params.command === "string"
  ) {
    return "command";
  }
  if (
    haystack.includes("read") ||
    haystack.includes("file_manager") ||
    haystack.includes("file-manager")
  ) {
    return "file";
  }
  if (
    haystack.includes("search") ||
    haystack.includes("grep") ||
    isSearchCommand(stringParam(call.params.command))
  ) {
    return "search";
  }
  return "other";
}

function isNaturalHeightToolGroup(
  calls: ToolCallChip[],
  rawCalls: ReadonlySet<string> | undefined,
): boolean {
  return (
    calls.length > 0 &&
    calls.every((call) => isInternalNotesToolCall(call) && !rawCalls?.has(call.id))
  );
}

function isInternalNotesToolCall(call: ToolCallChip): boolean {
  const haystack = `${call.name} ${call.eventClass ?? ""}`.toLowerCase();
  return haystack.includes("internal_notes");
}

function pathForCall(call: ToolCallChip): string | null {
  const path = call.params.path;
  return typeof path === "string" && path.length > 0 ? path : null;
}

function stringParam(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isSearchCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  return /(^|\s)(rg|grep|find|fd|ls)\b/.test(trimmed);
}

function formatCount(count: number, singular: string) {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
