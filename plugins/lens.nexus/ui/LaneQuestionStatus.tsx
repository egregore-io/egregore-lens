import { useEffect } from "react";
import { useAskUserState, type AskUserElementPayload } from "@/ui/features/chat/askUser/AskUserElement";
import type { InteractiveElementInstance } from "@/ui/features/chat/interactive/interactiveElementRegistry";
import { reportLaneAttention } from "./laneAttention";

/** The header shares the card's pending/dismissed/answered/expired decision. */
export function LaneQuestionStatus({ endpointId, question }: {
  endpointId: string;
  question: InteractiveElementInstance<AskUserElementPayload>;
}) {
  const { phase } = useAskUserState(question);
  useEffect(() => {
    if (phase === "pending" && question.mode === "interactive") {
      return reportLaneAttention(endpointId, "waiting");
    }
  }, [endpointId, phase, question.mode]);
  return null;
}
