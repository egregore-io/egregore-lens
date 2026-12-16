import type { RowSink } from "@/runtime/agui/aguiReader";
import {
  normalizeLiveChannel,
  type LiveResponseSegmentInput,
} from "./stream/liveResponseSegments";
import { mergeToolEvent } from "./tools";
import type { ToolEvent } from "@/runtime/implementations/tauriCommands";
import type { ToolCallChip } from "@/lib/types";
import type { ComponentDTO } from "@/runtime/agui/types";
import { reportRendererFailure } from "@/lib/rendererLog";

export interface AguiRowSinkDeps {
  sessionId: string;
  upsertLiveResponseSegment: (input: LiveResponseSegmentInput) => void;
  liveResponseSegmentRef: (baseDisplayRef: string) => string;
  updateToolCalls: (updater: (prev: ToolCallChip[]) => ToolCallChip[]) => void;
  addComponent: (dto: ComponentDTO, sessionId?: string) => void;
  // Commit the real turn from PACT. Resolves false when the read was raced/abandoned.
  refreshFromPact: (source: string) => Promise<boolean> | boolean;
  // Refresh mutable session metadata (usage counters, running state) after PACT commit lands.
  refreshSessionMeta?: (source: string) => Promise<void> | void;
  clearStreaming: () => void;
  // Retire the flushed live-segment rows from the transcript (committed rows replace them).
  stripLiveRows: () => void;
  // Keep uncommitted live rows visible after an error, but mark them as incomplete.
  markLiveRowsErrored?: (message?: string | null) => boolean;
  appendRunErrorMessage?: (message?: string | null, runId?: string | null) => void;
  // Unstick the chat port (inFlight false, taskId cleared) WITHOUT clearing the live rows yet.
  finalizeTurn: (terminal: "finished" | "error") => void;
  now?: () => number;
}

function parseToolArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

// Build the RowSink that drives the NATIVE chat transcript from AG-UI events.
//
// During a turn: text + reasoning deltas stream in as live-response segments and tool calls
// stream in as tool chips (the same row models the dead StreamChunk wire used, so they render
// identically). On a terminal run we (1) unstick the composer immediately, then (2) commit the
// real turn by re-reading PACT — the source of truth, the same read that makes a restart show
// the turn — and only after that load lands do we clear the live rows, so the transcript never
// flashes empty.
//
// Pure factory (no React) so it is unit-testable by feeding recorded frames through
// `applyAguiEvent` with spy setters.
const MAX_PENDING_TOOL_CALLS = 256;

export function buildAguiRowSink(deps: AguiRowSinkDeps): RowSink {
  const now = deps.now ?? (() => Date.now());
  const noop = () => {};
  const toolNames = new Map<string, string>();
  const toolArgs = new Map<string, string>();
  let runId = "";

  const evictOldestTool = () => {
    while (toolNames.size > MAX_PENDING_TOOL_CALLS) {
      const oldest = toolNames.keys().next().value;
      if (oldest === undefined) break;
      toolNames.delete(oldest);
      toolArgs.delete(oldest);
    }
    while (toolArgs.size > MAX_PENDING_TOOL_CALLS) {
      const oldest = toolArgs.keys().next().value;
      if (oldest === undefined) break;
      toolArgs.delete(oldest);
      toolNames.delete(oldest);
    }
  };

  const emitToolEvent = (event: ToolEvent) => {
    deps.updateToolCalls((prev) => mergeToolEvent(prev, event));
  };
  const toolBase = (toolCallId: string) => ({
    session_id: deps.sessionId,
    task_id: runId || null,
    tool_call_id: toolCallId,
    timestamp_ms: now(),
  });

  return {
    onRunStart: (r) => {
      runId = r;
    },
    onRunFinish: (terminal, errorMessage) => {
      toolNames.clear();
      toolArgs.clear();
      deps.finalizeTurn(terminal);
      if (terminal === "error") {
        const marked = deps.markLiveRowsErrored?.(errorMessage) ?? false;
        if (!marked) deps.appendRunErrorMessage?.(errorMessage, runId || null);
      }
      void Promise.resolve(deps.refreshFromPact(`agui-run-${terminal}`)).then(
        async (committed) => {
          if (terminal === "error") return;
          // Retire the live rows ONLY once the committed turn has actually landed from PACT.
          // A raced/abandoned refresh resolves false (a thrown one hits the reject arm) — keep
          // the live rows so the reply is never lost or briefly blanked.
          if (committed === false) return;
          if (deps.refreshSessionMeta) {
            await Promise.resolve(
              deps.refreshSessionMeta(`agui-run-${terminal}`),
            ).catch((error: unknown) => {
              reportRendererFailure(
                "chat.turn.meta_refresh_failed",
                "lens.session.agui",
                `post-turn session metadata refresh failed (${terminal})`,
                { error, session_id: deps.sessionId, details: { terminal } },
              );
            });
          }
          deps.clearStreaming();
          deps.stripLiveRows();
        },
        (error: unknown) => {
          reportRendererFailure(
            "chat.turn.pact_commit_failed",
            "lens.session.agui",
            `post-turn PACT refresh failed (${terminal})`,
            { level: "error", error, session_id: deps.sessionId, details: { terminal } },
          );
        },
      );
    },
    onTextStart: noop,
    onTextDelta: (messageId, channel, delta) => {
      if (!delta) return;
      const ref = deps.liveResponseSegmentRef(messageId);
      deps.upsertLiveResponseSegment({
        sessionId: deps.sessionId,
        text: delta,
        channel: normalizeLiveChannel(channel),
        visibility: undefined,
        timestamp: now(),
        responseId: runId || messageId || "response",
        segmentId: ref,
        displayRef: ref,
        pendingRef: ref,
        source: "assistant_delta",
      });
    },
    onTextEnd: noop,
    onToolStart: (toolCallId, name) => {
      toolNames.delete(toolCallId);
      toolArgs.delete(toolCallId);
      toolNames.set(toolCallId, name);
      toolArgs.set(toolCallId, "");
      evictOldestTool();
      emitToolEvent({ ...toolBase(toolCallId), phase: "start", name, params: {} });
    },
    onToolArgs: (toolCallId, delta) => {
      // Accumulate the streamed JSON; there is no partial-args ToolEvent phase, so the chip's
      // params commit on END (mirrors how the StreamChunk path coalesced tool args).
      toolArgs.set(toolCallId, (toolArgs.get(toolCallId) ?? "") + delta);
      evictOldestTool();
    },
    onToolEnd: (toolCallId) => {
      emitToolEvent({
        ...toolBase(toolCallId),
        phase: "end",
        name: toolNames.get(toolCallId) ?? "tool",
        params: parseToolArgs(toolArgs.get(toolCallId)),
        result: null,
        duration_ms: null,
        ok: true,
      });
    },
    onToolResult: (toolCallId, content) => {
      // A separate end carrying the result; mergeToolEvent matches the existing chip by
      // tool_call_id and back-fills `result` (the running-status fallback handles double-end).
      const name = toolNames.get(toolCallId) ?? "tool";
      const params = parseToolArgs(toolArgs.get(toolCallId));
      toolNames.delete(toolCallId);
      toolArgs.delete(toolCallId);
      emitToolEvent({
        ...toolBase(toolCallId),
        phase: "end",
        name,
        params,
        result: content,
        duration_ms: null,
        ok: true,
      });
    },
    // Typed ComponentDTOs (the `lens.component` CUSTOM) — stash by pact_id so the turn renderer
    // can render them under the message of the same id (PACT commits don't carry them).
    onComponent: (dto) => deps.addComponent(dto, deps.sessionId),
  };
}
