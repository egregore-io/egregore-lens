import { useMemo, type ReactNode } from "react";
import { DecisionDiscussion, useDecisionNoteSender, useProjectCommentDelivery } from "@/ui/extensions/host";
import type { AdmittedDecision, UseDecisionNoteSender } from "./projectDecisions";

/**
 * Discuss on one decision card: the core comment threads for the decision
 * (C40 "Decision host"), with the project's comment delivery so a comment
 * can be sent to an agent exactly as from a task card. Shown only once the
 * decision has a thread: the card's own Discuss starts the conversation.
 */
function DecisionDiscussSlot({ decision }: { decision: AdmittedDecision }) {
  const delivery = useProjectCommentDelivery({ projectId: decision.projectId });
  return (
    <DecisionDiscussion
      decisionId={decision.id}
      decisionRef={decision.ref}
      projectId={decision.projectId}
      delivery={delivery}
      onlyWhenDiscussed
    />
  );
}

/** What the dashboard hands the Needs you cards as their Discuss area. */
export function renderDecisionDiscuss(decision: AdmittedDecision): ReactNode {
  return <DecisionDiscussSlot decision={decision} />;
}

/**
 * Where a decision card's notes and recorded answers go: the decision's own
 * comment thread, delivered to its default recipient with the same admission
 * and receipt rules as the Discuss panel. Until the thread and the delivery
 * defaults have been read there is nobody to name, and a send writes nothing.
 */
export const useDecisionCardSender: UseDecisionNoteSender = (decision) => {
  const delivery = useProjectCommentDelivery({ projectId: decision.projectId });
  const sender = useDecisionNoteSender({
    decisionId: decision.id,
    decisionRef: decision.ref,
    projectId: decision.projectId,
    delivery,
  });
  const { ready, recipientLabel, recipientKey, registers, note, send } = sender;
  return useMemo(
    () => ({
      recipientLabel: ready ? recipientLabel : null,
      recipientKey: ready ? recipientKey : null,
      adds: ready && registers,
      reason: note,
      send: async (text: string, expected?: { recipientKey: string | null }) => {
        const result = await send(text, expected);
        return result.ok ? { ok: true as const, threadRef: `${decision.ref}/${result.threadRef}` } : result;
      },
    }),
    [decision.ref, note, ready, recipientKey, recipientLabel, registers, send],
  );
};
