import { useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  CopilotKitProvider,
  CopilotChatConfigurationProvider,
  CopilotChat,
  CopilotChatInput,
  CopilotChatUserMessage,
} from "@copilotkit/react-core/v2";
import "@copilotkit/react-core/v2/styles.css";
import type { Message } from "@ag-ui/client";
import { invokeBackend } from "@/runtime/transports/nativeBackend";
import { LensInProcessAgent } from "@/runtime/agui/transport";
import { aguiError, aguiLog } from "@/runtime/agui/types";
import { RegistryComponent } from "../rendering/componentRegistry";
import { useLensComponents } from "./useLensComponents";
import { ScaffoldPanels } from "./ScaffoldPanels";
import { ChatErrorBoundary } from "./ChatErrorBoundary";
import { LensInput, LensMarkdownRenderer, LensUserMessage } from "./lensSlots";
import "./lens-agui.css";

interface AguiHistoryResult {
  messages: Message[];
}

const FILL: CSSProperties = {
  position: "absolute",
  inset: 0,
  display: "flex",
  flexDirection: "column",
  overflow: "hidden",
};

// Load the session's pact history FIRST, then build the agent with it baked in
// (initialMessages). Loading history after mount raced CopilotChat's connect snapshot
// and dropped on reconnect/re-render — that's why historical chats died. A new
// sessionId re-fetches and remounts cleanly.
export function LensCopilotChat({ sessionId }: { sessionId: string }) {
  const [history, setHistory] = useState<Message[] | null>(null);

  useEffect(() => {
    aguiLog("LensCopilotChat: loading history", { sessionId });
    setHistory(null);
    let cancelled = false;
    void invokeBackend<AguiHistoryResult>("get_agui_history", { session_id: sessionId })
      .then((result) => {
        if (cancelled) return;
        aguiLog("history loaded", { count: result?.messages?.length ?? 0 });
        setHistory(result?.messages ?? []);
      })
      .catch((error) => {
        aguiError("get_agui_history failed", error);
        if (!cancelled) setHistory([]);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  if (history === null) {
    return <div className="lens-agui-chat" style={FILL} />;
  }
  // key: a fresh subtree per session; history is captured once at this mount.
  return <LensChatSession key={sessionId} sessionId={sessionId} history={history} />;
}

function LensChatSession({
  sessionId,
  history,
}: {
  sessionId: string;
  history: Message[];
}) {
  const agent = useMemo(
    // history is stable for this mount (parent keys by sessionId).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    () => new LensInProcessAgent(sessionId, history),
    [sessionId],
  );
  const agents = useMemo(() => ({ [sessionId]: agent }), [sessionId, agent]);

  return (
    <ChatErrorBoundary>
      <CopilotKitProvider selfManagedAgents={agents}>
        <CopilotChatConfigurationProvider agentId={sessionId} threadId={sessionId}>
          <LensChatBody agent={agent} sessionId={sessionId} />
        </CopilotChatConfigurationProvider>
      </CopilotKitProvider>
    </ChatErrorBoundary>
  );
}

function LensChatBody({ agent, sessionId }: { agent: LensInProcessAgent; sessionId: string }) {
  const components = useLensComponents(agent);
  const dtos = Array.from(components.values());

  // Defer CopilotChat one macrotask: the provider registers the agent in an effect,
  // but CopilotChat's useAgent reads the registry during render (no runtimeUrl → no
  // provisional fallback). Render it after the first effect flush.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setReady(true), 0);
    return () => clearTimeout(id);
  }, []);

  return (
    <div className="lens-agui-chat" style={FILL}>
      <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
        {ready ? (
          <CopilotChat
            agentId={sessionId}
            threadId={sessionId}
            input={LensInput as unknown as typeof CopilotChatInput}
            messageView={{
              assistantMessage: { markdownRenderer: LensMarkdownRenderer },
              userMessage: LensUserMessage as unknown as typeof CopilotChatUserMessage,
            }}
          />
        ) : null}
      </div>
      {dtos.length > 0 ? (
        <div className="lens-agui-components">
          {dtos.map((dto) => (
            <RegistryComponent key={dto.pact_id} dto={dto} />
          ))}
        </div>
      ) : null}
      <ScaffoldPanels agent={agent} />
    </div>
  );
}
