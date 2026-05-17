import type { ComponentType } from "react";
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

export interface SpecialChatRowRendererProps {
  content: string;
  layoutWidth?: number;
  role: string;
}

export type SpecialChatRowRenderer = ComponentType<SpecialChatRowRendererProps>;
