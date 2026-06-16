import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import type { ChatMessage } from "@/lib/types";

export function LensReasoningMessage({ message }: { message: ChatMessage }) {
  return (
    <ChatTurn
      role={message.role}
      content={message.content}
      timestamp={message.timestamp}
      renderKind="provider_reasoning"
      xmlKind={message.xmlKind}
    />
  );
}
