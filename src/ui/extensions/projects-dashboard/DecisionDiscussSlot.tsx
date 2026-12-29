import { useMemo, type ReactNode } from "react";
import { matchOwnerTarget, type CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import {
  DecisionDiscussion, useDecisionOutcomeSender, useDecisionNoteSender, useProjectCommentDelivery, useSubjectNoteSender,
  type CommentSubjectInput, type PersistedActionItem,
} from "@/ui/extensions/host";
import type { AgentAddress } from "./needsYouRequest";
import type { AdmittedDecision, DecisionNoteSender, UseDecisionNoteSender } from "./projectDecisions";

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

/** Where the agent with this stored id is reached now, or null. */
function agentAddress(delivery: CommentDelivery | null, id: string | null | undefined): AgentAddress | null {
  const target = matchOwnerTarget(delivery?.targets ?? [], delivery?.rosterTargets ?? [], id);
  if (!target) return null;
  return {
    // lens-id-allow: non-display routing target agentId
    name: target.label.replace(/^@/, ""), agentId: target.direct?.agentId ?? target.recipient.targetId,
    gatewayUrl: target.direct?.gatewayUrl ?? target.recipient.source, node: target.direct?.node,
  };
}

/**
 * Where words about a ticket go: onto its discussion, and to the agent who
 * asked for the person. `threadId`: the thread they answer.
 */
export function useTicketNoteSender(
  ticket: PersistedActionItem, askerId: string | null | undefined, threadId?: string,
): Pick<DecisionNoteSender, "recipientLabel" | "agent" | "send"> {
  const projectId = ticket.egregoreProjectId || null;
  const delivery = useProjectCommentDelivery({ projectId, decisionAsker: askerId ? { kind: "agent", id: askerId } : { kind: "person", id: "" } });
  const subject = useMemo<CommentSubjectInput>(
    () => ({ kind: "task", taskId: ticket.id, alias: ticket.ref ?? null, title: ticket.title }), [ticket.id, ticket.ref, ticket.title],
  );
  const { recipientLabel, send } = useSubjectNoteSender({ subject, name: ticket.title, projectId, delivery, threadId });
  return useMemo(() => ({ recipientLabel, agent: agentAddress(delivery, askerId), send }), [askerId, delivery, recipientLabel, send]);
}

/**
 * Where a decision card's notes and recorded answers go. A Discuss note is saved on the
 * decision's own comment thread and sent, as every comment is, to the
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
  const askerId = decision.asker ? (decision.asker.kind === "agent" ? decision.asker.id : null)
    : decision.askedBy?.type === "agent" ? decision.askedBy.id : null;
  const agent = useMemo(() => agentAddress(delivery, askerId), [askerId, delivery]);
  return useMemo(
    () => ({
      recipientLabel: ready ? recipientLabel : null,
      outcomeRecipientLabel: outcome.recipientLabel,
      outcomeRecipientKey: outcome.recipientKey,
      outcomeUnreachableReason: outcome.unreachableReason,
      reason: note,
      audience,
      agent,
      send: async (text: string, expected?: { recipientKey: string | null; purpose?: "outcome"; revision?: number }) => {
        if (expected?.purpose === "outcome") {
          const result = await outcome.notify(expected.revision!, expected);
          return result.ok ? { ok: true as const, threadRef: decision.ref } : { ...result, saved: false };
        }
        const result = await send(text);
        return result.ok ? { ...result, threadRef: `${decision.ref}/${result.threadRef}` } : result;
      },
    }),
    [decision.ref, note, ready, recipientLabel, audience, agent, send, outcome],
  );
};
