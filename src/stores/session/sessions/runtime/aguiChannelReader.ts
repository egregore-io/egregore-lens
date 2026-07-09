import type { BaseEvent } from "@ag-ui/client";
import type { RowSink } from "@/runtime/agui/aguiReader";
import { applyAguiEvent } from "@/runtime/agui/aguiReader";
import { listenSessionAguiChannel } from "@/runtime/agui/channels";
import { decodeAguiFrame } from "@/runtime/agui/types";

export interface AguiChannelReaderOptions {
  sessionId: string;
  agentId?: string | null;
  sink: RowSink;
  onPayload?: (payload: string) => boolean | void;
  onEvent?: (event: BaseEvent) => boolean | void;
}

export function subscribeAguiChannelReader({
  sessionId,
  agentId = null,
  sink,
  onPayload,
  onEvent,
}: AguiChannelReaderOptions): Promise<() => void> {
  return listenSessionAguiChannel(sessionId, agentId, (payload) => {
    if (onPayload?.(payload) === false) return;
    for (const event of decodeAguiFrame(payload)) {
      if (onEvent?.(event) === false) continue;
      applyAguiEvent(event, sink);
    }
  });
}
