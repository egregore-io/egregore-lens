// An agent's chat opened from a project, as its own right-panel tab
// (C35 side targets, C13 exact Nexus side chats).
//
// Identity is the EXACT Gateway + agent + runtime session, never the name:
// the binding target carries only those three and the mode, so a rename
// never changes the tab's identity, dedupe or restore. The name lives in the
// title, the `bindingRef` label and the `target` display param only.
//
// The conversation surface reads its authority from params, so params and
// binding must name the same identity. The plugin builds both from one value
// on open, and the side chat refuses to render a mismatch on restore.
import type {
  ChatPaneBinding,
  Params,
  ProjectIntegrationOpenTarget,
} from "./plugin-api";
import { conversationTitle } from "./runtime";

export const NEXUS_CONVERSATION_RESOLVER_ID = "lens.nexus.conversation";
export const NEXUS_SIDE_CHAT_SURFACE_ID = "nexus-side-chat";
const NEXUS_PLUGIN_ID = "lens.nexus";
const NEXUS_AGENT_BINDING_KIND = "lens.plugins.nexus.agent";
const EXACT_TARGET_KEYS = ["agentId", "gatewayUrl", "mode", "sessionId"];

export type ExactAgentIdentity = Readonly<{
  gatewayUrl: string;
  agentId: string;
  sessionId: string;
}>;

/** The name-free binding of one exact agent session. */
export function exactAgentSideChatBinding(
  identity: ExactAgentIdentity,
  name: string,
): ChatPaneBinding {
  return {
    resolverId: NEXUS_CONVERSATION_RESOLVER_ID,
    target: {
      mode: "session",
      gatewayUrl: identity.gatewayUrl,
      agentId: identity.agentId,
      sessionId: identity.sessionId,
    },
    bindingRef: {
      subject: { kind: NEXUS_AGENT_BINDING_KIND, id: identity.agentId, label: name },
      title: name,
    },
  };
}

/**
 * The side target of a project open: binding and params from the same
 * identity; `projectId` is provenance only (a restorable, non-identity param).
 */
export function exactAgentSideChatTarget(
  identity: ExactAgentIdentity,
  name: string,
  projectId: string,
): ProjectIntegrationOpenTarget {
  return {
    extensionId: NEXUS_PLUGIN_ID,
    surfaceId: NEXUS_SIDE_CHAT_SURFACE_ID,
    params: {
      mode: "session",
      target: name,
      agentId: identity.agentId,
      sessionId: identity.sessionId,
      gatewayUrl: identity.gatewayUrl,
      projectId,
    },
    title: conversationTitle("session", name),
    chatBinding: exactAgentSideChatBinding(identity, name),
  };
}

export type SideChatBindingKind =
  | { kind: "exact"; identity: ExactAgentIdentity }
  | { kind: "other" }
  | { kind: "malformed" };

/**
 * `exact`: the name-free agent binding above. `other`: no binding, another
 * resolver, or the older name-bearing Nexus bindings (unchanged). A Nexus
 * conversation binding that is neither is `malformed`.
 */
export function classifySideChatBinding(binding: ChatPaneBinding | undefined): SideChatBindingKind {
  if (!binding || binding.resolverId !== NEXUS_CONVERSATION_RESOLVER_ID) return { kind: "other" };
  const target = binding.target;
  if (typeof target.target === "string" && target.target) return { kind: "other" };
  const keys = Object.keys(target).sort();
  const { gatewayUrl, agentId, sessionId } = target;
  if (
    keys.length !== EXACT_TARGET_KEYS.length ||
    keys.some((key, index) => key !== EXACT_TARGET_KEYS[index]) ||
    target.mode !== "session" ||
    typeof gatewayUrl !== "string" || !gatewayUrl ||
    typeof agentId !== "string" || !agentId ||
    typeof sessionId !== "string" || !sessionId
  ) {
    return { kind: "malformed" };
  }
  return { kind: "exact", identity: { gatewayUrl, agentId, sessionId } };
}

/**
 * Exact tuple agreement between an exact binding and the surface params the
 * conversation reads its authority from: the same mode, Gateway, agent and
 * session, and no agent-viewpoint (`me`) lane. Display and provenance params
 * (`target`, `view`, `projectId`) are not identity.
 */
export function exactAgentParamsAgree(identity: ExactAgentIdentity, params: Params): boolean {
  return (
    params.mode === "session" &&
    params.gatewayUrl === identity.gatewayUrl &&
    params.agentId === identity.agentId &&
    params.sessionId === identity.sessionId &&
    (params.me === undefined || params.me === "")
  );
}
