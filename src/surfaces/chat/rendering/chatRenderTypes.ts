import type { ChatMessage, ChatRenderKind, ChatXmlKind } from "@/lib/types";

export interface ChatRenderRoute {
  renderKind: ChatRenderKind;
  xmlKind: ChatXmlKind;
}

export type ChatRenderableMessage = Pick<
  ChatMessage,
  "content" | "auxiliarySurface" | "renderKind" | "xmlKind"
> & {
  role: string;
};
