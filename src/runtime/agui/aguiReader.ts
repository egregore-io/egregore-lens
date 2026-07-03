import type { BaseEvent } from "@ag-ui/client";
import { LENS_COMPONENT_EVENT, type ComponentDTO } from "./types";

export type LiveChannel = "content" | "reasoning";

// The runtime implements this; the mapper only CALLS it. Keeping the mapper pure (no React,
// no I/O) makes the AG-UI → row-model translation unit-testable by feeding recorded frames.
// One method per AG-UI event-kind so the sink shape never has to change when the reader's
// implementation does.
export interface RowSink {
  onRunStart(runId: string): void;
  onRunFinish(terminal: "finished" | "error", errorMessage?: string | null): void;
  onTextStart(messageId: string, channel: LiveChannel): void;
  onTextDelta(messageId: string, channel: LiveChannel, delta: string): void;
  onTextEnd(messageId: string, channel: LiveChannel): void;
  onToolStart(toolCallId: string, name: string, parentMessageId: string | null): void;
  onToolArgs(toolCallId: string, delta: string): void;
  onToolEnd(toolCallId: string): void;
  onToolResult(toolCallId: string, content: string): void;
  onComponent(dto: ComponentDTO): void;
}

type AnyEvent = BaseEvent & Record<string, unknown>;

const str = (v: unknown): string => (typeof v === "string" ? v : "");

// Translate one decoded AG-UI event into RowSink calls. The egregore vocabulary is pinned in
// `internal/plans/agui-native-chat/design.md` → "AG-UI contract — confirmed" (Task 0). Wire
// JSON is camelCase (the AG-UI EventEncoder aliases the Python snake_case attrs); reasoning is
// its OWN REASONING_MESSAGE_* bracket; ComponentDTOs ride a CUSTOM `lens.component` event whose
// `pact_id` equals the preceding message id.
export function applyAguiEvent(event: BaseEvent, sink: RowSink): void {
  const e = event as AnyEvent;
  switch (e.type) {
    case "RUN_STARTED":
      sink.onRunStart(str(e.runId));
      return;
    case "RUN_FINISHED":
      sink.onRunFinish("finished");
      return;
    case "RUN_ERROR":
      sink.onRunFinish("error", str(e.message) || null);
      return;

    case "TEXT_MESSAGE_START":
      sink.onTextStart(str(e.messageId), "content");
      return;
    case "TEXT_MESSAGE_CONTENT":
      sink.onTextDelta(str(e.messageId), "content", str(e.delta));
      return;
    case "TEXT_MESSAGE_END":
      sink.onTextEnd(str(e.messageId), "content");
      return;

    case "REASONING_MESSAGE_START":
      sink.onTextStart(str(e.messageId), "reasoning");
      return;
    case "REASONING_MESSAGE_CONTENT":
      sink.onTextDelta(str(e.messageId), "reasoning", str(e.delta));
      return;
    case "REASONING_MESSAGE_END":
      sink.onTextEnd(str(e.messageId), "reasoning");
      return;

    case "TOOL_CALL_START":
      sink.onToolStart(
        str(e.toolCallId),
        str(e.toolCallName) || "tool",
        typeof e.parentMessageId === "string" ? e.parentMessageId : null,
      );
      return;
    case "TOOL_CALL_ARGS":
      sink.onToolArgs(str(e.toolCallId), str(e.delta));
      return;
    case "TOOL_CALL_END":
      sink.onToolEnd(str(e.toolCallId));
      return;
    case "TOOL_CALL_RESULT":
      sink.onToolResult(str(e.toolCallId), str(e.content));
      return;

    case "CUSTOM":
      if (e.name === LENS_COMPONENT_EVENT && e.value && typeof e.value === "object") {
        sink.onComponent(e.value as ComponentDTO);
      }
      return;

    default:
      // STATE_SNAPSHOT/STATE_DELTA, MESSAGES_SNAPSHOT, and other CUSTOM facts
      // (session.turn.*, tool.task.*, control.*) are handled by the reader/lifecycle, not here.
      return;
  }
}
