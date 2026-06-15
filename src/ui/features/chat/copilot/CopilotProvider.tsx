import { useEffect, useMemo, useState } from "react";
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

// CopilotKit v2 chat over our in-process AG-UI agent. The agent's id is pinned to
// sessionId (transport ctor) and is the selfManagedAgents map key — they must match
// (agent-registry.validateAndAssignAgentId). key={sessionId} remounts the subtree
// per session so no prior-session agent lingers in the registry.
export function LensCopilotChat({ sessionId }: { sessionId: string }) {
  const agent = useMemo(() => {
    aguiLog("constructing LensInProcessAgent", { sessionId });
    return new LensInProcessAgent(sessionId);
  }, [sessionId]);
  const agents = useMemo(() => ({ [sessionId]: agent }), [sessionId, agent]);

  // On session open, hydrate past turns from egregore's pact history.
  useEffect(() => {
    aguiLog("LensCopilotChat mounted", { sessionId, agentId: agent.agentId });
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
    <ChatErrorBoundary key={sessionId}>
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

  // The provider registers the agent in an EFFECT (after render); CopilotChat's
  // useAgent reads it DURING render and, with no runtimeUrl, has no provisional
  // fallback — it throws if the agent isn't registered yet. Defer CopilotChat one
  // macrotask so the mount effects (incl. setAgents) flush first.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setReady(true), 0);
    return () => clearTimeout(id);
  }, []);

  aguiLog("LensChatBody render", { dtos: dtos.length, ready });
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
