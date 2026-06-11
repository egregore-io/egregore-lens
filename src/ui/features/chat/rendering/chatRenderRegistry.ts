import "./rendering.css";

import type { ChatRenderKind, ChatXmlKind } from "@/lib/types";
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

const XML_ROUTES: Array<[RegExp, ChatXmlKind]> = [
  [/<introspective-thoughts?(?:\s[^>]*)?>/i, "introspective_thoughts"],
  [/<internal_thoughts?(?:\s[^>]*)?>/i, "internal_thoughts"],
  [/<notification(?:\s[^>]*)?>/i, "notification"],
  [/<worker_system_prompt(?:\s[^>]*)?>/i, "worker_system_prompt"],
  [/<worker_scaffolds(?:\s[^>]*)?>/i, "worker_scaffolds"],
  [/<ctx(?:\s[^>]*)?>/i, "ctx"],
];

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
      return null;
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
    renderKind === "worker_context_copy" ||
    renderKind === "peer_ingress" ||
    renderKind === "peer_thought" ||
    renderKind === "internal_thought" ||
    renderKind === "provider_reasoning" ||
    renderKind === "provider_reasoning_opaque" ||
    renderKind === "notification" ||
    renderKind === "unknown_xml"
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
    route.renderKind === "provider_reasoning_opaque"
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
      return measureMarkdownHeight(message.content, readableWidth) + 72;
    case "provider_reasoning_opaque":
      return 48;
    case "notification":
    case "unknown_xml":
      return measureMarkdownHeight(message.content, readableWidth) + 48;
    default:
      return null;
  }
}
