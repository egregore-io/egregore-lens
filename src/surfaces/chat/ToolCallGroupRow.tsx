import { memo, useMemo, useState } from "react";
import {
  CheckCircle2,
  ChevronRight,
  Loader2,
  XCircle,
} from "lucide-react";
import type { ToolCallChip } from "@/lib/types";
import { ToolCallRow } from "./ToolCallRow";

interface Props {
  calls: ToolCallChip[];
}

function ToolCallGroupRowImpl({ calls }: Props) {
  const [open, setOpen] = useState(false);
  const summary = useMemo(() => summarizeToolCalls(calls), [calls]);
  const hasRunning = calls.some((call) => call.status === "running");
  const hasError = calls.some((call) => call.status === "error");

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="group flex min-w-0 max-w-full items-center gap-2 self-start rounded-md px-0.5 py-1 text-left text-xs text-muted-foreground hover:text-foreground"
        title={summary.detail}
      >
        <StatusIcon running={hasRunning} error={hasError} />
        <span className="min-w-0 truncate">{summary.label}</span>
        <ChevronRight
          className={`size-3 shrink-0 opacity-0 transition group-hover:opacity-100 ${
            open ? "rotate-90" : ""
          }`}
        />
      </button>
      {open && (
        <div className="ml-5 flex min-w-0 flex-col gap-1.5">
          {calls.map((call) => (
            <ToolCallRow key={call.id} chip={call} />
          ))}
        </div>
      )}
    </div>
  );
}

export const ToolCallGroupRow = memo(ToolCallGroupRowImpl);

function StatusIcon({
  error,
  running,
}: {
  error: boolean;
  running: boolean;
}) {
  const cls = "size-3.5 shrink-0";
  if (running) {
    return <Loader2 className={`${cls} animate-spin text-muted-foreground`} />;
  }
  if (error) return <XCircle className={`${cls} text-destructive`} />;
  return <CheckCircle2 className={`${cls} text-muted-foreground`} />;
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
  if (
    haystack.includes("shell") ||
    haystack.includes("terminal") ||
    typeof call.params.command === "string"
  ) {
    return "command";
  }
  return "other";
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
