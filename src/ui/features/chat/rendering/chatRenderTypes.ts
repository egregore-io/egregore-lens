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
  /** Message metadata (blessed keys: `author`, …) for kinds that render
   * attribution — e.g. channel_message. */
  metadata?: Record<string, unknown>;
  timestamp?: number;
  /** True while this row is the live streamed segment (not yet committed). */
  streaming?: boolean;
  /** Bridge-measured reasoning span (first to last delta), when known. */
  reasoningDurationMs?: number | null;
}

export type SpecialChatRowRenderer = ComponentType<SpecialChatRowRendererProps>;
