import { CopySign } from "@/ui/design/motion/CopyWords";
import { withoutLookedAt } from "@/lib/lookedAt";
import { useState, type ReactNode } from "react";
import { Image as ImageIcon, Paperclip } from "lucide-react";
import {
  parseNexusAttachmentRefs,
  stripNexusAttachmentBlock,
} from "@/ui/features/chat/attachments/NexusAttachmentBlock";
import {
  ChatMessageSegments,
  ChatQuoteNavigationContext,
  type ChatQuoteNavigation,
} from "@/ui/features/chat/quotes/ChatQuoteCards";
import { layoutQuotedMessage } from "@/ui/features/chat/quotes/chatQuotes";
import {
  AssistantMarkdown,
  type AssistantMarkdownComponents,
} from "@/ui/features/chat/rendering/xmlRenderers";
import { ReferenceBudget } from "../ReferenceBudget";
import { ReferenceScope, ReferenceText, useReferenceScope } from "../ReferenceLink";
import type { ReferenceScope as ReferenceScopeValue } from "../references";
import { decodePeekMessageText, peekMarkdownMode } from "./peekMessageContent";

/**
 * Peeks do not own a lane-bound transcript navigator; quotes inside a peek
 * render as non-navigating citations and never reveal rows in the host chat pane.
 */
const INERT_PEEK_QUOTE_NAVIGATION: ChatQuoteNavigation = {
  canReveal: () => false,
  reveal() {},
};

/**
 * Passive hover peeks never mount `<img src>` elements for untrusted Markdown
 * images (which would trigger automatic external or local fetches on hover).
 * Render a compact inert label chip instead, leaving full transcript Markdown
 * rendering untouched.
 */
const PEEK_MARKDOWN_COMPONENTS: AssistantMarkdownComponents = {
  img({ alt, title, src }) {
    const label =
      (typeof alt === "string" && alt.trim()) ||
      (typeof title === "string" && title.trim()) ||
      "Image";
    const srcText = typeof src === "string" ? src.trim() : "";
    return (
      <span
        className="lens-peek-attachment-chip"
        data-peek-inert-image="true"
        title={srcText ? `${label} (${srcText})` : label}
      >
        <ImageIcon className="lens-peek-attachment-icon" aria-hidden="true" />
        <span className="lens-peek-attachment-label">{label}</span>
      </span>
    );
  },
};

export interface PeekMessageBodyProps {
  content: string;
  scope?: ReferenceScopeValue | null;
  mine?: boolean;
  streaming?: boolean;
  compact?: boolean;
  showCopy?: boolean;
  whenLabel?: string;
  /** True when the message was already decoded at the bridge/card boundary. */
  alreadyDecoded?: boolean;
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
 * Renders an agent or channel peek message through the Lens message pipeline:
 * non-navigating quote citations, rich Markdown with `@agent` / `#channel` /
 * `T-###` / `D-###` / path chips, inert attachment labels parsed from message
 * copy (zero automatic local file/thumbnail reads on hover), and compact
 * copy/timestamp affordances.
 */
export function PeekMessageBody({
  content,
  scope,
  mine = false,
  streaming = false,
  compact = false,
  showCopy = false,
  whenLabel,
  alreadyDecoded = false,
}: PeekMessageBodyProps) {
  const [copied, setCopied] = useState(false);
  const decoded = alreadyDecoded ? content : decodePeekMessageText(content);
  if (!decoded || !decoded.trim()) return null;

  const attachmentRefs = parseNexusAttachmentRefs(decoded);
  const { segments } = layoutQuotedMessage(stripNexusAttachmentBlock(decoded));
  const texts = segments.filter((segment) => segment.kind === "text" && segment.text.trim()).length;
  const caret = streaming ? <span className="lens-agent-peek-caret" aria-hidden="true" /> : null;

  const handleCopy = () => {
    void navigator.clipboard?.writeText(withoutLookedAt(decoded)).then(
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
          <ChatQuoteNavigationContext.Provider value={INERT_PEEK_QUOTE_NAVIGATION}>
            <ChatMessageSegments
              segments={segments}
              renderText={(text, index) => {
                if (!text.trim()) return null;
                // The live caret follows the last stretch of the author's words.
                const last = index === texts - 1;
                return mine ? (
                  <div className="lens-peek-user-text lens-chat-segment-text">
                    <ReferenceText code text={text} />
                    {last ? caret : null}
                  </div>
                ) : (
                  <div
                    className="markdown-body lens-peek-markdown lens-chat-segment-text"
                    data-compact={compact ? "true" : undefined}
                  >
                    <AssistantMarkdown
                      content={text}
                      components={PEEK_MARKDOWN_COMPONENTS}
                      mode={peekMarkdownMode(streaming)}
                      parseIncompleteMarkdown={streaming}
                      htmlAsText
                    />
                    {last ? caret : null}
                  </div>
                );
              }}
            />
          </ChatQuoteNavigationContext.Provider>
          {texts === 0 ? caret : null}
          {attachmentRefs.length > 0 ? (
            <div className="lens-peek-attachments" role="list" aria-label="Attachments">
              {attachmentRefs.map((attachment, index) => (
                <span
                  key={`${attachment.label}:${index}`}
                  className="lens-peek-attachment-chip"
                  role="listitem"
                  title={attachment.label}
                >
                  <Paperclip className="lens-peek-attachment-icon" aria-hidden="true" />
                  <span className="lens-peek-attachment-label">{attachment.label}</span>
                </span>
              ))}
            </div>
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
                <CopySign copied={copied} />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </ScopedWrap>
  );
}
