import { memo, useMemo, useState } from "react";
import {
  CheckCircle2,
  CircleHelp,
  ChevronRight,
  XCircle,
} from "lucide-react";
import { Button, Spinner } from "@/ui/design/primitives";
import type { ToolCallChip } from "@/lib/types";
import { DisclosureBody } from "./tool-call/DisclosureBody";
import { ShellTerminal } from "./tool-call/ShellTerminal";
import { isShellTool } from "./tool-call/toolKinds";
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
  /** Expand/collapse EVERY group in the transcript — rendered as a small
   * control on the group header row itself (not a floating pill). */
  onToggleAll?: () => void;
  allOpen?: boolean;
}

function ToolCallGroupRowImpl({
  bodyHeightPx,
  calls,
  onCallOpenChange,
  onCallRawChange,
  onOpenChange,
  onToggleAll,
  allOpen,
  open,
  openCalls,
  rawCalls,
}: Props) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const summary = useMemo(() => summarizeToolCalls(calls), [calls]);
  const segments = useMemo(() => segmentToolCalls(calls), [calls]);
  const hasRunning = calls.some((call) => call.status === "running");
  const hasUnknown = calls.some((call) => call.status === "unknown");
  const canOpen = !hasRunning;
  const isOpen = canOpen && (open ?? uncontrolledOpen);
  // Only the CALL that errored goes red (its own row / prompt line); the
  // group chrome stays neutral unless EVERY call failed — the "N errors"
  // text in the label carries the signal.
  const allErrored =
    calls.length > 0 && calls.every((call) => call.status === "error");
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
    <div
      className="lens-tool-group u-stack u-gap-1"
      data-status={allErrored ? "error" : hasRunning ? "running" : hasUnknown ? "unknown" : "done"}
      data-auxiliary={isAuxiliaryGroup ? "true" : "false"}
    >
      <div className="lens-tool-group-head u-row u-min-w-0">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => setOpen(!isOpen)}
          disabled={!canOpen}
          className="lens-tool-group-toggle u-min-w-0 u-flex-1"
          title={canOpen ? summary.detail : `${summary.detail} Complete before opening.`}
        >
          <StatusIcon running={hasRunning} error={allErrored} unknown={hasUnknown} auxiliary={isAuxiliaryGroup} />
          <span className="lens-tool-group-label u-min-w-0 u-truncate">{summary.label}</span>
          <span className="lens-tool-group-names u-min-w-0 u-truncate">
            · {summary.detail}
          </span>
          <ChevronRight
            className="lens-tool-group-caret u-shrink-0"
            data-open={isOpen ? "true" : "false"}
          />
        </Button>
        {onToggleAll ? (
          <button
            type="button"
            className="lens-tool-group-expand-all u-shrink-0"
            onClick={onToggleAll}
          >
            {allOpen ? "Collapse all" : "Expand all"}
          </button>
        ) : null}
      </div>
      <DisclosureBody open={isOpen}>
        <div
          className="lens-tool-group-body u-stack u-gap-1"
          data-constrained={bodyConstrained ? "true" : "false"}
          style={
            bodyConstrained
              ? { height: bodyHeightPx, maxHeight: bodyHeightPx }
              : undefined
          }
        >
          {segments.map((segment) =>
            segment.kind === "terminal" ? (
              <ShellTerminal key={segment.key} calls={segment.calls} />
            ) : (
              <ToolCallRow
                key={segment.call.id}
                chip={segment.call}
                open={openCalls?.has(segment.call.id)}
                raw={rawCalls?.has(segment.call.id)}
                onOpenChange={
                  onCallOpenChange
                    ? (nextOpen) => onCallOpenChange(segment.call.id, nextOpen)
                    : undefined
                }
                onRawChange={
                  onCallRawChange
                    ? (nextRaw) => onCallRawChange(segment.call.id, nextRaw)
                    : undefined
                }
              />
            ),
          )}
        </div>
      </DisclosureBody>
    </div>
  );
}

export const ToolCallGroupRow = memo(ToolCallGroupRowImpl);

function StatusIcon({
  auxiliary,
  error,
  running,
  unknown,
}: {
  auxiliary?: boolean;
  error: boolean;
  running: boolean;
  unknown: boolean;
}) {
  const cls = "lens-tool-group-glyph u-shrink-0";
  const tone = auxiliary ? "auxiliary" : "default";
  if (running) {
    return <Spinner className={`${cls} lens-tool-spin`} data-tone={tone} />;
  }
  if (error) return <XCircle className={cls} data-tone="error" />;
  if (unknown) return <CircleHelp className={cls} data-tone={tone} />;
  return <CheckCircle2 className={cls} data-tone={tone} />;
}

// Consecutive shell calls collapse into ONE terminal the user scrolls
// through; only non-shell calls keep their own chip row.
type ToolBodySegment =
  | { kind: "terminal"; key: string; calls: ToolCallChip[] }
  | { kind: "call"; call: ToolCallChip };

function segmentToolCalls(calls: ToolCallChip[]): ToolBodySegment[] {
  const segments: ToolBodySegment[] = [];
  for (const call of calls) {
    const last = segments[segments.length - 1];
    if (!isShellTool(call)) {
      segments.push({ call, kind: "call" });
    } else if (last?.kind === "terminal") {
      last.calls.push(call);
    } else {
      segments.push({ calls: [call], key: call.id, kind: "terminal" });
    }
  }
  return segments;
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
    unknown: 0,
    other: 0,
  };

  const words = new Set<string>();
  for (const call of calls) {
    if (call.words) {
      words.add(call.words.title);
      if (call.status === "error") counts.errors += 1;
      if (call.status === "running") counts.running += 1;
      continue;
    }
    const kind = classifyToolCall(call);
    if (call.status === "unknown") {
      counts.unknown += 1;
      continue;
    }
    if (call.status === "error") counts.errors += 1;
    if (call.status === "running") counts.running += 1;

    if (kind === "approval") counts.approvals += 1;
    else if (kind === "command") counts.commands += 1;
    else if (kind === "edit") counts.edits.add(pathForCall(call) ?? call.id);
    else if (kind === "file") counts.files.add(pathForCall(call) ?? call.id);
    else if (kind === "search") counts.searches += 1;
    else counts.other += 1;
  }

  const parts: string[] = [...words].map((title) => title.charAt(0).toLowerCase() + title.slice(1));
  if (counts.unknown > 0) parts.push("Result unavailable");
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
    // Unique tool names only — "shell_execute, shell_execute, …" five times
    // says nothing the count in the label doesn't.
    detail: [...new Set(calls.flatMap((call) => (call.words ? [] : [call.name])))].join(", "),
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
