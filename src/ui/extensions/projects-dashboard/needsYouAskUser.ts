// A conversation item's AskUser question set (T-1648), answered in the
// Needs you badge with the chat's own AskUser card. Answers travel exactly as
// a direct chat's do: the same answers message, sent as the operator's DM to
// the asking agent's exact id, fenced to the Gateway the item names
// (`nexus.dm_agent` via the host's comment delivery). An operator reply clears
// the agent's conversation items server-side (clearNeedsYouForReply).
import { useCallback, useMemo, useRef } from "react";
import type { NeedsYouAskUserSet, NeedsYouItem } from "@/runtime/implementations/tauriDomains";
import type { AskUserSet } from "@/ui/features/chat/askUser/askUserModel";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";

/** The backend set in the chat card's own shape; null when there is nothing to draw. */
export function askUserSetOf(raw: NeedsYouAskUserSet | null | undefined): AskUserSet | null {
  if (!raw || !raw.set_id || !Array.isArray(raw.questions) || raw.questions.length === 0) return null;
  return {
    setId: raw.set_id,
    mode: raw.mode === "sterile" ? "sterile" : "interactive",
    expiresAt: typeof raw.expires_at === "number" ? raw.expires_at : null,
    questions: raw.questions.map((question) => ({
      id: question.id,
      header: question.header,
      question: question.question,
      multiSelect: Boolean(question.multi_select),
      options: question.options.map((option) => ({
        label: option.label,
        description: option.description ?? null,
        recommended: Boolean(option.recommended),
      })),
    })),
  };
}

function sameGateway(a: string, b: string): boolean {
  return a.trim().replace(/\/+$/, "") === b.trim().replace(/\/+$/, "");
}

export type NeedsYouAnswerDoor =
  | Readonly<{ send(text: string): Promise<void>; reason: null }>
  | Readonly<{ send?: undefined; reason: string }>;

let sends = 0;

/**
 * Where this item's answers can go: the asking agent's exact id on the item's
 * own Gateway, while that Gateway is the connected one. Otherwise a reason
 * (the badge then offers the jump instead).
 */
export function useNeedsYouAnswerDoor(item: NeedsYouItem): NeedsYouAnswerDoor {
  const delivery = useProjectCommentDelivery({ projectId: null });
  const agentId = item.conversation?.agent_id?.trim() || "";
  const gatewayUrl = item.conversation?.gateway_url?.trim() || "";
  const target = useMemo<CommentDeliveryTarget | null>(() => {
    if (!agentId || !gatewayUrl) return null;
    const matches = (delivery?.rosterTargets ?? []).filter((candidate) =>
      candidate.direct !== undefined &&
      candidate.direct.agentId === agentId &&
      sameGateway(candidate.direct.gatewayUrl, gatewayUrl));
    // A local agent first; a peer copy of the same id only when it is the only one.
    const local = matches.filter((candidate) => candidate.direct!.node === null);
    const pick = local.length ? local : matches;
    return pick.length === 1 ? pick[0]! : null;
  }, [agentId, delivery?.rosterTargets, gatewayUrl]);
  const live = useRef({ delivery, target });
  live.current = { delivery, target };
  const send = useCallback(async (text: string) => {
    const { delivery: current, target: recipient } = live.current;
    if (!current || !recipient) throw new Error("The agent is not reachable from this window.");
    sends += 1;
    const outcome = await current.send(recipient, { text, key: `needs-you-ask-${item.id}-${Date.now().toString(36)}-${sends}` });
    if (outcome.status !== "accepted") throw new Error(outcome.reason);
  }, [item.id]);
  if (!agentId) return { reason: "This question has no agent to answer." };
  if (!gatewayUrl) return { reason: "This question doesn't say which Gateway it came from." };
  if (!delivery) return { reason: "Answers can't be sent from this window." };
  if (!target) return { reason: "The agent isn't on the connected Gateway." };
  return { send, reason: null };
}
