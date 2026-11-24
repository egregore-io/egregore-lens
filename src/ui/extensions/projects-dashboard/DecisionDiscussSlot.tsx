import type { ReactNode } from "react";
import { DecisionDiscussion, useProjectCommentDelivery } from "@/ui/extensions/host";
import type { AdmittedDecision } from "./projectDecisions";

/**
 * Discuss on one decision card: the core comment threads for the decision
 * (C40 "Decision host"), with the project's comment delivery so a comment
 * can be sent to an agent exactly as from a task card.
 */
function DecisionDiscussSlot({ decision }: { decision: AdmittedDecision }) {
  const delivery = useProjectCommentDelivery({ projectId: decision.projectId });
  return (
    <DecisionDiscussion
      decisionId={decision.id}
      decisionRef={decision.ref}
      projectId={decision.projectId}
      delivery={delivery}
    />
  );
}

/** What the dashboard hands the Needs you cards as their Discuss area. */
export function renderDecisionDiscuss(decision: AdmittedDecision): ReactNode {
  return <DecisionDiscussSlot decision={decision} />;
}
