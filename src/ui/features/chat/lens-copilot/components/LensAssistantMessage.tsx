import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import type { ChatMessage } from "@/lib/types";

export function LensAssistantMessage({ message }: { message: ChatMessage }) {
  return (
    <ChatTurn
      role="assistant"
      content={message.content}
      timestamp={message.timestamp}
      renderKind={message.renderKind}
      xmlKind={message.xmlKind}
    />
  );
}
