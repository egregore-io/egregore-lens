// Per-mode formatting for system_control decision cards.
//
// Source of truth: egregore's control purposes (see egregore-v2
// internal/plans/2026-06-10-lens-task-control-integration-handoff.md and
// the system_control research of 2026-06-11). Each purpose is a distinct
// MODE with its own semantics; unknown purposes fall back to generic copy
// so new egregore modes degrade gracefully instead of breaking.

import type { ControlRequestEntry } from "@/stores/controlRequests/controlRequests";
import type {
  ControlRequestDetails,
  ControlRequestDiffLine,
} from "@/ui/workbench/contracts/types";

type ControlPresentation = Pick<ControlRequestEntry, "purpose" | "metadata">;

type ControlActionFormat = {
  label: string;
  tone?: "default" | "danger";
};

type ControlPurposeFormat = {
  kicker: string;
  title: (entry: ControlPresentation) => string;
  detail?: (entry: ControlPresentation) => string | null;
  actions: Record<string, ControlActionFormat>;
};

function meta(entry: ControlPresentation, key: string): string | null {
  const value = entry.metadata[key];
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

export function userMayAnswerControlRequest({
  audience,
}: Pick<ControlRequestEntry, "audience">): boolean {
  return audience === "user" || audience === "both";
}

export function controlRequestVisibleForSession(
  {
    resolution,
    sessionId,
  }: Pick<ControlRequestEntry, "resolution" | "sessionId">,
  activeSessionId: string | null,
): boolean {
  // A request belongs to exactly ONE session — the one whose agent is asking —
  // and shows only there (read off the current session). It is never a
  // global/null card that leaks into every other session and the draft. A
  // request that lost its session anchor (sessionId null) is not "current" and
  // shows nowhere here, rather than everywhere.
  return !resolution && activeSessionId !== null && sessionId === activeSessionId;
}

export function selectVisibleControlRequestsForSession<T extends Pick<ControlRequestEntry, "resolution" | "sessionId" | "audience">>(
  entries: readonly T[],
  activeSessionId: string | null,
): T[] {
  const visible = entries.filter((entry) =>
    controlRequestVisibleForSession(entry, activeSessionId),
  );
  const answerable: T[] = [];
  const passive: T[] = [];
  for (const entry of visible) {
    if (userMayAnswerControlRequest(entry)) answerable.push(entry);
    else passive.push(entry);
  }
  return [...answerable, ...passive];
}

export function selectVisibleControlRequestForSession<T extends Pick<ControlRequestEntry, "resolution" | "sessionId" | "audience">>(
  entries: readonly T[],
  activeSessionId: string | null,
): T | null {
  return selectVisibleControlRequestsForSession(entries, activeSessionId)[0] ?? null;
}

const PURPOSE_FORMATS: Record<string, ControlPurposeFormat> = {
  // ONE generic still-running envelope for every deferred task — shell command
  // or plain tool alike (egregore's runtime `task_wait`, the mirror of
  // `task_complete`). The category rides in metadata: `command` (shell) or
  // `tool_name` (tool); `elapsed_seconds` / `cwd` / `output_tail` when present.
  task_wait: {
    kicker: "running task",
    title: (entry) => {
      const what = meta(entry, "command") ?? meta(entry, "tool_name");
      return what ? `Still running: ${what}` : "Task still running";
    },
    detail: (entry) => {
      const raw = entry.metadata["elapsed_seconds"];
      const seconds =
        typeof raw === "number"
          ? raw
          : typeof raw === "string"
            ? Number(raw)
            : NaN;
      const elapsed = Number.isFinite(seconds) ? Math.round(seconds) : null;
      const cwd = meta(entry, "cwd");
      const parts = [
        elapsed !== null ? `${elapsed}s elapsed` : null,
        cwd ? `in ${cwd}` : null,
      ].filter(Boolean);
      return parts.length ? parts.join(" · ") : null;
    },
    actions: {
      wait: { label: "Keep waiting" },
      read: { label: "Peek at output" },
      background: { label: "Move to background" },
      cancel: { label: "Cancel task", tone: "danger" },
    },
  },
  task_complete: {
    kicker: "task finished",
    title: (entry) => {
      const tool = meta(entry, "tool_name");
      const status = meta(entry, "status");
      const base = tool ? `${tool} finished` : "Background task finished";
      return status && status !== "completed" ? `${base} (${status})` : base;
    },
    actions: {
      read: { label: "Show full output" },
      acknowledge: { label: "Dismiss" },
    },
  },
  runtime_notice: {
    kicker: "runtime notice",
    title: () => "The runtime raised a notice",
    actions: {
      acknowledge: { label: "Acknowledge" },
      dismiss: { label: "Dismiss" },
    },
  },
  agent_message: {
    kicker: "agent message",
    title: () => "Message from another agent",
    actions: {
      accept: { label: "Accept" },
      reply: { label: "Reply" },
      defer: { label: "Defer" },
      ignore: { label: "Ignore" },
    },
  },
  failed_message: {
    kicker: "delivery failed",
    title: () => "A message failed to deliver",
    actions: {
      retry: { label: "Retry" },
      defer: { label: "Defer" },
      drop: { label: "Drop", tone: "danger" },
      escalate: { label: "Escalate" },
    },
  },
  file_close_confirmation: {
    kicker: "file manager",
    title: () => "Close these files?",
    detail: (entry) => meta(entry, "paths"),
    actions: {
      yes: { label: "Close files" },
      no: { label: "Keep open" },
    },
  },
};

export function controlRequestKicker(entry: ControlPresentation): string {
  return PURPOSE_FORMATS[entry.purpose]?.kicker ?? "decision needed";
}

export function controlRequestTitle(entry: ControlPresentation): string {
  const format = PURPOSE_FORMATS[entry.purpose];
  if (format) return format.title(entry);
  const purpose = entry.purpose.replace(/_/g, " ");
  const toolName = meta(entry, "tool_name");
  return toolName ? `${purpose} — ${toolName}` : purpose;
}

export function controlRequestDetail(
  entry: ControlPresentation,
): string | null {
  return PURPOSE_FORMATS[entry.purpose]?.detail?.(entry) ?? null;
}

export function controlActionFormat(
  entry: ControlPresentation,
  action: string,
): ControlActionFormat {
  return (
    PURPOSE_FORMATS[entry.purpose]?.actions[action] ?? {
      label: action.replace(/_/g, " "),
    }
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickString(
  record: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function pickNonEmptyString(
  record: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

export function firstPreviewLine(text: string): string {
  const first = text.split("\n").find((line) => line.trim().length > 0) ?? text;
  return first.replace(/\s*\\$/, "").trim();
}

export function extractControlCommandPreview(input: unknown): string | undefined {
  if (typeof input === "string") return input;
  if (!isPlainObject(input) || !("command" in input)) return undefined;
  const command = input.command;
  if (typeof command === "string") return command;
  if (Array.isArray(command) && command.every((part) => typeof part === "string")) {
    return JSON.stringify(command);
  }
  return undefined;
}

export function parseControlDiffLines(text: string): ControlRequestDiffLine[] {
  return text.split("\n").map((line) => ({
    kind: line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx",
    text: line,
  }));
}

function diffLinesFromOldNew(
  oldText: string | undefined,
  newText: string | undefined,
): ControlRequestDiffLine[] {
  const lines: ControlRequestDiffLine[] = [];
  if (oldText !== undefined) {
    for (const line of oldText.split("\n")) {
      lines.push({ kind: "del", text: `- ${line}` });
    }
  }
  if (newText !== undefined) {
    for (const line of newText.split("\n")) {
      lines.push({ kind: "add", text: `+ ${line}` });
    }
  }
  return lines;
}

type ExtractedDiff = {
  lines: ControlRequestDiffLine[];
  path?: string;
};

const MAX_DIFF_EXTRACT_DEPTH = 4;

function extractDiffFromValue(
  value: unknown,
  options: { allowPlainStrings: boolean; depth?: number },
): ExtractedDiff {
  const depth = options.depth ?? 0;
  if (depth > MAX_DIFF_EXTRACT_DEPTH || value === null || value === undefined) {
    return { lines: [] };
  }
  if (typeof value === "string") {
    if (!options.allowPlainStrings || value.length === 0) return { lines: [] };
    return { lines: parseControlDiffLines(value) };
  }
  if (Array.isArray(value)) {
    const lines: ControlRequestDiffLine[] = [];
    let firstPath: string | undefined;
    for (const item of value) {
      const extracted = extractDiffFromValue(item, {
        allowPlainStrings: options.allowPlainStrings,
        depth: depth + 1,
      });
      if (!firstPath && extracted.path) firstPath = extracted.path;
      if (extracted.lines.length > 0) lines.push(...extracted.lines);
    }
    return { lines, path: firstPath };
  }
  if (!isPlainObject(value)) return { lines: [] };

  const ownPath = pickNonEmptyString(value, "path", "file_path", "filePath");

  const oldText = pickString(value, "old_string", "oldText");
  const newText = pickString(value, "new_string", "newText");
  const pairLines = diffLinesFromOldNew(oldText, newText);
  if (pairLines.length > 0) {
    return { lines: pairLines, path: ownPath };
  }

  if ("diff" in value) {
    const fromDiff = extractDiffFromValue(value.diff, {
      allowPlainStrings: true,
      depth: depth + 1,
    });
    if (fromDiff.lines.length > 0) {
      return { lines: fromDiff.lines, path: ownPath ?? fromDiff.path };
    }
  }

  if ("patch" in value) {
    const fromPatch = extractDiffFromValue(value.patch, {
      allowPlainStrings: true,
      depth: depth + 1,
    });
    if (fromPatch.lines.length > 0) {
      return { lines: fromPatch.lines, path: ownPath ?? fromPatch.path };
    }
  }

  if (value.type === "diff" && typeof value.text === "string" && value.text.length > 0) {
    return { lines: parseControlDiffLines(value.text), path: ownPath };
  }

  if ("content" in value && (Array.isArray(value.content) || isPlainObject(value.content))) {
    const fromContent = extractDiffFromValue(value.content, {
      allowPlainStrings: false,
      depth: depth + 1,
    });
    if (fromContent.lines.length > 0) {
      return { lines: fromContent.lines, path: ownPath ?? fromContent.path };
    }
  }

  if ("arguments" in value && isPlainObject(value.arguments)) {
    const fromArgs = extractDiffFromValue(value.arguments, {
      allowPlainStrings: false,
      depth: depth + 1,
    });
    if (fromArgs.lines.length > 0) {
      return { lines: fromArgs.lines, path: ownPath ?? fromArgs.path };
    }
  }

  return { lines: [], path: ownPath };
}

export function extractControlRequestDetails(
  input: unknown,
  extraContent?: unknown,
): ControlRequestDetails | undefined {
  const cmd = extractControlCommandPreview(input);
  if (cmd !== undefined) {
    return {
      previewLine: firstPreviewLine(cmd),
      command: cmd,
    };
  }

  const topPath = isPlainObject(input)
    ? pickNonEmptyString(input, "path", "file_path", "filePath")
    : undefined;

  let extracted: ExtractedDiff = isPlainObject(input)
    ? extractDiffFromValue(input, { allowPlainStrings: false })
    : { lines: [] };

  if (extracted.lines.length === 0 && extraContent !== undefined) {
    extracted = extractDiffFromValue(extraContent, { allowPlainStrings: false });
  }

  if (extracted.lines.length > 0) {
    const path = topPath ?? extracted.path;
    const firstChanged =
      extracted.lines.find((line) => line.kind !== "ctx")?.text ??
      extracted.lines[0]?.text ??
      "";
    return {
      path,
      diffLines: extracted.lines,
      previewLine: path ? `${path}  ${firstChanged}`.trim() : firstChanged,
    };
  }

  if (!input || typeof input !== "object") return undefined;

  try {
    const formattedArgs = JSON.stringify(input, null, 2);
    if (!formattedArgs) return undefined;
    const compact = JSON.stringify(input);
    return {
      path: topPath,
      formattedArgs,
      previewLine: topPath ? `${topPath}  ${compact}`.trim() : compact,
    };
  } catch {
    return undefined;
  }
}

export function normalizeControlRequestDetails(
  details: unknown,
): ControlRequestDetails | undefined {
  if (!isPlainObject(details)) return undefined;
  const path =
    typeof details.path === "string" && details.path ? details.path : undefined;
  const command =
    typeof details.command === "string" && details.command
      ? details.command
      : undefined;
  const formattedArgs =
    typeof details.formattedArgs === "string" && details.formattedArgs
      ? details.formattedArgs
      : undefined;
  const previewLine =
    typeof details.previewLine === "string" && details.previewLine
      ? details.previewLine
      : undefined;

  let diffLines: ControlRequestDiffLine[] | undefined;
  if (Array.isArray(details.diffLines)) {
    const normalized: ControlRequestDiffLine[] = [];
    for (const entry of details.diffLines) {
      if (typeof entry === "string") {
        if (entry.length > 0) normalized.push(...parseControlDiffLines(entry));
      } else if (isPlainObject(entry)) {
        if (typeof entry.text === "string") {
          const kind =
            entry.kind === "add" || entry.kind === "del" || entry.kind === "ctx"
              ? entry.kind
              : entry.text.startsWith("+")
                ? "add"
                : entry.text.startsWith("-")
                  ? "del"
                  : "ctx";
          normalized.push({ kind, text: entry.text });
        } else {
          const extracted = extractDiffFromValue(entry, {
            allowPlainStrings: true,
          });
          normalized.push(...extracted.lines);
        }
      }
    }
    if (normalized.length > 0) diffLines = normalized;
  } else if (details.diffLines !== undefined && details.diffLines !== null) {
    const extracted = extractDiffFromValue(details.diffLines, {
      allowPlainStrings: true,
    });
    if (extracted.lines.length > 0) diffLines = extracted.lines;
  }

  if (!path && !command && !formattedArgs && !previewLine && !diffLines) {
    return undefined;
  }

  return {
    ...(previewLine ? { previewLine } : {}),
    ...(path ? { path } : {}),
    ...(command ? { command } : {}),
    ...(diffLines ? { diffLines } : {}),
    ...(formattedArgs ? { formattedArgs } : {}),
  };
}
