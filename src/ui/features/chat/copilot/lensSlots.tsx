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

// The lens composer (with the model picker) as the chat input. Slot: input —
// receives { onSubmitMessage, value, onChange }. ComposerInput MUST live inside the
// lens composer shell wrapper (its chrome row is laid out relative to it — without
// it the bar breaks); we replicate Composer.tsx's wrapper here. onSubmit routes the
// text to CopilotChat's send (the AG-UI turn), NOT the old chat port.
export function LensInput({
  onSubmitMessage,
}: {
  onSubmitMessage?: (value: string) => void;
}) {
  // UNCONTROLLED: let ComposerInput own its draft (its internal textarea state).
  // CopilotChat's value/onChange round-trip wasn't propagating, which froze typing.
  // We only need the text on submit, which onSubmit hands to CopilotChat's send.
  return (
    <div className="lens-composer-root u-min-w-0">
      <div className="lens-chat-bar-column lens-composer-column u-stack">
        <div className="lens-docked-composer lens-composer-shell u-stack u-relative">
          <ComposerInput
            onSubmit={(text) => onSubmitMessage?.(text)}
            placeholder="Message Lens…"
            autoFocus
          />
        </div>
      </div>
    </div>
  );
}
