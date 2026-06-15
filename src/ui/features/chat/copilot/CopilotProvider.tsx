import { useMemo } from "react";
import { CopilotKit } from "@copilotkit/react-core";
import { CopilotChat } from "@copilotkit/react-core/v2";
import "@copilotkit/react-core/v2/styles.css";
import { LensInProcessAgent } from "@/runtime/agui/transport";

// CopilotKit v2 chat driven by our in-process AG-UI agent, registered as a
// SELF-MANAGED agent (we own its lifecycle; no runtimeUrl / no hosted runtime).
// The v2 <CopilotChat> (from react-core/v2, NOT the deprecated v1 in react-ui) is
// bound to the agent by agentId/threadId == session_id; it owns the input + render,
// streaming this session's `agui:<id>` channel via the transport.
export function LensCopilotChat({ sessionId }: { sessionId: string }) {
  const agents = useMemo(
    () => ({ [sessionId]: new LensInProcessAgent(sessionId) }),
    [sessionId],
  );
  return (
    <CopilotKit selfManagedAgents={agents}>
      <CopilotChat agentId={sessionId} threadId={sessionId} />
    </CopilotKit>
  );
}
