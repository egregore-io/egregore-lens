import { AssistantMarkdown } from "../rendering/xmlRenderers";
import { ComposerInput } from "../composer/ComposerInput";
import "../rendering/rendering.css";
import "../rows/rows.css";
import "../composer/composer.css";

// Lens components grafted onto CopilotChat's slots (bring-your-own-components):
// CopilotKit drives the engine; these restore the lens look.

// Assistant content via lens markdown (.markdown-body + .lens-render-md). Slot:
// messageView.assistantMessage.markdownRenderer — receives { content }.
export function LensMarkdownRenderer({ content }: { content?: string }) {
  return (
    <div className="markdown-body lens-render-md">
      <AssistantMarkdown content={content ?? ""} />
    </div>
  );
}

// User turn in the lens bubble. Slot: messageView.userMessage — receives { message }.
export function LensUserMessage({ message }: { message?: { content?: unknown } }) {
  const raw = message?.content;
  const text =
    typeof raw === "string" ? raw : raw == null ? "" : JSON.stringify(raw);
  return (
    <div className="lens-chat-turn lens-chat-turn-user">
      <div className="lens-chat-user-bubble">{text}</div>
    </div>
  );
}

// The lens composer as the chat input. Slot: input — receives { onSubmitMessage,
// value, onChange }. ComposerInput's onSubmit routes the text to CopilotChat's send.
export function LensInput({
  onSubmitMessage,
  value,
  onChange,
}: {
  onSubmitMessage?: (value: string) => void;
  value?: string;
  onChange?: (value: string) => void;
}) {
  return (
    <ComposerInput
      value={value}
      onChange={onChange}
      onSubmit={(text) => onSubmitMessage?.(text)}
      placeholder="Message Lens…"
    />
  );
}
