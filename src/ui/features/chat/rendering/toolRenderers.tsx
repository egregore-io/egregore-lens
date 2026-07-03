import { ChatMessageItem } from "../rows/ChatMessageItem";
import { AssistantMarkdown } from "./xmlRenderers";

export function UnknownXmlTurn({
  content,
  layoutWidth,
}: {
  content: string;
  layoutWidth?: number;
}) {
  return (
    <ChatMessageItem
      layout="center"
      className="lens-chat-turn lens-chat-turn-unknown-xml lens-render-turn"
    >
      <div className="lens-render-unknown-bubble">
        <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
      </div>
    </ChatMessageItem>
  );
}
