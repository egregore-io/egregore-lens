import { ChatMessageItem } from "../rows/ChatMessageItem";
import { ChevronRight } from "lucide-react";
import {
  AssistantMarkdown,
  InternalThoughtTurn,
  XmlishFoldedContent,
  decodeXmlEntities,
  parseIntrospectiveThought,
} from "./xmlRenderers";

export function WorkerContextCopyTurn({
  content,
  layoutWidth,
  role,
}: {
  content: string;
  layoutWidth?: number;
  role: string;
}) {
  const isUser = role === "user";
  return (
    <ChatMessageItem
      layout={isUser ? "bubble-end" : "bubble-start"}
      className="lens-chat-turn lens-render-turn"
    >
      <div className="lens-render-worker-bubble">
        <div className="lens-render-worker-head u-row u-gap-2">
          <span>Worker context</span>
          <span className="lens-render-worker-role">{role}</span>
        </div>
        <div className="markdown-body u-min-w-0 lens-render-md">
          <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
        </div>
      </div>
    </ChatMessageItem>
  );
}

export function OverseerIngressTurn({
  layoutWidth,
  thoughts,
}: {
  layoutWidth?: number;
  thoughts: string[];
}) {
  const visibleThoughts = thoughts.length > 0 ? thoughts : ["<introspective-thoughts />"];
  return (
    <ChatMessageItem
      layout="bubble-end"
      className="lens-chat-turn lens-chat-turn-overseer-ingress lens-render-turn"
    >
      <div className="lens-render-ingress-bubble">
        <div className="lens-render-ingress-title">
          User message into Overseer context
        </div>
        <div className="lens-render-ingress-body">
          {visibleThoughts.map((thought, index) => (
            <details
              key={`${index}:${thought.slice(0, 48)}`}
              className="lens-render-ingress-fold"
              open
            >
              <summary className="lens-render-fold-summary">
                <ChevronRight className="lens-render-fold-chevron" />
                <span>
                  {visibleThoughts.length > 1
                    ? `Introspective thoughts ${index + 1}`
                    : "Introspective thoughts"}
                </span>
                <span className="lens-render-fold-meta">
                  {thought.length.toLocaleString()} chars
                </span>
              </summary>
              <div className="lens-render-ingress-content">
                <XmlishFoldedContent
                  content={thought}
                  layoutWidth={layoutWidth}
                  tone="sky"
                />
              </div>
            </details>
          ))}
        </div>
      </div>
    </ChatMessageItem>
  );
}

export function OverseerIngressXmlTurn({
  content,
  layoutWidth,
}: {
  content: string;
  layoutWidth?: number;
}) {
  return (
    <OverseerIngressTurn
      layoutWidth={layoutWidth}
      thoughts={[decodeXmlEntities(content.trim())]}
    />
  );
}

export function PeerThoughtXmlTurn({
  content,
  layoutWidth,
}: {
  content: string;
  layoutWidth?: number;
}) {
  const parsed = parseIntrospectiveThought(content);
  if (!parsed) {
    return null;
  }
  return (
    <InternalThoughtTurn
      collapsedCount={parsed.collapsedCount}
      collapseThoughtBodies
      layoutWidth={layoutWidth}
      thoughts={parsed.thoughts}
      notice={parsed.notice}
      title="Overseer thought"
      tagName="introspective-thoughts"
    />
  );
}
