import { useMemo, type ReactNode } from "react";
import { DecisionDiscussion, useDecisionOutcomeSender, useDecisionNoteSender, useProjectCommentDelivery } from "@/ui/extensions/host";
import type { AdmittedDecision, UseDecisionNoteSender } from "./projectDecisions";

/**
 * Discuss on one decision card: the core comment threads for the decision
 * (C40 "Decision host"), with the project's comment delivery so a comment
 * can be sent to an agent exactly as from a task card. Shown only once the
 * decision has a thread: the card's own Discuss starts the conversation.
 */
export function DecisionDiscussSlot({ decision, embedded = false }: {
  decision: Pick<AdmittedDecision, "id" | "ref" | "projectId" | "asker">;
  embedded?: boolean;
}) {
  const delivery = useProjectCommentDelivery({ projectId: decision.projectId, decisionAsker: decision.asker });
  return (
    <DecisionDiscussion
      decisionId={decision.id}
      decisionRef={decision.ref}
      projectId={decision.projectId}
      delivery={delivery}
      embedded={embedded}
      onlyWhenDiscussed={!embedded}
    />
  );
}

/** What the dashboard hands the Needs you cards as their Discuss area. */
export function renderDecisionDiscuss(decision: AdmittedDecision): ReactNode {
  return <DecisionDiscussSlot decision={decision} />;
}

/**
 * Where a decision card's notes and recorded answers go. A Discuss note is saved on the
 * decision's own comment thread and sent, as every comment is (T-981, Owner 12-10), to the
 * owner (the recorded asker, by exact id) plus each agent it @mentions, resolved from the
 * delivery held at Send. A recorded answer's outcome goes to the asking agent directly.
 */
export const useDecisionCardSender: UseDecisionNoteSender = (decision) => {
  const delivery = useProjectCommentDelivery({ projectId: decision.projectId, decisionAsker: decision.asker });
  const outcome = useDecisionOutcomeSender(decision, delivery);
  const sender = useDecisionNoteSender({
    decisionId: decision.id,
    decisionRef: decision.ref,
    projectId: decision.projectId,
    delivery,
  });
  const { ready, recipientLabel, note, audience, send } = sender;
  return useMemo(
    () => ({
      recipientLabel: ready ? recipientLabel : null,
      outcomeRecipientLabel: outcome.recipientLabel,
      outcomeRecipientKey: outcome.recipientKey,
      outcomeUnreachableReason: outcome.unreachableReason,
      reason: note,
      audience,
      send: async (text: string, expected?: { recipientKey: string | null; purpose?: "outcome"; revision?: number }) => {
        if (expected?.purpose === "outcome") {
          const result = await outcome.notify(expected.revision!, expected);
          return result.ok ? { ok: true as const, threadRef: decision.ref } : { ...result, saved: false };
        }
        const result = await send(text);
        return result.ok ? { ...result, threadRef: `${decision.ref}/${result.threadRef}` } : result;
      },
    }),
    [decision.ref, note, ready, recipientLabel, audience, send, outcome],
  );
};
