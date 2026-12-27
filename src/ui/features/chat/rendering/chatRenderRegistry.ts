import "./rendering.css";

import type {
  BuiltInChatRenderKind,
  ChatRenderKind,
  ChatXmlKind,
} from "@/lib/types";
import type { ChatStreamRow } from "@/lib/types";
import { BUILT_IN_EVENTS, describeAuxiliary, type ChatEvent, type DescribeChatEvent } from "./chatEvents";
import { UnknownXmlTurn } from "./toolRenderers";
import {
  OverseerIngressXmlTurn,
  PeerThoughtXmlTurn,
  WorkerContextCopyTurn,
} from "./peerRenderers";
import {
  InternalThoughtXmlTurn,
  NotificationXmlTurn,
} from "./xmlRenderers";
import {
  OpaqueProviderReasoningTurn,
  ProviderReasoningTurn,
} from "./reasoningRenderers";
import type {
  ChatRenderableMessage,
  ChatRenderRoute,
  SpecialChatRowRenderer,
} from "./chatRenderTypes";

type ChatRendererHotData = {
  chatRowRenderers?: Map<string, SpecialChatRowRenderer>;
};

/** Keep plugin renderers registered when Vite replaces this module in place. */
export function chatRendererRegistryForHotData(
  hotData?: ChatRendererHotData,
): Map<string, SpecialChatRowRenderer> {
  if (!hotData) return new Map<string, SpecialChatRowRenderer>();
  hotData.chatRowRenderers ??= new Map<string, SpecialChatRowRenderer>();
  return hotData.chatRowRenderers;
}

const registeredRenderers = chatRendererRegistryForHotData(
  import.meta.hot?.data as ChatRendererHotData | undefined,
);

/** What a registered row is to a reader. "noted" stands on its own in the course of a chat;
 * "silent" draws nothing. A version of the chat decides from it how the row is arranged. */
export type RegisteredRowAct = "noted" | "silent";
const silentKinds = new Set<string>();
const describers = new Map<string, DescribeChatEvent>();
const described = new WeakMap<ChatStreamRow, readonly ChatEvent[] | null>();

/** What a row tells as events, or null for words, steps and rows that are drawn by themselves. */
export function chatEventsOf(row: ChatStreamRow): readonly ChatEvent[] | null {
  if (row.kind === "tool_call_group") return null;
  let events = described.get(row);
  if (events === undefined) {
    if (row.kind === "auxiliary") {
      events = describeAuxiliary(row);
    } else {
      const describe = row.renderKind ? describers.get(row.renderKind) ?? BUILT_IN_EVENTS[row.renderKind] : undefined;
      events = describe?.(row) ?? null;
      if (events && !events.length) events = null;
    }
    described.set(row, events);
  }
  return events;
}

export function registeredRowAct(kind: string): RegisteredRowAct | null {
  return registeredRenderers.has(kind) ? (silentKinds.has(kind) ? "silent" : "noted") : null;
}

export const BUILT_IN_CHAT_RENDER_KIND_SET = {
  assistant_message: true,
  internal_thought: true,
  notification: true,
  peer_ingress: true,
  peer_thought: true,
  provider_reasoning: true,
  provider_reasoning_opaque: true,
  tool_request: true,
  tool_response: true,
  tool_summary: true,
  unknown_xml: true,
  user_message: true,
  worker_context_copy: true,
} satisfies Record<BuiltInChatRenderKind, true>;

const XML_ROUTES: Array<[RegExp, ChatXmlKind]> = [
  [/<introspective-thoughts?(?:\s[^>]*)?>/i, "introspective_thoughts"],
  [/<internal_thoughts?(?:\s[^>]*)?>/i, "internal_thoughts"],
  [/<notification(?:\s[^>]*)?>/i, "notification"],
  [/<worker_system_prompt(?:\s[^>]*)?>/i, "worker_system_prompt"],
  [/<worker_scaffolds(?:\s[^>]*)?>/i, "worker_scaffolds"],
  [/<ctx(?:\s[^>]*)?>/i, "ctx"],
];

export function registerChatRowRenderer(
  kind: string,
  Component: SpecialChatRowRenderer,
  act: RegisteredRowAct = "noted",
  /** Tells the row as events, for a chat that draws all of them alike. */
  describe?: DescribeChatEvent,
): () => void {
  if (isBuiltInChatRenderKind(kind)) {
    throw new Error(
      `Chat render kind "${kind}" is built-in and cannot be registered by a plugin.`,
    );
  }
  registeredRenderers.set(kind, Component);
  if (describe) describers.set(kind, describe);
  else describers.delete(kind);
  if (act === "silent") silentKinds.add(kind);
  else silentKinds.delete(kind);
  return () => {
    if (registeredRenderers.get(kind) === Component) {
      registeredRenderers.delete(kind);
      silentKinds.delete(kind);
      describers.delete(kind);
    }
  };
}

export function isBuiltInChatRenderKind(
  kind: string,
): kind is BuiltInChatRenderKind {
  return Object.hasOwn(BUILT_IN_CHAT_RENDER_KIND_SET, kind);
}

export function resolveChatRenderRoute(
  message: ChatRenderableMessage,
): ChatRenderRoute {
  const xmlKind = message.xmlKind ?? detectChatXmlKind(message.content);
  if (message.renderKind) {
    return { renderKind: message.renderKind, xmlKind };
  }
  if (xmlKind === "internal_thoughts") {
    return { renderKind: "internal_thought", xmlKind };
  }
  if (xmlKind === "notification") {
    return { renderKind: "notification", xmlKind };
  }
  if (xmlKind === "introspective_thoughts") {
    return {
      renderKind: message.role === "user" ? "peer_ingress" : "peer_thought",
      xmlKind,
    };
  }
  return {
    renderKind: message.role === "user" ? "user_message" : "assistant_message",
    xmlKind,
  };
}

export function getSpecialChatRowRenderer(
  message: ChatRenderableMessage,
): SpecialChatRowRenderer | null {
  const route = resolveChatRenderRoute(message);
  switch (route.renderKind) {
    case "worker_context_copy":
      return WorkerContextCopyTurn;
    case "peer_ingress":
      return OverseerIngressXmlTurn;
    case "peer_thought":
      return PeerThoughtXmlTurn;
    case "internal_thought":
      return InternalThoughtXmlTurn;
    case "provider_reasoning":
      return ProviderReasoningTurn;
    case "provider_reasoning_opaque":
      return OpaqueProviderReasoningTurn;
    case "notification":
      return NotificationXmlTurn;
    case "unknown_xml":
      return UnknownXmlTurn;
    default:
      return registeredRenderers.get(route.renderKind) ?? null;
  }
}

export function detectChatXmlKind(content: string): ChatXmlKind {
  for (const [pattern, kind] of XML_ROUTES) {
    if (pattern.test(content)) return kind;
  }
  return "none";
}

export function isSpecialChatRenderKind(renderKind: ChatRenderKind): boolean {
  return (
    isSpecialBuiltInChatRenderKind(renderKind) ||
    registeredRenderers.has(renderKind)
  );
}

function isSpecialBuiltInChatRenderKind(renderKind: ChatRenderKind): boolean {
  return (
    renderKind === "worker_context_copy" ||
    renderKind === "peer_ingress" ||
    renderKind === "peer_thought" ||
    renderKind === "internal_thought" ||
    renderKind === "provider_reasoning" ||
    renderKind === "provider_reasoning_opaque" ||
    renderKind === "notification" ||
    renderKind === "unknown_xml" ||
    registeredRenderers.has(renderKind)
  );
}

export function isNonForkableRenderRoute(message: ChatRenderableMessage): boolean {
  const route = resolveChatRenderRoute(message);
  return (
    route.renderKind === "worker_context_copy" ||
    route.renderKind === "peer_ingress" ||
    route.renderKind === "peer_thought" ||
    route.renderKind === "internal_thought" ||
    route.renderKind === "provider_reasoning" ||
    route.renderKind === "provider_reasoning_opaque" ||
    // System status envelopes aren't conversation turns to branch from.
    route.renderKind === "notification"
  );
}

export function estimateSpecialChatRenderHeight(
  message: ChatRenderableMessage,
  readableWidth: number,
  actionRowHeight: number,
  measureMarkdownHeight: (content: string, width: number) => number,
): number | null {
  const route = resolveChatRenderRoute(message);
  switch (route.renderKind) {
    case "worker_context_copy":
      return measureMarkdownHeight(message.content, readableWidth) + 72;
    case "peer_ingress":
      return 176;
    case "peer_thought":
    case "internal_thought":
      return 140 + actionRowHeight;
    case "provider_reasoning":
      // Collapsed by default: a single 12px shimmer/label line (~18px), not
      // the markdown body. Expanded turns are measured for real by the
      // virtualizer's ResizeObserver, so estimating collapsed avoids
      // hundreds of px of phantom scroll height per reasoning turn.
      return 20;
    case "provider_reasoning_opaque":
      return 48;
    case "notification": {
      // Cards, not markdown — the raw XML measures as a couple of prose
      // lines while each card carries ~48px of chrome plus its body line.
      const cards = Math.max(
        1,
        (message.content.match(/<notification\b/gi) ?? []).length,
      );
      return cards * 48 + (cards - 1) * 8;
    }
    case "unknown_xml":
      return measureMarkdownHeight(message.content, readableWidth) + 48;
    default:
      return null;
  }
}
