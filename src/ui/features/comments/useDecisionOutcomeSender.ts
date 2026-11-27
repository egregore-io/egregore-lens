import { useMemo, useRef } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";

type Decision = { id: string; projectId: string | null; asker?: {kind: "person" | "agent" | "system"; id: string} | null };
export type OutcomeResult = {ok: true} | {ok: false; message: string};
const identity = (target: CommentDeliveryTarget) => JSON.stringify([target.linkId, target.recipient]);

/** Direct C35 delivery; discussion state and comment membership never grant authority. */
export function useDecisionOutcomeSender(decision: Decision, delivery: CommentDelivery | null) {
  const api = useLensRuntimeOptional()?.actionItems;
  const targets = delivery?.targets ?? [];
  const matches = decision.asker
    ? decision.asker.kind === "agent" ? targets.filter(t => t.recipient.targetId === decision.asker!.id) : []
    : targets.filter(t => t.linkId === delivery?.projectManagerLinkId);
  const target = matches.length === 1 ? matches[0] : null;
  const recipientKey = target ? identity(target) : null;
  const answers = useMemo(() => new Map<number, string>(), [api, decision.id, decision.projectId]);
  const shown = {answers, api, decision, delivery, target, recipientKey};
  const current = useRef(shown);
  current.current = shown;
  return {
    recipientLabel: target?.label ?? null, recipientKey,
    notify: async (revision: number, expected?: {recipientKey: string | null}): Promise<OutcomeResult> => {
      const clicked = shown;
      if (!clicked.api?.prepareDecisionOutcome || !clicked.api.recordDecisionOutcome || !clicked.target || !clicked.delivery ||
          (expected && expected.recipientKey !== clicked.recipientKey)) {
        return {ok: false, message: "The asking identity is unavailable or changed. Check its project link and retry."};
      }
      const {api, target, delivery} = clicked;
      try {
        const r = target.recipient;
        const message = await api.prepareDecisionOutcome(clicked.decision.id, revision, {project_id:r.projectId,kind:r.kind,source:r.source,target_id:r.targetId}, clicked.answers.get(revision));
        clicked.answers.set(revision, message.answer_id);
        if (message.status === "accepted_by_bus") return {ok:true};
        const now = current.current;
        const linked = now.delivery?.targets.some(t => identity(t) === clicked.recipientKey);
        if (now.api !== api || now.decision.id !== clicked.decision.id || now.decision.projectId !== clicked.decision.projectId || !linked) {
          return {ok:false,message:"The decision or asking identity changed before delivery. Retry from the original project."};
        }
        const result = await delivery.send(target, {text:message.body,key:message.delivery_key});
        const receipt = await api.recordDecisionOutcome(message.id, result.status === "accepted"
          ? {status:"accepted_by_bus",provider_id:result.providerId,message_id:result.messageId}
          : {status:result.status === "refused" ? "failed" : "unknown",detail:result.reason});
        return receipt.status === "accepted_by_bus" ? {ok:true}
          : {ok:false,message:receipt.detail || "The bus has not accepted this notification."};
      } catch (error) {
        return {ok:false,message:error instanceof Error ? error.message : "Notification unavailable"};
      }
    },
  };
}
