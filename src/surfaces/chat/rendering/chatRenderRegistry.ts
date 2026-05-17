import type { ChatRenderKind, ChatXmlKind } from "@/lib/types";
import type { ChatRenderableMessage, ChatRenderRoute } from "./chatRenderTypes";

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

  if (message.auxiliarySurface === "worker_context_copy") {
    return { renderKind: "worker_context_copy", xmlKind };
  }
  if (message.auxiliarySurface === "ingress") {
    return { renderKind: "peer_ingress", xmlKind };
  }
  if (message.auxiliarySurface === "thought") {
    return { renderKind: "peer_thought", xmlKind };
  }
  if (xmlKind === "internal_thoughts") {
    return { renderKind: "internal_thought", xmlKind };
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
    route.renderKind === "internal_thought"
  );
}
