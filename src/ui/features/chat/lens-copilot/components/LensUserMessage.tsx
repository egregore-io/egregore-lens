import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import type { ChatMessage } from "@/lib/types";

export function LensUserMessage({ message }: { message: ChatMessage }) {
  return (
    <ChatTurn
      role="user"
      content={message.content}
      timestamp={message.timestamp}
      metadata={message.metadata}
      renderKind={message.renderKind}
      xmlKind={message.xmlKind}
    />
  );
}
