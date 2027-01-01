// What a Needs you item says about itself, and the chat it came from, wherever it is shown.
import { requestPluginSurfaceOpen } from "@/plugin/registerManifestPlugins";
import { isOpaqueAgentId } from "@/lib/humanLabels";
import { openReachableChat } from "@/stores/workbench/agentReach";
import { openChatAtPlace, type WaitingQuestion } from "@/stores/workbench/chatPlace";
import { formatHarnessLabel, type NeedsYouItem } from "@/ui/extensions/host";
import { parseCommitUri } from "@/ui/features/projects/commitUri";
import { parseProjectPageLink } from "@/ui/features/projects/projectPageUri";

export function toMs(value: number): number {
  return value > 0 && value < 1e12 ? value * 1000 : value;
}

export function systemRequester(item: NeedsYouItem): boolean {
  const kind = item.metadata?.requesterKind;
  if (kind != null) return kind === "system";
  return item.agent_name === "nexus-daemon" || item.agent_name === "nexus-accounts"
    || item.metadata?.source === "nexus-accounts-probe";
}

/** It stands on the board as a decision, with its options, and is shown and answered from there. Any other question is a request. */
export function decidedOnBoard(item: NeedsYouItem): boolean {
  return item.type === "decision" && Boolean(item.decision);
}

/** Something was asked: words answer it. Only an action is done. */
export const answeredInWords = (item: NeedsYouItem): boolean => item.type !== "action";

/**
 * When the person wrote to the one who asked, while the question stood open.
 * Whether that was the answer only the two of them know, so it stays open.
 */
export function wroteToAsker(item: NeedsYouItem, who: string, now: number): string | null {
  const at = item.metadata?.personWroteAt;
  if (!answeredInWords(item) || systemRequester(item) || typeof at !== "number") return null;
  const sent = new Date(at);
  const today = sent.toDateString() === new Date(now).toDateString();
  const time = sent.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return `You wrote to ${who} ${today ? "" : `on ${sent.toLocaleDateString([], { day: "numeric", month: "long" })} `}at ${time}.`;
}

/** What is noted when the person says that it was the answer. */
export const ANSWERED_IN_CHAT = "answered in the chat";

export function signInAccount(item: NeedsYouItem): string {
  const { accountLabel, harness } = item.metadata ?? {};
  const label = typeof accountLabel === "string" ? accountLabel.trim() : "";
  const provider = typeof harness === "string" ? formatHarnessLabel(harness) : null;
  return [provider, label].filter(Boolean).join(", ") || "Account";
}

export function requestSubject(item: NeedsYouItem): string {
  return item.action?.action_kind === "sign_in" && systemRequester(item)
    ? `${signInAccount(item)}: sign in again` : item.reason;
}

/** The page, commit, file or web address it is about, where Lens can open it. */
export function requestLink(item: NeedsYouItem): string | null {
  for (const raw of [item.link, item.action?.link, item.conversation?.link]) {
    const link = raw?.trim();
    if (link && (parseProjectPageLink(link) || parseCommitUri(link) || /^(?:https?:\/\/|\/|[A-Za-z]:[\\/])/.test(link))) return link;
  }
  return null;
}

let landing = 0;

export function resolveSignInSessionTarget(item: NeedsYouItem): {
  agent: string;
  agentId: string | null;
  sessionId: string | null;
  gatewayUrl: string;
} | null {
  const meta = item.metadata ?? {};
  const metaAgentName = typeof meta.agentName === "string" ? meta.agentName.trim() : "";
  const metaAgentId = typeof meta.agentId === "string" ? meta.agentId.trim() : "";
  const metaSessionId = typeof meta.sessionId === "string" ? meta.sessionId.trim() : "";
  const agent = (item.conversation?.agent_name || metaAgentName || (systemRequester(item) ? "" : item.agent_name)).trim();
  if (!agent) return null;
  const agentId = (item.conversation?.agent_id || metaAgentId || item.agent_id || "").trim() || null;
  const sessionId = (item.conversation?.session_id || metaSessionId || "").trim() || null;
  const gatewayUrl = (item.conversation?.gateway_url || item.action?.gateway_url || "").trim();
  return { agent, agentId, sessionId, gatewayUrl };
}

/** Open the agent's chat at the message that asked (it flashes there), or its session/DM. */
export function openConversationAt(item: NeedsYouItem): boolean {
  const conversation = item.conversation;
  const resolved = resolveSignInSessionTarget(item);
  if (!resolved) return false;
  const { agent, agentId, sessionId, gatewayUrl } = resolved;
  landing += 1;
  const focus = conversation?.message_id ? { focusMessage: conversation.message_id, focusLanding: landing } : {};
  // The item's own Gateway when it names one, never silently the connected one.
  const gateway = gatewayUrl ? { gatewayUrl } : {};
  const params = sessionId
    ? {
        mode: "session",
        target: agent,
        ...(agentId ? { agentId } : {}),
        sessionId,
        ...gateway,
        ...focus,
      }
    : { mode: "dm", target: agent, ...gateway, ...focus };
  return openChatAtPlace({ name: agent, agentId }, { key: item.id, messageId: conversation?.message_id, askedAt: toMs(item.created_at), title: item.reason },
    () => (!sessionId && openReachableChat({ name: agent, agentId: isOpaqueAgentId(agentId) ? agentId : null, ...gateway })) || requestPluginSurfaceOpen("lens.nexus", "nexus-conversation", params, agent));
}

export type AgentAddress = Readonly<{ name: string; agentId?: string | null; gatewayUrl?: string | null; node?: string | null }>;

/**
 * Open the chat with an agent known by name, and by its exact identity where
 * that is known. `question`: what waits there, so that the chat opens at it.
 */
export function openAgentChat({ name, agentId, gatewayUrl, node }: AgentAddress, question: WaitingQuestion | null = null): boolean {
  return openChatAtPlace({ name, agentId }, question, () => openReachableChat({ name, agentId, node, gatewayUrl }) || requestPluginSurfaceOpen("lens.nexus", "nexus-conversation", {
    mode: "dm", target: name, ...(agentId ? { agentId } : {}), ...(gatewayUrl ? { gatewayUrl } : {}), ...(node ? { node } : {}),
  }, name));
}
