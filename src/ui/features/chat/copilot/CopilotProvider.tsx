import { useEffect, useMemo } from "react";
import { CopilotKit } from "@copilotkit/react-core";
import { CopilotChat } from "@copilotkit/react-core/v2";
import "@copilotkit/react-core/v2/styles.css";
import type { Message } from "@ag-ui/client";
import { invokeBackend } from "@/runtime/transports/nativeBackend";
import { LensInProcessAgent } from "@/runtime/agui/transport";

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
      <CopilotChat agentId={sessionId} threadId={sessionId} />
    </CopilotKit>
  );
}
