import { AssistantMarkdown } from "./xmlRenderers";

export function UnknownXmlTurn({
  content,
  layoutWidth,
}: {
  content: string;
  layoutWidth?: number;
}) {
  return (
    <div
      className="lens-chat-turn lens-chat-turn-unknown-xml lens-render-turn"
      data-align="center"
    >
      <div className="lens-render-unknown-bubble">
        <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
      </div>
    </div>
  );
}
