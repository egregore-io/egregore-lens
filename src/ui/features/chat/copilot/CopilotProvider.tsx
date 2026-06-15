import { useEffect, useMemo } from "react";
import { CopilotKit } from "@copilotkit/react-core";
import { CopilotChat } from "@copilotkit/react-core/v2";
import "@copilotkit/react-core/v2/styles.css";
import type { Message } from "@ag-ui/client";
import { invokeBackend } from "@/runtime/transports/nativeBackend";
import { LensInProcessAgent } from "@/runtime/agui/transport";
import { RegistryComponent } from "../rendering/componentRegistry";
import { useLensComponents } from "./useLensComponents";
import { ScaffoldPanels } from "./ScaffoldPanels";

interface AguiHistoryResult {
  messages: Message[];
}

// CopilotKit v2 chat driven by our in-process AG-UI agent, registered as a
// SELF-MANAGED agent (we own its lifecycle; no runtimeUrl / no hosted runtime).
// The v2 <CopilotChat> (react-core/v2, NOT the deprecated v1 in react-ui) is bound
// to the agent by agentId/threadId == session_id; it owns the input + render,
// streaming this session's `agui:<id>` channel via the transport.
export function LensCopilotChat({ sessionId }: { sessionId: string }) {
  const agent = useMemo(() => new LensInProcessAgent(sessionId), [sessionId]);
  const agents = useMemo(() => ({ [sessionId]: agent }), [sessionId, agent]);

  // On session open, hydrate past turns from egregore's pact history
  // (MESSAGES_SNAPSHOT shape) so the transcript renders before any new send.
  useEffect(() => {
    let cancelled = false;
    void invokeBackend<AguiHistoryResult>("get_agui_history", { session_id: sessionId })
      .then((result) => {
        if (!cancelled && result?.messages?.length) {
          agent.setMessages(result.messages);
        }
      })
      .catch(() => {
        // history is best-effort; a fresh/unsaved session simply has none
      });
    return () => {
      cancelled = true;
    };
  }, [agent, sessionId]);

  return (
    <CopilotKit selfManagedAgents={agents}>
      <LensChatBody agent={agent} sessionId={sessionId} />
    </CopilotKit>
  );
}

// Inside the provider so context hooks (useLensComponents now; useAgent /
// useFrontendTool as panels + tools land) resolve. Renders the v2 chat plus the
// rich ComponentDTOs captured off `lens.component` events, through the registry.
function LensChatBody({ agent, sessionId }: { agent: LensInProcessAgent; sessionId: string }) {
  const components = useLensComponents(agent);
  const dtos = Array.from(components.values());
  return (
    <div className="lens-agui-chat u-relative u-h-full">
      <CopilotChat agentId={sessionId} threadId={sessionId} />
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
