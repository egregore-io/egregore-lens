import { useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import {
  NexusAttachmentCards,
  parseNexusAttachmentRefs,
  stripNexusAttachmentBlock,
} from "@/ui/features/chat/attachments/NexusAttachmentBlock";
import { ChatMessageQuotes } from "@/ui/features/chat/quotes/ChatQuoteCards";
import { parseQuotedMessage } from "@/ui/features/chat/quotes/chatQuotes";
import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import { ReferenceBudget } from "../ReferenceBudget";
import { ReferenceScope, ReferenceText, useReferenceScope } from "../ReferenceLink";
import type { ReferenceScope as ReferenceScopeValue } from "../references";
import { decodePeekMessageText, peekMarkdownMode } from "./peekMessageContent";

export interface PeekMessageBodyProps {
  content: string;
  scope?: ReferenceScopeValue | null;
  mine?: boolean;
  streaming?: boolean;
  compact?: boolean;
  showCopy?: boolean;
  whenLabel?: string;
}

function ScopedWrap({
  scope,
  children,
}: {
  scope?: ReferenceScopeValue | null;
  children: ReactNode;
}) {
  const ambient = useReferenceScope();
  const effective = scope ?? ambient;
  if (!effective || effective === ambient) return <>{children}</>;
  return <ReferenceScope value={effective}>{children}</ReferenceScope>;
}

/**
 * Renders an agent or channel peek message through the real Lens message pipeline:
 * quote cards, rich Markdown with `@agent` / `#channel` / `T-###` / `D-###` / path chips,
 * Nexus attachment cards, and compact copy/timestamp affordances.
 */
export function PeekMessageBody({
  content,
  scope,
  mine = false,
  streaming = false,
  compact = false,
  showCopy = false,
  whenLabel,
}: PeekMessageBodyProps) {
  const [copied, setCopied] = useState(false);
  const decoded = decodePeekMessageText(content);
  if (!decoded) return null;

  const attachmentRefs = parseNexusAttachmentRefs(decoded);
  const { quotes, body: visibleContent } = parseQuotedMessage(
    stripNexusAttachmentBlock(decoded),
  );
  const trimmedVisible = visibleContent.trim();

  const handleCopy = () => {
    void navigator.clipboard?.writeText(decoded).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      },
      () => undefined,
    );
  };

  return (
    <ScopedWrap scope={scope}>
      <div
        className="lens-peek-rich-body"
        data-compact={compact ? "true" : undefined}
        data-mine={mine ? "true" : undefined}
      >
        <ReferenceBudget>
          {quotes.length > 0 ? <ChatMessageQuotes quotes={quotes} /> : null}
          {trimmedVisible ? (
            mine ? (
              <div className="lens-peek-user-text">
                <ReferenceText code text={visibleContent} />
                {streaming ? <span className="lens-agent-peek-caret" aria-hidden="true" /> : null}
              </div>
            ) : (
              <div
                className="markdown-body lens-peek-markdown"
                data-compact={compact ? "true" : undefined}
              >
                <AssistantMarkdown
                  content={visibleContent}
                  mode={peekMarkdownMode(streaming)}
                  parseIncompleteMarkdown={streaming}
                  htmlAsText
                />
                {streaming ? <span className="lens-agent-peek-caret" aria-hidden="true" /> : null}
              </div>
            )
          ) : streaming ? (
            <span className="lens-agent-peek-caret" aria-hidden="true" />
          ) : null}
          {attachmentRefs.length > 0 ? (
            <NexusAttachmentCards attachments={attachmentRefs} />
          ) : null}
        </ReferenceBudget>
        {(showCopy || whenLabel) ? (
          <div className="lens-peek-msg-meta">
            {whenLabel ? <time className="lens-peek-msg-time">{whenLabel}</time> : null}
            {showCopy ? (
              <button
                type="button"
                className="lens-peek-msg-copy"
                aria-label={copied ? "Copied message" : "Copy message"}
                title={copied ? "Copied" : "Copy message"}
                onClick={handleCopy}
              >
                {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </ScopedWrap>
  );
}
