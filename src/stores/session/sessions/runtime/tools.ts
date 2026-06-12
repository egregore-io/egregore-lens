import {
  ASSISTANT_MESSAGE,
  TOOL_END,
  TOOL_START,
  USER_MESSAGE,
} from "@/lib/protocol";
import type { LensRuntimeContract } from "@/runtime";
import type { ToolEvent } from "@/runtime/types/events";
import type { SessionEvent } from "@/lib/sessionEvents";
import type {
  ChatMessage,
  ContextSnapshot,
  ShellCommandEntry,
  ToolCallChip,
} from "@/lib/types";
import type { HiddenToolStart, OptimisticUserMessage, ToolCallAnchor } from "./types";
import {
  compareToolCalls,
  normalizeToolCallChips,
  pruneResolvedOptimisticMessages,
} from "./chat";
import { isRecord, traceToolEvent } from "./trace";

export type SnapshotToolCallHydration = {
  calls: ToolCallChip[];
  projectedCount: number;
  liveRowsCount: number;
};

export function normalizeProjectedToolCall(
  item: ToolCallChip,
  sessionId?: string | null,
): ToolCallChip {
  const timestamp =
    typeof item.timestamp === "number"
      ? item.timestamp
      : typeof item.startedAtMs === "number"
        ? item.startedAtMs
        : Date.now();
  return {
    ...item,
    kind: "tool_call",
    name: recoverToolName(item.name, item.params, item.result),
    params: item.params && typeof item.params === "object" ? item.params : {},
    status: item.status ?? "running",
    timestamp,
    sessionId: item.sessionId ?? sessionId ?? null,
    rowSource: item.rowSource ?? "projector",
  };
}

export function upsertProjectedToolCall(
  prev: ToolCallChip[],
  item: ToolCallChip,
): ToolCallChip[] {
  const existingIndex = prev.findIndex((call) => {
    if (call.id === item.id) return true;
    if (item.toolCallId && call.toolCallId === item.toolCallId) return true;
    if (item.signature && call.signature === item.signature) return true;
    return false;
  });
  if (existingIndex >= 0) {
    const next = [...prev];
    next[existingIndex] = {
      ...next[existingIndex],
      ...item,
      id: item.id,
      rowSource: item.rowSource ?? "projector",
    };
    return pruneShadowToolCalls(next).sort(compareToolCalls);
  }
  return pruneShadowToolCalls([...prev, item]).sort(compareToolCalls);
}

export function hydrateToolCallsFromSnapshot(
  snapshot: ContextSnapshot | null | undefined,
  current: ToolCallChip[],
  options: { preserveLiveRows?: boolean } = {},
): SnapshotToolCallHydration {
  const projected = normalizeToolCallChips(snapshot?.tool_calls ?? []);
  if (projected.length === 0) {
    return {
      calls: options.preserveLiveRows ? current : [],
      projectedCount: 0,
      liveRowsCount: 0,
    };
  }

  const visibleCurrent = options.preserveLiveRows ? current : [];
  const projectedKeys = new Set(
    projected.map(
      (call) =>
        call.toolCallId ??
        call.signature ??
        call.id,
    ),
  );
  const liveRows = visibleCurrent.filter((call) => {
    if (call.status !== "running") return false;
    const key = call.toolCallId ?? call.signature ?? call.id;
    return !projectedKeys.has(key);
  });
  const enriched = enrichShellToolCallsFromSnapshot(
    [...projected, ...liveRows].sort(compareToolCalls),
    snapshot,
  );
  const calls = pruneShadowToolCalls(
    options.preserveLiveRows
      ? enriched
      : finalizeRunningToolCalls(enriched, null, "stopped"),
  ).sort(compareToolCalls);

  return {
    calls,
    projectedCount: projected.length,
    liveRowsCount: liveRows.length,
  };
}

export function mergeHydratedToolCalls(
  projected: ToolCallChip[],
  eventBacked: ToolCallChip[],
): ToolCallChip[] {
  if (eventBacked.length === 0) return projected;
  if (projected.length === 0) return eventBacked.slice().sort(compareToolCalls);
  const next = new Map<string, ToolCallChip>();
  for (const call of eventBacked) {
    next.set(call.toolCallId ?? call.signature ?? call.id, call);
  }
  for (const call of projected) {
    const key = call.toolCallId ?? call.signature ?? call.id;
    const existing = next.get(key);
    next.set(
      key,
      existing
        ? {
            ...existing,
            ...call,
            anchorMessageId: call.anchorMessageId ?? existing.anchorMessageId,
            anchorMessageCount: call.anchorMessageCount ?? existing.anchorMessageCount,
            result: call.result ?? existing.result,
            error: call.error ?? existing.error,
            durationMs: call.durationMs ?? existing.durationMs,
            endedAtMs: call.endedAtMs ?? existing.endedAtMs,
          }
        : call,
    );
  }
  return [...next.values()].sort(compareToolCalls);
}

export function pruneShadowToolCalls(calls: ToolCallChip[]): ToolCallChip[] {
  if (calls.length < 2) return calls;

  const concreteFileManagerPaths = new Set<string>();
  const concreteFileManagerParamSignatures = new Set<string>();
  const concreteParamSignatures = new Set<string>();
  const resolvedConcreteFileManagerPaths = new Set<string>();
  const resolvedConcreteFileManagerParamSignatures = new Set<string>();

  for (const call of calls) {
    const name = normalizeToolName(call.name);
    const paramsSignature = toolParamsSignature(call.params);
    if (paramsSignature && name !== "tool") {
      concreteParamSignatures.add(paramsSignature);
    }
    if (!isConcreteFileManagerToolName(name)) continue;
    if (paramsSignature) concreteFileManagerParamSignatures.add(paramsSignature);
    if (call.status !== "running" && paramsSignature) {
      resolvedConcreteFileManagerParamSignatures.add(`${name}:${paramsSignature}`);
    }
    for (const path of pathsFromToolCall(call)) {
      concreteFileManagerPaths.add(path);
      if (call.status !== "running") {
        resolvedConcreteFileManagerPaths.add(`${name}:${path}`);
      }
    }
  }

  return calls.filter((call) => {
    const name = normalizeToolName(call.name);
    const paramsSignature = toolParamsSignature(call.params);

    if (name === "tool" && paramsSignature && concreteParamSignatures.has(paramsSignature)) {
      return false;
    }

    if (call.status === "running" && isConcreteFileManagerToolName(name)) {
      if (
        paramsSignature &&
        resolvedConcreteFileManagerParamSignatures.has(`${name}:${paramsSignature}`)
      ) {
        return false;
      }
      const paths = pathsFromToolCall(call);
      if (paths.some((path) => resolvedConcreteFileManagerPaths.has(`${name}:${path}`))) {
        return false;
      }
    }

    if (name !== "file_manager") return true;

    if (
      paramsSignature &&
      concreteFileManagerParamSignatures.has(paramsSignature)
    ) {
      return false;
    }

    const paths = pathsFromToolCall(call);
    if (paths.length === 0) return true;
    return !paths.some((path) => concreteFileManagerPaths.has(path));
  });
}

function normalizeToolName(name: string | null | undefined): string {
  return String(name ?? "").trim().replace(/\./g, "_").toLowerCase();
}

function isConcreteFileManagerToolName(name: string): boolean {
  return name.startsWith("file_manager_") || name.startsWith("file_manager/") || name.startsWith("file_manager:");
}

function pathsFromToolCall(call: ToolCallChip): string[] {
  const paths = new Set<string>();
  const fromParams = pathFromToolParams(call.params);
  if (fromParams) paths.add(fromParams);
  for (const path of pathsFromToolResult(call.result)) {
    paths.add(path);
  }
  return Array.from(paths);
}

function pathFromToolParams(params: Record<string, unknown> | null | undefined): string | null {
  if (!params) return null;
  for (const key of ["path", "file", "file_path", "filename", "target", "target_path"]) {
    const value = params[key];
    if (typeof value === "string" && value.trim()) return normalizeFilePath(value);
  }
  return null;
}

function pathsFromToolResult(result: unknown): string[] {
  if (typeof result !== "string") return [];
  const paths = new Set<string>();
  const openedPathMatch = result.match(/\b(?:Opened|Closed|Read|Wrote|Edited|Updated)\s+([~\/][^\s`"'<>]+)/i);
  if (openedPathMatch?.[1]) paths.add(normalizeFilePath(openedPathMatch[1]));
  const pathAttrMatches = result.matchAll(/\bpath=["']([^"']+)["']/gi);
  for (const match of pathAttrMatches) {
    if (match[1]) paths.add(normalizeFilePath(match[1]));
  }
  return Array.from(paths);
}

function normalizeFilePath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
}

function toolParamsSignature(params: Record<string, unknown> | null | undefined): string | null {
  if (!params || Object.keys(params).length === 0) return null;
  return stableJson(params);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function enrichShellToolCallsFromSnapshot(
  calls: ToolCallChip[],
  snapshot: ContextSnapshot | null | undefined,
  options: { runningChips?: boolean } = {},
): ToolCallChip[] {
  const shell = snapshot?.scaffolds?.find((item) => item.type === "shell");
  const state = shell?.state;
  const history = Array.isArray(state?.command_history)
    ? (state.command_history as ShellCommandEntry[])
    : [];
  if (history.length === 0) return calls;

  let changed = false;
  const next = calls.map((call) => {
    if (!isShellLikeToolCall(call)) return call;
    // Two chip shapes need the scaffold state: running calls (live output —
    // hydration paths only: mid-turn a re-run of an earlier command would
    // match that command's stale history entry and settle the chip early),
    // and calls that ENDED with a null result — the bridge dereferences the
    // result by result_id at event time, and rapid consecutive commands can
    // lose that race, shipping tool_end reference-only. The scaffold's
    // command_history is the durable copy; back-fill from it.
    const endedWithoutResult = call.status !== "running" && call.result == null;
    if (call.status === "running" && options.runningChips === false) return call;
    if (call.status !== "running" && !endedWithoutResult) return call;
    const command = stringParam(call.params.command) || stringParam(call.params.cmd);
    if (!command) return call;
    const entry = latestShellEntryForCommand(history, command);
    if (!entry) return call;
    const hasKnownExit = typeof entry.exit_code === "number";
    const hasOutput = Boolean(entry.output || entry.error);
    if (!hasKnownExit && !hasOutput) return call;

    changed = true;
    if (endedWithoutResult) {
      // The event already settled the status; only the payload was lost.
      return {
        ...call,
        result: shellResultFromEntry(entry, call.toolCallId),
      };
    }
    const status: ToolCallChip["status"] =
      hasKnownExit && typeof entry.exit_code === "number" && entry.exit_code !== 0
        ? "error"
        : hasKnownExit
          ? "done"
          : "running";
    return {
      ...call,
      status,
      result: shellResultFromEntry(entry, call.toolCallId),
      error: status === "error" ? entry.error || `Shell exited ${entry.exit_code}` : call.error,
    };
  });
  return changed ? next.sort(compareToolCalls) : calls;
}

function isShellLikeToolCall(call: ToolCallChip): boolean {
  const name = call.name.toLowerCase();
  return (
    name.includes("shell") ||
    typeof call.params.command === "string" ||
    typeof call.params.cmd === "string"
  );
}

function latestShellEntryForCommand(
  history: ShellCommandEntry[],
  command: string,
): ShellCommandEntry | null {
  const target = normalizeShellCommand(command);
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (normalizeShellCommand(entry.input ?? "") === target) return entry;
  }
  return null;
}

function stringParam(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function normalizeShellCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function shellResultFromEntry(
  entry: ShellCommandEntry,
  toolCallId?: string | null,
): string {
  const success =
    typeof entry.exit_code === "number" ? String(entry.exit_code === 0) : "True";
  const cwd = escapeXml(entry.working_directory ?? "");
  const currentInput = escapeXml(entry.input ?? "");
  const output = escapeXml(entry.output ?? "");
  const error = escapeXml(entry.error ?? "");
  const currentOutput =
    output || error || (typeof entry.exit_code === "number" ? "" : "running...");
  const attrs = [
    `tool_name="shell_execute"`,
    toolCallId ? `tool_call_id="${escapeXml(toolCallId)}"` : "",
    `success="${success}"`,
    `scaffold_type="shell"`,
  ]
    .filter(Boolean)
    .join(" ");
  return `<scaffold_result ${attrs}>
<shell cwd="${cwd}">
<current_input>${currentInput}</current_input>
<current_output>${currentOutput}</current_output>
</shell>
</scaffold_result>`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function toolEventFromSessionEvent(event: SessionEvent): ToolEvent | null {
  if (
    event.kind !== "tool_start" &&
    event.kind !== "tool_end" &&
    event.kind !== "tool_error"
  ) {
    return null;
  }
  if (!isRecord(event.payload)) return null;
  const name = event.payload.name;
  if (typeof name !== "string" || !name) return null;
  const params = isRecord(event.payload.params) ? event.payload.params : {};
  const base = {
    session_id: event.session_id,
    task_id: event.turn_id ?? null,
    sequence:
      typeof event.payload.sequence === "number" ? event.payload.sequence : null,
    event_id: event.event_id,
    seq: event.seq ?? null,
    timestamp_ms: event.timestamp_ms,
    event: typeof event.payload.event === "string" ? event.payload.event : undefined,
    event_class:
      typeof event.payload.event_class === "string"
        ? event.payload.event_class
        : undefined,
    signature:
      typeof event.payload.signature === "string"
        ? event.payload.signature
        : undefined,
    tool_call_id:
      typeof event.payload.tool_call_id === "string"
        ? event.payload.tool_call_id
        : undefined,
  };

  if (event.kind === TOOL_START) {
    return {
      ...base,
      phase: "start",
      name,
      params,
    };
  }
  if (event.kind === TOOL_END) {
    return {
      ...base,
      phase: "end",
      name,
      params,
      result: event.payload.result,
      duration_ms:
        typeof event.payload.duration_ms === "number"
          ? event.payload.duration_ms
          : null,
      ok: event.payload.ok !== false,
    };
  }
  return {
    ...base,
    phase: "error",
    name,
    error:
      typeof event.payload.error === "string"
        ? event.payload.error
        : "Tool failed.",
  };
}

export async function hydrateToolCallsFromSessionEvents(
  sessionId: string,
  messages: ChatMessage[],
  runtime: LensRuntimeContract,
): Promise<ToolCallChip[]> {
  const events: SessionEvent[] = [];
  const pageSize = 500;
  let afterSeq = 0;
  for (let guard = 0; guard < 20; guard += 1) {
    const page = await runtime.sessions.listToolTimelineEvents(sessionId, {
      after_seq: afterSeq,
      limit: pageSize,
    });
    const pageEvents = page.events ?? [];
    if (pageEvents.length === 0) break;
    events.push(...pageEvents);
    const lastSeq = pageEvents[pageEvents.length - 1]?.seq;
    if (typeof lastSeq !== "number" || lastSeq <= afterSeq) break;
    afterSeq = lastSeq;
    if (pageEvents.length < pageSize) break;
  }

  if (!events.some((event) => toolEventFromSessionEvent(event))) return [];

  let messageCount = 0;
  let calls: ToolCallChip[] = [];
  const hiddenStarts = new Map<string, HiddenToolStart>();
  const ordered = events.slice().sort((a, b) => {
    const aTime = typeof a.timestamp_ms === "number" ? a.timestamp_ms : 0;
    const bTime = typeof b.timestamp_ms === "number" ? b.timestamp_ms : 0;
    if (aTime !== bTime) return aTime - bTime;
    const aSeq = typeof a.seq === "number" ? a.seq : 0;
    const bSeq = typeof b.seq === "number" ? b.seq : 0;
    return aSeq - bSeq;
  });
  for (const event of ordered) {
    if (event.kind === USER_MESSAGE || event.kind === ASSISTANT_MESSAGE) {
      messageCount += 1;
      continue;
    }
    const toolEvent = toolEventFromSessionEvent(event);
    if (!toolEvent) continue;
    calls = mergeToolEvent(
      calls,
      toolEvent,
      {
        messageId: messages[Math.max(0, messageCount - 1)]?.id ?? null,
        messageCount,
      },
      hiddenStarts,
    );
  }
  return calls.sort(compareToolCalls);
}

export function toolCallAnchorKey(sessionId: string, taskId: string | null | undefined) {
  return `${sessionId}\u0000${taskId ?? "pending"}`;
}

export function rememberToolCallAnchor(
  anchors: Map<string, ToolCallAnchor>,
  sessionId: string,
  taskId: string | null | undefined,
  anchor: ToolCallAnchor,
): void {
  anchors.set(toolCallAnchorKey(sessionId, taskId), anchor);
}

export function lookupToolCallAnchor(
  anchors: Map<string, ToolCallAnchor>,
  sessionId: string | null | undefined,
  taskId: string | null | undefined,
): ToolCallAnchor | null {
  if (!sessionId) return null;
  if (taskId) {
    const taskAnchor = anchors.get(toolCallAnchorKey(sessionId, taskId));
    if (taskAnchor) return taskAnchor;
  }
  return anchors.get(toolCallAnchorKey(sessionId, null)) ?? null;
}

export function forgetToolCallAnchor(
  anchors: Map<string, ToolCallAnchor>,
  sessionId: string,
  taskId: string | null | undefined,
): void {
  anchors.delete(toolCallAnchorKey(sessionId, taskId));
}

export function resolveToolEventAnchor(
  anchors: Map<string, ToolCallAnchor>,
  sessionId: string | null | undefined,
  taskId: string | null | undefined,
  phase: ToolEvent["phase"],
  activeSessionId: string | null,
  activeMessages: ChatMessage[],
  optimisticMessages: OptimisticUserMessage[],
): ToolCallAnchor | null {
  if (!sessionId) return null;

  const existing = lookupToolCallAnchor(anchors, sessionId, taskId);
  if (phase !== "start") return existing;

  const improved = improveToolCallAnchor(
    sessionId,
    activeSessionId,
    activeMessages,
    optimisticMessages,
    existing,
  );
  if (taskId) rememberToolCallAnchor(anchors, sessionId, taskId, improved);
  return improved;
}

export function improveToolCallAnchor(
  sessionId: string,
  activeSessionId: string | null,
  activeMessages: ChatMessage[],
  optimisticMessages: OptimisticUserMessage[],
  fallback: ToolCallAnchor | null,
): ToolCallAnchor {
  const visualMessages =
    sessionId === activeSessionId
      ? [
          ...activeMessages,
          ...pruneResolvedOptimisticMessages(activeMessages, optimisticMessages),
        ]
      : [];

  const visualCount = visualMessages.length;
  const fallbackCount = fallback?.messageCount ?? 0;
  const messageCount = Math.max(visualCount, fallbackCount);
  const visualTail = visualMessages[visualCount - 1];
  return {
    messageId:
      visualTail && visualCount >= fallbackCount
        ? visualTail.id
        : fallback?.messageId ?? null,
    messageCount,
  };
}

export function rememberHiddenToolStart(
  hiddenStarts: Map<string, HiddenToolStart> | undefined,
  ev: ToolEvent,
  anchor: ToolCallAnchor | null,
) {
  if (!hiddenStarts) return;
  hiddenStarts.set(toolEventHiddenStartKey(ev), {
    params: ev.phase === "start" ? ev.params : {},
    anchor,
    timestamp: Date.now(),
  });
  if (hiddenStarts.size > 200) {
    const staleBefore = Date.now() - 10 * 60 * 1000;
    for (const [key, value] of hiddenStarts) {
      if (value.timestamp < staleBefore) hiddenStarts.delete(key);
    }
  }
}

export function takeHiddenToolStart(
  hiddenStarts: Map<string, HiddenToolStart> | undefined,
  ev: ToolEvent,
): HiddenToolStart | null {
  if (!hiddenStarts) return null;
  const key = toolEventHiddenStartKey(ev);
  const direct = hiddenStarts.get(key);
  if (direct) {
    hiddenStarts.delete(key);
    return direct;
  }

  const fallbackPrefix = `${ev.session_id ?? ""}\u0000${ev.task_id ?? ""}\u0000${ev.name}\u0000`;
  let fallbackKey: string | null = null;
  let fallback: HiddenToolStart | null = null;
  for (const [candidateKey, candidate] of hiddenStarts) {
    if (!candidateKey.startsWith(fallbackPrefix)) continue;
    if (!fallback || candidate.timestamp > fallback.timestamp) {
      fallbackKey = candidateKey;
      fallback = candidate;
    }
  }
  if (fallbackKey) hiddenStarts.delete(fallbackKey);
  return fallback;
}

export function toolEventHiddenStartKey(ev: ToolEvent): string {
  return [
    ev.session_id ?? "",
    ev.task_id ?? "",
    ev.name,
    ev.tool_call_id ?? ev.signature ?? String(ev.sequence ?? ev.seq ?? ""),
  ].join("\u0000");
}

export function hasRecordEntries(value: Record<string, unknown> | undefined): boolean {
  return value != null && Object.keys(value).length > 0;
}

export function toolEventParams(ev: ToolEvent): Record<string, unknown> {
  return "params" in ev ? ev.params : {};
}

// Fold a tool_event into the existing chip list. Starts are visible
// immediately as running rows, then terminal events update the same chip.
export function mergeToolEvent(
  prev: ToolCallChip[],
  ev: ToolEvent,
  anchor?: ToolCallAnchor | null,
  hiddenStarts?: Map<string, HiddenToolStart>,
): ToolCallChip[] {
  if (ev.phase === "start") {
    rememberHiddenToolStart(hiddenStarts, ev, anchor ?? null);
    const eventTimestamp =
      typeof ev.timestamp_ms === "number" && Number.isFinite(ev.timestamp_ms)
        ? ev.timestamp_ms
        : Date.now();
    const sequence =
      typeof ev.sequence === "number"
        ? ev.sequence
        : typeof ev.seq === "number"
          ? ev.seq
          : null;
    const runningCall: ToolCallChip = {
      kind: "tool_call",
      id: stableToolEventId(ev),
      name: recoverToolName(ev.name, ev.params, null),
      params: ev.params,
      status: "running",
      timestamp: eventTimestamp,
      anchorMessageId: anchor?.messageId ?? null,
      anchorMessageCount: anchor?.messageCount ?? null,
      sequence,
      eventClass: ev.event ?? ev.event_class ?? null,
      signature: ev.signature ?? null,
      toolCallId: ev.tool_call_id ?? null,
      sessionId: ev.session_id ?? null,
      taskId: ev.task_id ?? null,
      startedAtMs: eventTimestamp,
      startEventId: ev.event_id ?? null,
    };
    traceToolEvent("start-visible", {
      name: ev.name,
      event: ev.event ?? ev.event_class ?? null,
      signature: ev.signature ?? null,
      toolCallId: ev.tool_call_id ?? null,
      id: runningCall.id,
      anchorMessageId: anchor?.messageId ?? null,
      anchorMessageCount: anchor?.messageCount ?? null,
      taskId: ev.task_id ?? null,
      sequence: ev.sequence ?? null,
    });
    const next = [...prev];
    const existingIndex = findToolCallIndex(next, ev);
    if (existingIndex >= 0) {
      next[existingIndex] = {
        ...runningCall,
        ...next[existingIndex],
        id: next[existingIndex]!.id,
        status:
          next[existingIndex]!.status === "running"
            ? "running"
            : next[existingIndex]!.status,
        params: hasRecordEntries(next[existingIndex]!.params)
          ? next[existingIndex]!.params
          : runningCall.params,
      };
      return pruneShadowToolCalls(next).sort(compareToolCalls);
    }
    return pruneShadowToolCalls([...next, runningCall]).sort(compareToolCalls);
  }

  const hiddenStart = takeHiddenToolStart(hiddenStarts, ev);
  const eventParams = toolEventParams(ev);
  const terminalParams =
    hasRecordEntries(eventParams) ? eventParams : hiddenStart?.params ?? {};
  const eventName = recoverToolName(ev.name, terminalParams, "result" in ev ? ev.result : null);
  const terminalAnchor = anchor ?? hiddenStart?.anchor ?? null;
  const eventTimestamp =
    typeof ev.timestamp_ms === "number" && Number.isFinite(ev.timestamp_ms)
      ? ev.timestamp_ms
      : Date.now();
  const next = [...prev];
  for (let i = next.length - 1; i >= 0; i--) {
    const it = next[i];
    if (toolCallMatchesEvent(it, ev, { requireRunning: true })) {
      traceToolEvent("match-running", {
        phase: ev.phase,
        name: ev.name,
        event: ev.event ?? ev.event_class ?? null,
        signature: ev.signature ?? null,
        toolCallId: ev.tool_call_id ?? null,
        matchedId: it.id,
        matchedSignature: it.signature ?? null,
        matchedToolCallId: it.toolCallId ?? null,
        matchedSequence: it.sequence ?? null,
        index: i,
      });
      if (ev.phase === "end") {
        next[i] = {
          ...it,
          status: ev.ok ? "done" : "error",
          name: recoverToolName(it.name, it.params, ev.result),
          params: hasRecordEntries(it.params) ? it.params : terminalParams,
          result: ev.result,
          durationMs: ev.duration_ms,
        };
      } else {
        next[i] = {
          ...it,
          status: "error",
          name: recoverToolName(it.name, it.params, ev.error),
          params: hasRecordEntries(it.params) ? it.params : terminalParams,
          error: ev.error,
        };
      }
      return pruneShadowToolCalls(next).sort(compareToolCalls);
    }
  }

  const existingIndex = findToolCallIndex(next, ev);
  if (existingIndex >= 0) {
    const it = next[existingIndex];
    traceToolEvent("match-existing", {
      phase: ev.phase,
      name: ev.name,
      event: ev.event ?? ev.event_class ?? null,
      signature: ev.signature ?? null,
      toolCallId: ev.tool_call_id ?? null,
      matchedId: it?.id,
      matchedStatus: it?.status,
      matchedSignature: it?.signature ?? null,
      matchedToolCallId: it?.toolCallId ?? null,
      index: existingIndex,
    });
    if (ev.phase === "end") {
      next[existingIndex] = {
        ...it,
        status: ev.ok ? "done" : "error",
        name: recoverToolName(it.name, it.params, ev.result),
        params: hasRecordEntries(it.params) ? it.params : terminalParams,
        result: ev.result,
        durationMs: ev.duration_ms,
      };
    } else {
      next[existingIndex] = {
        ...it,
        status: "error",
        name: recoverToolName(it.name, it.params, ev.error),
        params: hasRecordEntries(it.params) ? it.params : terminalParams,
        error: ev.error,
      };
    }
    return pruneShadowToolCalls(next).sort(compareToolCalls);
  }

  // No matching running chip — append a terminal chip so we don't drop
  // the event entirely.
  if (ev.phase === "end") {
    traceToolEvent("append-terminal", {
      phase: ev.phase,
      name: ev.name,
      event: ev.event ?? ev.event_class ?? null,
      signature: ev.signature ?? null,
      toolCallId: ev.tool_call_id ?? null,
      previousCount: prev.length,
      taskId: ev.task_id ?? null,
      sequence: ev.sequence ?? null,
    });
    return pruneShadowToolCalls([
      ...prev,
      {
        kind: "tool_call",
        id: crypto.randomUUID(),
        name: eventName,
        params: terminalParams,
        status: ev.ok ? "done" : "error",
        result: ev.result,
        durationMs: ev.duration_ms,
        timestamp: eventTimestamp,
        anchorMessageId: terminalAnchor?.messageId ?? null,
        anchorMessageCount: terminalAnchor?.messageCount ?? null,
        sequence: ev.sequence ?? null,
        eventClass: ev.event ?? ev.event_class ?? null,
        signature: ev.signature ?? null,
        toolCallId: ev.tool_call_id ?? null,
        sessionId: ev.session_id ?? null,
        taskId: ev.task_id ?? null,
      },
    ]).sort(compareToolCalls);
  }
  traceToolEvent("append-error-terminal", {
    phase: ev.phase,
    name: ev.name,
    event: ev.event ?? ev.event_class ?? null,
    signature: ev.signature ?? null,
    toolCallId: ev.tool_call_id ?? null,
    previousCount: prev.length,
    taskId: ev.task_id ?? null,
    sequence: ev.sequence ?? null,
  });
  return pruneShadowToolCalls([
    ...prev,
    {
      kind: "tool_call",
      id: crypto.randomUUID(),
      name: eventName,
      params: terminalParams,
      status: "error",
      error: ev.error,
      timestamp: eventTimestamp,
      anchorMessageId: terminalAnchor?.messageId ?? null,
      anchorMessageCount: terminalAnchor?.messageCount ?? null,
      sequence: ev.sequence ?? null,
      eventClass: ev.event ?? ev.event_class ?? null,
      signature: ev.signature ?? null,
      toolCallId: ev.tool_call_id ?? null,
      sessionId: ev.session_id ?? null,
      taskId: ev.task_id ?? null,
    },
  ]).sort(compareToolCalls);
}

function stableToolEventId(ev: ToolEvent): string {
  if (ev.tool_call_id) return ev.tool_call_id;
  if (ev.signature) return `signature:${ev.signature}`;
  const sequence =
    typeof ev.sequence === "number"
      ? ev.sequence
      : typeof ev.seq === "number"
        ? ev.seq
        : null;
  return [
    "tool",
    ev.session_id ?? "session",
    ev.task_id ?? "task",
    ev.name,
    sequence ?? ev.event_id ?? "event",
  ].join(":");
}

function recoverToolName(
  name: string | null | undefined,
  params: Record<string, unknown> | null | undefined,
  result: unknown,
): string {
  const current = String(name ?? "").trim();
  const normalized = normalizeToolName(current);
  if (normalized && normalized !== "tool" && normalized !== "?") {
    return current || normalized;
  }

  const resultText = typeof result === "string" ? result : "";
  const xmlToolName = resultText.match(/\btool_name=["']([^"']+)["']/i)?.[1];
  if (xmlToolName) return xmlToolName;

  const scaffoldType = resultText.match(/\bscaffold_type=["']([^"']+)["']/i)?.[1];
  if (scaffoldType === "internal_notes") return "internal_notes_append";

  const hasContent = typeof params?.content === "string" && params.content.trim().length > 0;
  if (hasContent && /\bAdded to notes\b/i.test(resultText)) {
    return "internal_notes_append";
  }

  if (typeof params?.command === "string" || typeof params?.cmd === "string") {
    return "shell_execute";
  }
  if (typeof params?.path === "string" || typeof params?.file_path === "string") {
    return "file_manager";
  }
  return current || "tool";
}

export function finalizeRunningToolCalls(
  prev: ToolCallChip[],
  taskId: string | null | undefined,
  status: "ok" | "stopped" | "error",
  error?: string,
): ToolCallChip[] {
  let changed = false;
  const next = prev.map((call) => {
    if (call.status !== "running") return call;
    if (taskId && call.taskId && call.taskId !== taskId) return call;
    changed = true;
    if (status === "error") {
      return {
        ...call,
        status: "error" as const,
        error: error ?? "Turn failed before the tool reported completion.",
      };
    }
    return {
      ...call,
      status: status === "stopped" ? ("error" as const) : ("done" as const),
      error: status === "stopped" ? "Turn stopped before the tool reported completion." : call.error,
    };
  });
  return changed ? next : prev;
}

export function findToolCallIndex(calls: ToolCallChip[], ev: ToolEvent): number {
  for (let i = calls.length - 1; i >= 0; i--) {
    if (toolCallMatchesEvent(calls[i], ev)) return i;
  }
  return -1;
}

export function toolCallMatchesEvent(
  call: ToolCallChip,
  ev: ToolEvent,
  options?: { requireRunning?: boolean },
) {
  if (options?.requireRunning && call.status !== "running") return false;
  if (ev.tool_call_id && call.toolCallId) {
    return call.toolCallId === ev.tool_call_id;
  }
  if (ev.signature && call.signature) {
    return call.signature === ev.signature;
  }
  const eventName = recoverToolName(
    ev.name,
    toolEventParams(ev),
    "result" in ev ? ev.result : "error" in ev ? ev.error : null,
  );
  if (
    normalizeToolName(call.name) !== normalizeToolName(ev.name) &&
    normalizeToolName(call.name) !== normalizeToolName(eventName)
  ) {
    return false;
  }
  if (ev.session_id && call.sessionId && call.sessionId !== ev.session_id) {
    return false;
  }
  if (ev.task_id && call.taskId && call.taskId !== ev.task_id) {
    return false;
  }
  return true;
}
