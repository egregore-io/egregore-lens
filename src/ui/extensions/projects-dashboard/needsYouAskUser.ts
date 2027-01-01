// A conversation item's AskUser question set, answered in the
// Needs you badge with the chat's own AskUser card. Answers travel exactly as
// a direct chat's do: the same answers message, sent as the operator's DM to
// the asking agent's exact id, fenced to the Gateway the item names
// (`nexus.dm_agent` via the host's comment delivery). The answers name their set,
// and close that question server-side (needs_you_note_message).
import { NeedUnconfirmed } from "./ProjectsHomeNeedsModel";
import { useCallback, useMemo, useRef } from "react";
import {
  useProjectCommentDelivery,
  type AskUserSet,
  type NeedsYouAskUserSet,
  type NeedsYouItem,
} from "@/ui/extensions/host";
import { systemRequester } from "./needsYouRequest";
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

/** Only an address of this very computer counts; one that cannot be read does not. */
function onThisComputer(gatewayUrl: string): boolean {
  const normalized = gatewayUrl.trim().replace(/\/+$/, "").toLowerCase();
  if (normalized === "bridge://local") return true;
  try {
    return /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(new URL(gatewayUrl).hostname);
  } catch {
    return false;
  }
}

export type NeedsYouAnswerDoor =
  | Readonly<{ send(text: string): Promise<void>; reason: null }>
  | Readonly<{ send?: undefined; reason: string }>;

let sends = 0;

/**
 * Where this item's answers can go: the asking agent's exact id on the item's
 * own Gateway, while that Gateway is the connected one; without a Gateway, the one
 * agent of that id or name on this computer. Otherwise a reason
 * (the badge then offers the jump instead).
 */
export function useNeedsYouAnswerDoor(item: NeedsYouItem): NeedsYouAnswerDoor {
  const delivery = useProjectCommentDelivery({ projectId: null });
  const agentId = (item.conversation?.agent_id || (systemRequester(item) ? "" : item.agent_id)).trim();
  const gatewayUrl = (item.conversation?.gateway_url || item.action?.gateway_url || "").trim();
  const target = useMemo<CommentDeliveryTarget | null>(() => {
    if (!agentId) return null;
    const roster = (delivery?.rosterTargets ?? []).filter((candidate) => candidate.direct !== undefined);
    // Asked on this computer, by the command line: no Gateway is named, and the agent may be named instead of its id.
    const here = roster.filter((candidate) => candidate.direct!.node === null && candidate.memberKind !== "human" && onThisComputer(candidate.direct!.gatewayUrl));
    const byId = here.filter((candidate) => candidate.direct!.agentId === agentId);
    const matches = gatewayUrl
      ? roster.filter((candidate) => candidate.direct!.agentId === agentId && sameGateway(candidate.direct!.gatewayUrl, gatewayUrl))
      : byId.length ? byId : here.filter((candidate) => candidate.label === agentId);
    // A local agent first; a peer copy of the same id only when it is the only one.
    const local = matches.filter((candidate) => candidate.direct!.node === null);
    const pick = local.length ? local : matches;
    return pick.length === 1 ? pick[0]! : null;
  }, [agentId, delivery?.rosterTargets, gatewayUrl]);
  const uncertain = useRef<{ identity: string; key: string } | null>(null);
  const live = useRef({ delivery, target });
  live.current = { delivery, target };
  const send = useCallback(async (text: string) => {
    const { delivery: current, target: recipient } = live.current;
    if (!current || !recipient) throw new Error("The agent is not reachable from this window.");
    // A deliberate repeat of an unconfirmed answer must keep the original
    // key. A refusal on that repeat cannot settle the earlier attempt.
    const identity = JSON.stringify([item.id, recipient.direct, text]);
    const retry = uncertain.current?.identity === identity ? uncertain.current : null;
    const key = retry?.key ?? `needs-you-ask-${item.id}-${Date.now().toString(36)}-${++sends}`;
    const outcome = await current.send(recipient, { text, key }).catch(() => null);
    if (outcome?.status === "accepted") {
      uncertain.current = null;
      return;
    }
    if (!retry && outcome?.status === "refused") throw new Error(outcome.reason);
    uncertain.current = { identity, key };
    throw new NeedUnconfirmed("Nexus has not confirmed delivery.");
  }, [item.id]);
  if (!agentId) return { reason: "This question has no agent to answer." };
  if (!delivery) return { reason: "Answers can't be sent from this window." };
  if (!target) return { reason: gatewayUrl ? "The agent isn't on the connected Gateway." : "The agent isn't reachable on this computer." };
  return { send, reason: null };
}
