import { useEffect, useMemo } from "react";
import {
  CopilotKitProvider,
  CopilotChatConfigurationProvider,
  CopilotChat,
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

interface AguiHistoryResult {
  messages: Message[];
}

// CopilotKit v2 chat driven by our in-process AG-UI agent (self-managed; no
// runtimeUrl / no hosted runtime). Canonical v2 stack: CopilotKitProvider →
// CopilotChatConfigurationProvider → CopilotChat, all from react-core/v2.
export function LensCopilotChat({ sessionId }: { sessionId: string }) {
  const agent = useMemo(() => {
    aguiLog("constructing LensInProcessAgent", { sessionId });
    return new LensInProcessAgent(sessionId);
  }, [sessionId]);
  const agents = useMemo(() => ({ [sessionId]: agent }), [sessionId, agent]);

  // On session open, hydrate past turns from egregore's pact history.
  useEffect(() => {
    aguiLog("LensCopilotChat mounted", { sessionId });
    let cancelled = false;
    void invokeBackend<AguiHistoryResult>("get_agui_history", { session_id: sessionId })
      .then((result) => {
        aguiLog("history fetched", { count: result?.messages?.length ?? 0 });
        if (!cancelled && result?.messages?.length) {
          agent.setMessages(result.messages);
        }
      })
      .catch((error) => aguiError("get_agui_history failed", error));
    return () => {
      cancelled = true;
    };
  }, [agent, sessionId]);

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

// Inside the providers so context hooks resolve. Absolute-fill container so the v2
// chat always has height (a 0-height parent renders as a black void). Renders the
// chat + the rich ComponentDTOs (off lens.component events) + scaffold panels.
function LensChatBody({ agent, sessionId }: { agent: LensInProcessAgent; sessionId: string }) {
  const components = useLensComponents(agent);
  const dtos = Array.from(components.values());
  aguiLog("LensChatBody render", { dtos: dtos.length });
  return (
    <div
      className="lens-agui-chat"
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
      }}
    >
      <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
        <CopilotChat agentId={sessionId} threadId={sessionId} />
      </div>
      {dtos.length > 0 ? (
        <div className="lens-agui-components">
          {dtos.map((dto) => (
            <RegistryComponent key={dto.pact_id} dto={dto} />
          ))}
        </div>
      ) : null}
      <ScaffoldPanels sessionId={sessionId} />
    </div>
  );
}
