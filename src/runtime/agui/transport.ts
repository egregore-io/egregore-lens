import {
  AbstractAgent,
  type BaseEvent,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { nativeListen } from "@/runtime/transports/nativeEvents";
import { invokeBackend } from "@/runtime/transports/nativeBackend";
import {
  GLOBAL_AGUI_CHANNEL,
  aguiChannel,
  aguiError,
  aguiLog,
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

  constructor(sessionId: string, initialMessages: Message[] = []) {
    // Bake the pact history in at construction (initialMessages) so it's present
    // before CopilotChat mounts and survives reconnects — setMessages-after-mount
    // raced the connect snapshot and dropped on re-render ("can't do historical chat").
    super({ agentId: sessionId, threadId: sessionId, initialMessages });
    this.sessionId = sessionId;
    // Override CopilotKit/AbstractAgent: it does `agentId ?? randomUUID()`, so it
    // regenerates an id and the registry keys the agent under THAT, not our session.
    // Pin it so `agentId === sessionId` everywhere (CopilotChat binding + useAgent).
    this.agentId = sessionId;
    aguiLog("LensInProcessAgent constructed", {
      sessionId,
      agentId: this.agentId,
      history: initialMessages.length,
    });
  }

  // Resume. CopilotChat calls connectAgent() for an explicit thread, which invokes
  // this (the default throws AGUIConnectNotImplementedError). We must complete
  // IMMEDIATELY: the agent is isRunning until connect resolves, and any async work
  // here locks the composer for the whole load. History is loaded via setMessages on
  // mount (preserved across connect, since connectAgent never clears messages).
  protected connect(_input: RunAgentInput): Observable<BaseEvent> {
    aguiLog("agent.connect() — no-op (history via setMessages)", { session: this.sessionId });
    return new Observable<BaseEvent>((subscriber) => {
      subscriber.complete();
    });
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    const channel = aguiChannel(this.sessionId);
    const content = lastUserText(input);
    aguiLog("agent.run() called", {
      session: this.sessionId,
      channel,
      runId: input.runId,
      threadId: input.threadId,
      messages: input.messages.length,
      contentLen: content.length,
    });
    return new Observable<BaseEvent>((subscriber) => {
      let unlisten: UnlistenFn | undefined;
      let unlistenState: UnlistenFn | undefined;
      let cancelled = false;
      let received = 0;

      // Per-session turn channel: text/tool/RUN_* + lens.component DTOs. Attach
      // the listener FIRST, then kick the turn, so no early events are lost.
      void nativeListen<string>(channel, ({ payload }) => {
        for (const event of decodeAguiFrame(payload)) {
          received += 1;
          const type = (event as { type?: string }).type;
          if (received <= 3 || isRunTerminal(event)) {
            aguiLog(`turn event #${received}`, type);
          }
          subscriber.next(event);
          if (isRunTerminal(event)) {
            aguiLog("run terminal — completing", { type, received });
            subscriber.complete();
          }
        }
      })
        .then((u) => {
          unlisten = u;
          if (cancelled) {
            unlisten();
            return;
          }
          aguiLog("turn listener attached → kicking send_message", { channel });
          void invokeBackend("send_message", {
            // this.sessionId is the lens session (== the channel we listen on);
            // input.threadId is CopilotKit's and may differ.
            session_id: this.sessionId,
            content,
            run_id: input.runId,
          })
            .then((r) => aguiLog("send_message accepted", r))
            .catch((e) => {
              aguiError("send_message FAILED", e);
              subscriber.error(e instanceof Error ? e : new Error(String(e)));
            });
        })
        .catch((e) => aguiError("turn listen() failed", e));

      // Global bus lane: forward scaffold STATE so useAgent panels stay live during
      // the run (bus_relay emits STATE there; lifecycle CUSTOM facts are skipped).
      void nativeListen<string>(GLOBAL_AGUI_CHANNEL, ({ payload }) => {
        for (const event of decodeAguiFrame(payload)) {
          if (isStateEvent(event)) subscriber.next(event);
        }
      })
        .then((u) => {
          unlistenState = u;
          if (cancelled) unlistenState();
        })
        .catch((e) => aguiError("state listen() failed", e));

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
    if (message.role === "user") return contentToText(message.content);
  }
  return "";
}

// CopilotChat may carry content as a string OR an array of parts — flatten either
// to the prompt text (string-only previously sent "" → empty turns → no reply).
function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        if (block && typeof block === "object" && "text" in block) {
          return String((block as { text?: unknown }).text ?? "");
        }
        return "";
      })
      .join("");
  }
  return content == null ? "" : String(content);
}
