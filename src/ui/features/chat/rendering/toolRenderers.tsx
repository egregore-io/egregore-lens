import { ChatMessageItem } from "../rows/ChatMessageItem";
import type { SpecialChatRowRendererProps } from "./chatRenderTypes";

export function UnknownXmlTurn({ content, metadata }: SpecialChatRowRendererProps) {
  return (
    <ChatMessageItem layout="center" className="lens-chat-turn lens-chat-turn-unknown-xml lens-render-turn">
      <details className="lens-chat-event-more">
        <summary>{typeof metadata?.noteLabel === "string" ? metadata.noteLabel : "Program note"}</summary>
        <div style={{ whiteSpace: "pre-wrap" }}>{content}</div>
        {typeof metadata?.sourceText === "string" && <details>
          <summary>Show original</summary><pre className="lens-chat-raw">{metadata.sourceText}</pre>
        </details>}
      </details>
    </ChatMessageItem>
  );
}
