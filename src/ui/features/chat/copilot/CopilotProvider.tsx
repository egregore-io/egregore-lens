import { useMemo } from "react";
import { CopilotKit } from "@copilotkit/react-core";
import { CopilotChat } from "@copilotkit/react-ui";
import { LensInProcessAgent } from "@/runtime/agui/transport";

// Stage-0 spike mount: CopilotKit v2 driven by our in-process AG-UI agent,
// registered as a SELF-MANAGED agent (we own its lifecycle; no runtimeUrl, no
// hosted CopilotKit runtime — correct for an in-process desktop backend). The
// agent streams this session's `agui:<id>` channel; threadId == session_id.
//
// VERIFY BY RUNNING (the Stage-0 gate): that v2's self-managed client agent
// connects without a runtime `/info` handshake, and a live turn renders.
export function LensCopilotChat({ sessionId }: { sessionId: string }) {
  const agents = useMemo(
    () => ({ [sessionId]: new LensInProcessAgent(sessionId) }),
    [sessionId],
  );
  return (
    <CopilotKit selfManagedAgents={agents}>
      <CopilotChat />
    </CopilotKit>
  );
}
