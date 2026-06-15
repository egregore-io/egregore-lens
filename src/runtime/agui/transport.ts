import { AbstractAgent, type BaseEvent, type RunAgentInput } from "@ag-ui/client";
import { Observable } from "rxjs";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { nativeListen } from "@/runtime/transports/nativeEvents";
import { invokeBackend } from "@/runtime/transports/nativeBackend";
import {
  GLOBAL_AGUI_CHANNEL,
  aguiChannel,
  decodeAguiFrame,
  isRunTerminal,
  isStateEvent,
} from "./types";

// In-process AG-UI agent. CopilotKit v2 (`@copilotkit/core`) consumes an
// `@ag-ui/client` AbstractAgent registered in its AgentRegistry (no `runtimeUrl`,
// no hosted runtime). We override `run` to (a) kick the backend turn and
// (b) stream the decoded AG-UI events off this session's pytauri/electron
// channel. Lens drives the send (decision #8); CopilotKit only renders.
export class LensInProcessAgent extends AbstractAgent {
  private readonly sessionId: string;

  constructor(sessionId: string) {
    super({ agentId: sessionId, threadId: sessionId });
    this.sessionId = sessionId;
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      let unlisten: UnlistenFn | undefined;
      let unlistenState: UnlistenFn | undefined;
      let cancelled = false;

      // Per-session turn channel: text/tool/RUN_* + lens.component DTOs. Attach
      // the listener FIRST, then kick the turn, so no early events are lost.
      void nativeListen<string>(aguiChannel(this.sessionId), ({ payload }) => {
        for (const event of decodeAguiFrame(payload)) {
          subscriber.next(event);
          if (isRunTerminal(event)) subscriber.complete();
        }
      }).then((u) => {
        unlisten = u;
        if (cancelled) {
          unlisten();
          return;
        }
        void invokeBackend("send_message", {
          // this.sessionId is the lens session (== the channel we listen on);
          // input.threadId is CopilotKit's and may differ.
          session_id: this.sessionId,
          content: lastUserText(input),
          run_id: input.runId,
        });
      });

      // Global bus lane: forward scaffold STATE so useAgent panels stay live during
      // the run (bus_relay emits STATE there; lifecycle CUSTOM facts are skipped).
      void nativeListen<string>(GLOBAL_AGUI_CHANNEL, ({ payload }) => {
        for (const event of decodeAguiFrame(payload)) {
          if (isStateEvent(event)) subscriber.next(event);
        }
      }).then((u) => {
        unlistenState = u;
        if (cancelled) unlistenState();
      });

      return () => {
        cancelled = true;
        unlisten?.();
        unlistenState?.();
      };
    });
  }
}

function lastUserText(input: RunAgentInput): string {
  for (let i = input.messages.length - 1; i >= 0; i -= 1) {
    const message = input.messages[i];
    if (message.role === "user") {
      return typeof message.content === "string" ? message.content : "";
    }
  }
  return "";
}
