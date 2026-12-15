import { useMemo, useRef } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import { matchOwnerTarget, type CommentDelivery, type CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { decisionOutcomeReceiptWire, decisionOutcomeRecipientWire } from "@/ports/comments/runtimeCommentsPort";
import { isOpaqueAgentId } from "@/lib/humanLabels";
import { allTargetsOf, isLiveTarget, ownerUnreachable } from "./sendComment";

type Decision = { id: string; projectId: string | null; asker?: {kind: "person" | "agent" | "system"; id: string} | null };
export type OutcomeResult = {ok: true} | {ok: false; message: string};
const identity = (target: CommentDeliveryTarget) => JSON.stringify([target.linkId, target.recipient]);

/** Direct C35 delivery; discussion state and comment membership never grant authority. */
export function useDecisionOutcomeSender(decision: Decision, delivery: CommentDelivery | null) {
  const api = useLensRuntimeOptional()?.actionItems;
  const targets = delivery?.targets ?? [];
  const rosterTargets = delivery?.rosterTargets ?? [];
  const target = decision.asker
    ? decision.asker.kind === "agent"
      ? (() => {
          const matched = matchOwnerTarget(targets, rosterTargets, decision.asker!.id);
          return matched && isLiveTarget(matched) ? matched : null;
        })()
      : null
    : (() => {
        const matches = targets.filter(t => t.linkId === delivery?.projectManagerLinkId);
        return matches.length === 1 && isLiveTarget(matches[0]!) ? matches[0]! : null;
      })();
  const recipientKey = target ? identity(target) : null;
  const askerMatched = decision.asker?.kind === "agent"
    ? matchOwnerTarget(targets, rosterTargets, decision.asker.id)
    : null;
  const askerDisplay = decision.asker?.kind === "agent"
    ? askerMatched?.label || (isOpaqueAgentId(decision.asker.id) ? "The asking agent" : decision.asker.id)
    : "";
  const unreachableReason = decision.asker?.kind === "agent" && !target
    ? ownerUnreachable(askerDisplay)
    : null;
  const answers = useMemo(() => new Map<number, string>(), [api, decision.id, decision.projectId]);
  const shown = {answers, api, decision, delivery, target, recipientKey};
  const current = useRef(shown);
  current.current = shown;
  return {
    recipientLabel: target?.label ?? null, recipientKey, unreachableReason,
    notify: async (revision: number, expected?: {recipientKey: string | null}): Promise<OutcomeResult> => {
      const clicked = shown;
      if (!clicked.api?.prepareDecisionOutcome || !clicked.api.recordDecisionOutcome || !clicked.target || !clicked.delivery ||
          (expected && expected.recipientKey !== clicked.recipientKey)) {
        return {ok: false, message: "The asking identity is unavailable or changed. Check its project link and retry."};
      }
      const {api, target, delivery} = clicked;
      try {
        const r = target.recipient;
        const message = await api.prepareDecisionOutcome(clicked.decision.id, revision, decisionOutcomeRecipientWire(r), clicked.answers.get(revision));
        clicked.answers.set(revision, message.answer_id);
        if (message.status === "accepted_by_bus") return {ok:true};
        const now = current.current;
        const stillAvailable = allTargetsOf(now.delivery).some(t => identity(t) === clicked.recipientKey);
        if (now.api !== api || now.decision.id !== clicked.decision.id || now.decision.projectId !== clicked.decision.projectId || !stillAvailable) {
          return {ok:false,message:"The decision or asking identity changed before delivery. Retry from the original project."};
        }
        const result = await delivery.send(target, {text:message.body,key:message.delivery_key});
        const receipt = await api.recordDecisionOutcome(message.id, decisionOutcomeReceiptWire(result));
        return receipt.status === "accepted_by_bus" ? {ok:true}
          : {ok:false,message:receipt.detail || "Notification could not be delivered yet. Retry to send again."};
      } catch (error) {
        return {ok:false,message:error instanceof Error ? error.message : "Notification unavailable"};
      }
    },
  };
}
