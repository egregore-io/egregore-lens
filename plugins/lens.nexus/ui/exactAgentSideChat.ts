// An agent's chat or a thread's conversation opened from a project, as its
// own right-panel tab (C35 side targets, C13 exact Nexus side chats).
//
// Agent: identity is the EXACT Gateway + agent + runtime session, never the
// name: the binding target carries only those three and the mode, so a
// rename never changes the tab's identity, dedupe or restore. The name lives
// in the title, the `bindingRef` label and the `target` display param only.
//
// Thread: identity is the EXACT Gateway + thread name. The name is the only
// identifier the Gateway exposes for a thread, so it IS the identity here: a
// renamed thread is another identity (the old tab's reads fail by name), and
// a thread deleted and re-created under the same name is not told apart.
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
import { sameNexus } from "@/lib/nexusIdentity";

export const NEXUS_CONVERSATION_RESOLVER_ID = "lens.nexus.conversation";
export const NEXUS_CONVERSATION_SURFACE_ID = "nexus-conversation";
export const NEXUS_SIDE_CHAT_SURFACE_ID = NEXUS_CONVERSATION_SURFACE_ID;
const NEXUS_PLUGIN_ID = "lens.nexus";
const NEXUS_AGENT_BINDING_KIND = "lens.plugins.nexus.agent";
const NEXUS_THREAD_BINDING_KIND = "lens.plugins.nexus.thread";
const EXACT_TARGET_KEYS = ["agentId", "gatewayUrl", "mode", "sessionId"];
const EXACT_REMOTE_TARGET_KEYS = ["agentId", "gatewayUrl", "mode", "node", "sessionId"];
const LEGACY_EXACT_TARGET_KEYS = new Set([
  "mode",
  "target",
  "agentId",
  "sessionId",
  "gatewayUrl",
  "node",
]);
const EXACT_THREAD_TARGET_KEYS = ["gatewayUrl", "mode", "target"];
const EXACT_DURABLE_THREAD_TARGET_KEYS = ["gatewayUrl", "mode", "target", "threadId"];

/**
 * Normalize a pre-upgrade Nexus exact-session target (which also carried the
 * display-name `target` key alongside `gatewayUrl`, `agentId`, and `sessionId`)
 * to the canonical name-free tuple. Name-only targets, missing IDs, or targets
 * carrying extra selectors (such as `me`) are left untouched.
 */
export function normalizeNexusChatBindingTarget(
  target: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  if (target.mode !== "session") return target;
  for (const key of Object.keys(target)) {
    if (!LEGACY_EXACT_TARGET_KEYS.has(key)) return target;
  }
  if (
    target.target !== undefined &&
    (typeof target.target !== "string" || target.target.trim().length === 0)
  ) {
    return target;
  }
  const gatewayUrl =
    typeof target.gatewayUrl === "string" && target.gatewayUrl.trim() === target.gatewayUrl
      ? target.gatewayUrl
      : "";
  const agentId =
    typeof target.agentId === "string" && target.agentId.trim() === target.agentId
      ? target.agentId
      : "";
  const sessionId =
    typeof target.sessionId === "string" && target.sessionId.trim() === target.sessionId
      ? target.sessionId
      : "";
  const node =
    typeof target.node === "string" && target.node.trim().length > 0
      ? target.node.trim().toLowerCase()
      : undefined;
  if (target.node !== undefined && (!node || target.node !== node)) {
    return target;
  }
  if (!gatewayUrl || !agentId || !sessionId) return target;
  const expectedLen = node ? EXACT_REMOTE_TARGET_KEYS.length : EXACT_TARGET_KEYS.length;
  if (
    target.target === undefined &&
    Object.keys(target).length === expectedLen
  ) {
    return target;
  }
  return {
    mode: "session",
    gatewayUrl,
    agentId,
    sessionId,
    ...(node ? { node } : {}),
  };
}

export type ExactAgentIdentity = Readonly<{
  gatewayUrl: string;
  agentId: string;
  sessionId: string;
  node?: string;
}>;

export type ExactThreadIdentity = Readonly<{
  gatewayUrl: string;
  thread: string;
  threadId?: string;
}>;

/** The name-free binding of one exact agent session (local or exact peer node). */
export function exactAgentSideChatBinding(
  identity: ExactAgentIdentity,
  name: string,
): ChatPaneBinding {
  const node = identity.node?.trim().toLowerCase() || undefined;
  const agentId = identity.agentId.trim();
  return {
    resolverId: NEXUS_CONVERSATION_RESOLVER_ID,
    target: {
      mode: "session",
      gatewayUrl: identity.gatewayUrl,
      agentId: identity.agentId,
      sessionId: identity.sessionId,
      ...(node ? { node } : {}),
    },
    bindingRef: {
      subject: {
        kind: NEXUS_AGENT_BINDING_KIND,
        id: node && !agentId.includes("@") ? `${agentId}@${node}` : agentId,
        label: name,
      },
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
  projectId?: string,
): ProjectIntegrationOpenTarget {
  const node = identity.node?.trim().toLowerCase() || undefined;
  if (node) {
    return {
      extensionId: NEXUS_PLUGIN_ID,
      surfaceId: NEXUS_SIDE_CHAT_SURFACE_ID,
      params: {
        mode: "dm",
        target: name,
        agentId: identity.agentId,
        sessionId: identity.sessionId,
        gatewayUrl: identity.gatewayUrl,
        node,
        ...(projectId ? { projectId } : {}),
      },
      title: conversationTitle("dm", name),
      chatBinding: {
        resolverId: NEXUS_CONVERSATION_RESOLVER_ID,
        target: {
          mode: "dm",
          target: name,
          agentId: identity.agentId,
          sessionId: identity.sessionId,
          gatewayUrl: identity.gatewayUrl,
          node,
        },
        bindingRef: {
          subject: {
            kind: "lens.plugins.nexus.dm",
            id: name,
            label: `\u2709 ${name}`,
          },
          title: conversationTitle("dm", name),
        },
        metadata: {
          mode: "dm",
          source: "nexus",
        },
      },
    };
  }
  return {
    extensionId: NEXUS_PLUGIN_ID,
    surfaceId: NEXUS_SIDE_CHAT_SURFACE_ID,
    params: {
      mode: "session",
      target: name,
      agentId: identity.agentId,
      sessionId: identity.sessionId,
      gatewayUrl: identity.gatewayUrl,
      ...(projectId ? { projectId } : {}),
    },
    title: conversationTitle("session", name),
    chatBinding: exactAgentSideChatBinding(identity, name),
  };
}

/** The binding of one exact thread incarnation on one Gateway. */
export function exactThreadSideChatBinding(identity: ExactThreadIdentity): ChatPaneBinding {
  const threadId = identity.threadId?.trim() || undefined;
  return {
    resolverId: NEXUS_CONVERSATION_RESOLVER_ID,
    target: {
      mode: "thread",
      gatewayUrl: identity.gatewayUrl,
      target: identity.thread,
      ...(threadId ? { threadId } : {}),
    },
    bindingRef: {
      subject: {
        kind: NEXUS_THREAD_BINDING_KIND,
        id: threadId ?? identity.thread,
        label: `#${identity.thread}`,
      },
      title: conversationTitle("thread", identity.thread),
    },
  };
}

/** The side target of a project thread open: binding and params from the
 * same identity (including durable `threadId` when reported); `projectId` is
 * provenance only. */
export function exactThreadSideChatTarget(
  identity: ExactThreadIdentity,
  projectId: string,
): ProjectIntegrationOpenTarget {
  const threadId = identity.threadId?.trim() || undefined;
  return {
    extensionId: NEXUS_PLUGIN_ID,
    surfaceId: NEXUS_SIDE_CHAT_SURFACE_ID,
    params: {
      mode: "thread",
      target: identity.thread,
      gatewayUrl: identity.gatewayUrl,
      ...(threadId ? { threadId } : {}),
      projectId,
    },
    title: conversationTitle("thread", identity.thread),
    chatBinding: exactThreadSideChatBinding(identity),
  };
}

export type SideChatBindingKind =
  | { kind: "exact"; identity: ExactAgentIdentity }
  | { kind: "exact-thread"; identity: ExactThreadIdentity }
  | { kind: "other" }
  | { kind: "malformed" };

/**
 * `exact`: the name-free agent binding above. `exact-thread`: a thread
 * binding that names its Gateway (only the project open makes one). `other`:
 * no binding, another resolver, or the older name-bearing Nexus bindings,
 * including the older thread side chat with no Gateway (unchanged). A Nexus
 * conversation binding that is none of these is `malformed`.
 */
export function classifySideChatBinding(binding: ChatPaneBinding | undefined): SideChatBindingKind {
  if (!binding || binding.resolverId !== NEXUS_CONVERSATION_RESOLVER_ID) return { kind: "other" };
  const target = binding.target;
  if (target.mode === "thread" && Object.prototype.hasOwnProperty.call(target, "gatewayUrl")) {
    const keys = Object.keys(target).sort();
    const { gatewayUrl, target: thread, threadId } = target;
    const isLegacyShape =
      keys.length === EXACT_THREAD_TARGET_KEYS.length &&
      keys.every((key, index) => key === EXACT_THREAD_TARGET_KEYS[index]);
    const isDurableShape =
      keys.length === EXACT_DURABLE_THREAD_TARGET_KEYS.length &&
      keys.every((key, index) => key === EXACT_DURABLE_THREAD_TARGET_KEYS[index]) &&
      typeof threadId === "string" &&
      threadId.trim().length > 0 &&
      threadId.trim() === threadId;
    if (
      (!isLegacyShape && !isDurableShape) ||
      typeof gatewayUrl !== "string" || !gatewayUrl ||
      typeof thread !== "string" || !thread
    ) {
      return { kind: "malformed" };
    }
    return {
      kind: "exact-thread",
      identity: {
        gatewayUrl,
        thread,
        ...(isDurableShape ? { threadId: threadId as string } : {}),
      },
    };
  }
  if (typeof target.target === "string" && target.target) return { kind: "other" };
  const keys = Object.keys(target).sort();
  const { gatewayUrl, agentId, sessionId, node } = target;
  const isLocalShape =
    keys.length === EXACT_TARGET_KEYS.length &&
    keys.every((key, index) => key === EXACT_TARGET_KEYS[index]);
  const isRemoteShape =
    keys.length === EXACT_REMOTE_TARGET_KEYS.length &&
    keys.every((key, index) => key === EXACT_REMOTE_TARGET_KEYS[index]) &&
    typeof node === "string" &&
    node.trim().length > 0 &&
    node.trim().toLowerCase() === node;
  if (
    (!isLocalShape && !isRemoteShape) ||
    target.mode !== "session" ||
    typeof gatewayUrl !== "string" || !gatewayUrl ||
    typeof agentId !== "string" || !agentId ||
    typeof sessionId !== "string" || !sessionId
  ) {
    return { kind: "malformed" };
  }
  return {
    kind: "exact",
    identity: {
      gatewayUrl,
      agentId,
      sessionId,
      ...(isRemoteShape ? { node: node as string } : {}),
    },
  };
}

/** The bridge and the proven address of the Gateway on this computer are one Nexus. */
function gatewaysAgree(identity: string, param: unknown, localGateway: string | null | undefined): boolean {
  return param === identity || typeof param === "string" && !!localGateway && sameNexus(param, identity, localGateway);
}

/**
 * Exact tuple agreement between an exact binding and the surface params the
 * conversation reads its authority from: the same mode, Gateway, agent,
 * session, peer node (local vs exact peer), and no agent-viewpoint (`me`) lane.
 * Display and provenance params (`target`, `view`, `projectId`) are not identity.
 */
export function exactAgentParamsAgree(identity: ExactAgentIdentity, params: Params, localGateway?: string | null): boolean {
  const paramNode =
    typeof params.node === "string" && params.node.trim()
      ? params.node.trim().toLowerCase()
      : undefined;
  const identityNode = identity.node?.trim().toLowerCase() || undefined;
  const nodeAgrees = identityNode
    ? paramNode === identityNode
    : (params.node === undefined || params.node === "");
  return (
    params.mode === "session" &&
    gatewaysAgree(identity.gatewayUrl, params.gatewayUrl, localGateway) &&
    params.agentId === identity.agentId &&
    params.sessionId === identity.sessionId &&
    nodeAgrees &&
    (params.me === undefined || params.me === "")
  );
}

/**
 * Exact pair agreement between an exact thread binding and the surface
 * params: thread mode, the same Gateway and the same name, and no agent
 * session or agent-viewpoint lane. `projectId` is provenance, not identity.
 */
export function exactThreadParamsAgree(identity: ExactThreadIdentity, params: Params, localGateway?: string | null): boolean {
  const empty = (value: unknown) => value === undefined || value === "";
  const paramThreadId = typeof params.threadId === "string" ? params.threadId : undefined;
  const threadIdAgrees = identity.threadId
    ? paramThreadId === identity.threadId
    : empty(params.threadId);
  return (
    params.mode === "thread" &&
    gatewaysAgree(identity.gatewayUrl, params.gatewayUrl, localGateway) &&
    params.target === identity.thread &&
    threadIdAgrees &&
    empty(params.me) &&
    empty(params.agentId) &&
    empty(params.sessionId)
  );
}
