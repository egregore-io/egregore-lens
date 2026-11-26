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
  paths: string[];
  ambiguous: boolean;
};

const MAX_DIFF_EXTRACT_DEPTH = 4;

function pushUniquePath(target: string[], candidate: string | undefined): void {
  const trimmed = candidate?.trim();
  if (!trimmed) return;
  if (!target.includes(trimmed)) target.push(trimmed);
}

function combinePaths(
  inheritedPath: string | undefined,
  extra: readonly string[],
): string[] {
  const paths: string[] = [];
  pushUniquePath(paths, inheritedPath);
  for (const item of extra) pushUniquePath(paths, item);
  return paths;
}

function normalizeDiffHeaderPath(raw: string): string | undefined {
  let cleaned = raw.trim();
  if (!cleaned) return undefined;
  const tabIndex = cleaned.indexOf("\t");
  if (tabIndex >= 0) cleaned = cleaned.slice(0, tabIndex).trim();
  if (cleaned.length >= 2 && cleaned.startsWith('"') && cleaned.endsWith('"')) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned || cleaned === "/dev/null") return undefined;
  if (cleaned.startsWith("a/") || cleaned.startsWith("b/")) {
    cleaned = cleaned.slice(2);
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

function parseGitDiffHeaderPaths(line: string): string[] {
  const rest = line.slice("diff --git ".length).trim();
  if (!rest) return [];
  const tokens: string[] = [];
  const tokenRe = /"((?:\\.|[^"\\])*)"|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(rest)) !== null && tokens.length < 2) {
    tokens.push(match[1] ?? match[2] ?? "");
  }
  const paths: string[] = [];
  for (const token of tokens) {
    pushUniquePath(paths, normalizeDiffHeaderPath(token));
  }
  return paths;
}

function extractUnifiedDiffPaths(text: string): {
  paths: string[];
  ambiguous: boolean;
} {
  const lines = text.split(/\r?\n/);
  const paths: string[] = [];
  let gitHeaderCount = 0;
  let sawChangeBeforeHeader = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.startsWith("diff --git ")) {
      gitHeaderCount += 1;
      for (const parsed of parseGitDiffHeaderPaths(line)) {
        pushUniquePath(paths, parsed);
      }
      continue;
    }
    if (line.startsWith("+++ ")) {
      if (i > 0 && lines[i - 1]?.startsWith("--- ")) {
        pushUniquePath(paths, normalizeDiffHeaderPath(lines[i - 1]!.slice(4)));
      }
      pushUniquePath(paths, normalizeDiffHeaderPath(line.slice(4)));
      continue;
    }
    if (
      line.startsWith("--- ") &&
      i + 1 < lines.length &&
      lines[i + 1]?.startsWith("+++ ")
    ) {
      continue;
    }
    const patchFileMatch = line.match(
      /^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move\s+to):\s+(.+)$/,
    );
    if (patchFileMatch) {
      pushUniquePath(paths, normalizeDiffHeaderPath(patchFileMatch[1]!));
      continue;
    }
    if (paths.length === 0 && (line.startsWith("+") || line.startsWith("-"))) {
      sawChangeBeforeHeader = true;
    }
  }

  return {
    paths,
    ambiguous:
      paths.length > 1 ||
      (paths.length > 0 && sawChangeBeforeHeader) ||
      (gitHeaderCount > 1 && paths.length !== 1),
  };
}

function formatMultiFilePreview(
  paths: readonly string[],
  compactFallback: string,
): string {
  if (paths.length > 1) {
    const extraCount = paths.length - 1;
    return `${paths[0]} (+${extraCount} ${extraCount === 1 ? "file" : "files"})`;
  }
  if (paths.length === 1) {
    return `${paths[0]} (+other edits)`;
  }
  return compactFallback;
}

function buildFallbackPayload(
  input: unknown,
  extraContent: unknown,
  includeExtra: boolean,
): unknown {
  if (!includeExtra || extraContent === undefined) {
    return input && typeof input === "object" ? input : undefined;
  }
  if (!input || typeof input !== "object") {
    return extraContent;
  }
  if (isPlainObject(input)) {
    if (Object.keys(input).length === 0) return extraContent;
    if (!("content" in input)) return { ...input, content: extraContent };
    return { input, content: extraContent };
  }
  return { input, content: extraContent };
}

function diffSourceSignature(diff: ExtractedDiff): string {
  const normalizedPaths = [...diff.paths].sort();
  return JSON.stringify({
    paths: normalizedPaths,
    lines: diff.lines.map((line) => `${line.kind}:${line.text}`),
  });
}

function hasDiffEvidence(diff: ExtractedDiff): boolean {
  return diff.ambiguous || diff.lines.length > 0;
}

function combineDiffSources(
  sources: readonly ExtractedDiff[],
  basePaths: readonly string[] = [],
  baseAmbiguous = false,
): ExtractedDiff {
  const paths: string[] = [];
  for (const path of basePaths) pushUniquePath(paths, path);

  let anyAmbiguous = baseAmbiguous;
  const seenSignatures = new Set<string>();
  const distinctSources: ExtractedDiff[] = [];

  for (const source of sources) {
    if (!hasDiffEvidence(source)) continue;
    for (const path of source.paths) pushUniquePath(paths, path);
    if (source.ambiguous) {
      anyAmbiguous = true;
      continue;
    }
    if (source.lines.length > 0) {
      const signature = diffSourceSignature(source);
      if (!seenSignatures.has(signature)) {
        seenSignatures.add(signature);
        distinctSources.push(source);
      }
    }
  }

  if (paths.length > 1) anyAmbiguous = true;

  if (anyAmbiguous || distinctSources.length > 1) {
    return { lines: [], paths, ambiguous: true };
  }
  if (distinctSources.length === 1) {
    return { lines: distinctSources[0]!.lines, paths, ambiguous: false };
  }
  return { lines: [], paths, ambiguous: baseAmbiguous || paths.length > 1 };
}

function extractDiffFromValue(
  value: unknown,
  options: { allowPlainStrings: boolean; inheritedPath?: string; depth?: number },
): ExtractedDiff {
  const depth = options.depth ?? 0;
  if (depth > MAX_DIFF_EXTRACT_DEPTH || value === null || value === undefined) {
    return { lines: [], paths: [], ambiguous: false };
  }
  if (typeof value === "string") {
    if (!options.allowPlainStrings || value.length === 0) {
      return { lines: [], paths: [], ambiguous: false };
    }
    const patchInfo = extractUnifiedDiffPaths(value);
    const paths = combinePaths(options.inheritedPath, patchInfo.paths);
    return {
      lines: parseControlDiffLines(value),
      paths,
      ambiguous: patchInfo.ambiguous || paths.length > 1,
    };
  }
  if (Array.isArray(value)) {
    const lines: ControlRequestDiffLine[] = [];
    const paths: string[] = [];
    let anyAmbiguous = false;
    let sawOwnedChunk = false;
    let sawUnownedChunk = false;
    for (const item of value) {
      const extracted = extractDiffFromValue(item, {
        allowPlainStrings: options.allowPlainStrings,
        inheritedPath: options.inheritedPath,
        depth: depth + 1,
      });
      for (const path of extracted.paths) pushUniquePath(paths, path);
      if (extracted.ambiguous) anyAmbiguous = true;
      if (extracted.lines.length > 0) {
        lines.push(...extracted.lines);
        if (extracted.paths.length > 0) sawOwnedChunk = true;
        else sawUnownedChunk = true;
      }
    }
    return {
      lines,
      paths,
      ambiguous:
        anyAmbiguous || paths.length > 1 || (sawOwnedChunk && sawUnownedChunk),
    };
  }
  if (!isPlainObject(value)) return { lines: [], paths: [], ambiguous: false };

  const ownPath = pickNonEmptyString(value, "path", "file_path", "filePath")?.trim();
  const basePaths = combinePaths(options.inheritedPath, ownPath ? [ownPath] : []);
  const baseAmbiguous = basePaths.length > 1;
  const effectivePath = ownPath ?? options.inheritedPath;

  const mergeWithBase = (child: ExtractedDiff): ExtractedDiff => {
    const paths = [...basePaths];
    for (const path of child.paths) pushUniquePath(paths, path);
    return {
      lines: child.lines,
      paths,
      ambiguous: baseAmbiguous || child.ambiguous || paths.length > 1,
    };
  };

  const sources: ExtractedDiff[] = [];

  const oldText = pickString(value, "old_string", "oldText");
  const newText = pickString(value, "new_string", "newText");
  const pairLines = diffLinesFromOldNew(oldText, newText);
  if (pairLines.length > 0) {
    sources.push({ lines: pairLines, paths: basePaths, ambiguous: baseAmbiguous });
  }

  if ("diff" in value) {
    const fromDiff = extractDiffFromValue(value.diff, {
      allowPlainStrings: true,
      inheritedPath: effectivePath,
      depth: depth + 1,
    });
    if (hasDiffEvidence(fromDiff)) {
      sources.push(mergeWithBase(fromDiff));
    }
  }

  if ("patch" in value) {
    const fromPatch = extractDiffFromValue(value.patch, {
      allowPlainStrings: true,
      inheritedPath: effectivePath,
      depth: depth + 1,
    });
    if (hasDiffEvidence(fromPatch)) {
      sources.push(mergeWithBase(fromPatch));
    }
  }

  if (
    "edits" in value &&
    (Array.isArray(value.edits) || isPlainObject(value.edits))
  ) {
    const fromEdits = extractDiffFromValue(value.edits, {
      allowPlainStrings: false,
      inheritedPath: effectivePath,
      depth: depth + 1,
    });
    if (hasDiffEvidence(fromEdits)) {
      sources.push(mergeWithBase(fromEdits));
    }
  }

  if (value.type === "diff" && typeof value.text === "string" && value.text.length > 0) {
    const patchInfo = extractUnifiedDiffPaths(value.text);
    sources.push(
      mergeWithBase({
        lines: parseControlDiffLines(value.text),
        paths: patchInfo.paths,
        ambiguous: patchInfo.ambiguous,
      }),
    );
  }

  if ("content" in value && (Array.isArray(value.content) || isPlainObject(value.content))) {
    const fromContent = extractDiffFromValue(value.content, {
      allowPlainStrings: false,
      inheritedPath: effectivePath,
      depth: depth + 1,
    });
    if (hasDiffEvidence(fromContent)) {
      sources.push(mergeWithBase(fromContent));
    }
  }

  if ("arguments" in value && isPlainObject(value.arguments)) {
    const fromArgs = extractDiffFromValue(value.arguments, {
      allowPlainStrings: false,
      inheritedPath: effectivePath,
      depth: depth + 1,
    });
    if (hasDiffEvidence(fromArgs)) {
      sources.push(mergeWithBase(fromArgs));
    }
  }

  return combineDiffSources(sources, basePaths, baseAmbiguous);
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
    ? pickNonEmptyString(input, "path", "file_path", "filePath")?.trim()
    : undefined;

  const fromInput: ExtractedDiff = isPlainObject(input)
    ? extractDiffFromValue(input, { allowPlainStrings: false })
    : { lines: [], paths: [], ambiguous: false };
  const fromExtra: ExtractedDiff =
    extraContent !== undefined
      ? extractDiffFromValue(extraContent, {
          allowPlainStrings: false,
          inheritedPath: topPath,
        })
      : { lines: [], paths: [], ambiguous: false };

  const sources: ExtractedDiff[] = [];
  if (hasDiffEvidence(fromInput)) sources.push(fromInput);
  const extraHasDiff = hasDiffEvidence(fromExtra);
  if (extraHasDiff) sources.push(fromExtra);

  const extracted = combineDiffSources(
    sources,
    topPath ? [topPath] : [],
  );

  if (!extracted.ambiguous && extracted.lines.length > 0) {
    const path = extracted.paths[0] ?? topPath;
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

  const payload = buildFallbackPayload(input, extraContent, extraHasDiff);
  if (!payload || typeof payload !== "object") return undefined;

  try {
    const formattedArgs = JSON.stringify(payload, null, 2);
    if (!formattedArgs) return undefined;
    const compact = JSON.stringify(payload);
    if (extracted.ambiguous) {
      return {
        formattedArgs,
        previewLine: formatMultiFilePreview(extracted.paths, compact),
      };
    }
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
    typeof details.path === "string" && details.path.trim()
      ? details.path.trim()
      : undefined;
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
  const diffPaths: string[] = [];
  pushUniquePath(diffPaths, path);
  let diffAmbiguous = false;
  let allPlainLineEntries = true;

  if (Array.isArray(details.diffLines)) {
    const normalized: ControlRequestDiffLine[] = [];
    let sawOwnedChunk = false;
    let sawUnownedChunk = false;
    for (const entry of details.diffLines) {
      if (typeof entry === "string") {
        allPlainLineEntries = false;
        if (entry.length > 0) {
          const patchInfo = extractUnifiedDiffPaths(entry);
          const entryPaths = combinePaths(path, patchInfo.paths);
          for (const entryPath of entryPaths) pushUniquePath(diffPaths, entryPath);
          if (patchInfo.ambiguous || entryPaths.length > 1) diffAmbiguous = true;
          normalized.push(...parseControlDiffLines(entry));
          if (entryPaths.length > 0) sawOwnedChunk = true;
          else sawUnownedChunk = true;
        }
      } else if (isPlainObject(entry)) {
        if (typeof entry.text === "string") {
          const entryPath = pickNonEmptyString(entry, "path", "file_path", "filePath")?.trim();
          if (entryPath) pushUniquePath(diffPaths, entryPath);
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
          allPlainLineEntries = false;
          const extracted = extractDiffFromValue(entry, {
            allowPlainStrings: true,
            inheritedPath: path,
          });
          for (const entryPath of extracted.paths) pushUniquePath(diffPaths, entryPath);
          if (extracted.ambiguous) diffAmbiguous = true;
          if (extracted.lines.length > 0) {
            normalized.push(...extracted.lines);
            if (extracted.paths.length > 0) sawOwnedChunk = true;
            else sawUnownedChunk = true;
          }
        }
      }
    }
    if (sawOwnedChunk && sawUnownedChunk) diffAmbiguous = true;
    if (normalized.length > 0) diffLines = normalized;
  } else if (details.diffLines !== undefined && details.diffLines !== null) {
    allPlainLineEntries = false;
    const extracted = extractDiffFromValue(details.diffLines, {
      allowPlainStrings: true,
      inheritedPath: path,
    });
    for (const entryPath of extracted.paths) pushUniquePath(diffPaths, entryPath);
    if (extracted.ambiguous) diffAmbiguous = true;
    if (extracted.lines.length > 0) diffLines = extracted.lines;
  }

  if (diffLines && diffLines.length > 0) {
    const joinedInfo = extractUnifiedDiffPaths(
      diffLines.map((line) => line.text).join("\n"),
    );
    for (const joinedPath of joinedInfo.paths) pushUniquePath(diffPaths, joinedPath);
    if (joinedInfo.ambiguous) diffAmbiguous = true;
  }

  if (diffPaths.length > 1) diffAmbiguous = true;

  if (diffAmbiguous && details.diffLines !== undefined && details.diffLines !== null) {
    let fallbackArgs = formattedArgs;
    if (!fallbackArgs) {
      if (allPlainLineEntries && diffLines && diffLines.length > 0) {
        const rawText = diffLines.map((line) => line.text).join("\n");
        fallbackArgs =
          path && !rawText.includes(path)
            ? JSON.stringify({ path, diff: rawText }, null, 2)
            : rawText;
      } else {
        try {
          const payload = path
            ? { path, diffLines: details.diffLines }
            : details.diffLines;
          fallbackArgs = JSON.stringify(payload, null, 2);
        } catch {
          fallbackArgs = diffLines?.map((line) => line.text).join("\n");
        }
      }
    }
    const safePreview = formatMultiFilePreview(
      diffPaths,
      fallbackArgs ? firstPreviewLine(fallbackArgs) : (previewLine ?? ""),
    );
    return {
      ...(safePreview ? { previewLine: safePreview } : {}),
      ...(command ? { command } : {}),
      ...(fallbackArgs ? { formattedArgs: fallbackArgs } : {}),
    };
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
