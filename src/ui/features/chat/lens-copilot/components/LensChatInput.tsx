import { useRef, type FormEvent, type KeyboardEvent } from "react";
import { Image as ImageIcon, Plus, X } from "lucide-react";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import { DEFAULT_LENS_CHAT_LABELS } from "./labels";
import { normalizeSubmittedText, shouldSubmitFromKey } from "./inputLogic";
import {
  MODEL_CANNOT_READ_IMAGES,
  SUPPORTED_IMAGE_ACCEPT,
  SUPPORTED_IMAGE_TOOLTIP,
  type ComposerImageAttachment,
  useImageAttachment,
  useImageAttachmentCapability,
} from "@/ui/features/chat/attachments/useImageAttachment";

export function LensChatInput({ viewModel }: { viewModel: LensChatViewModel }) {
  const disabled = viewModel.readonly || Boolean(viewModel.bootError);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modelAcceptsAttachments = useImageAttachmentCapability(viewModel.activeProvider);
  const canAttachImages = modelAcceptsAttachments === true;
  const {
    attachImageFile,
    attachmentError,
    attachments,
    clearAttachments,
    discardUnsupportedAttachments,
    handleDragOver,
    handleDrop,
    handlePaste,
    outgoingAttachments,
    removeAttachment,
  } = useImageAttachment({ canAttachImages });
  const submitForm = (form: HTMLFormElement) => {
    const data = new FormData(form);
    const text = normalizeSubmittedText(String(data.get("message") ?? ""));
    if (disabled) return;
    if (outgoingAttachments.length > 0 && !canAttachImages) {
      discardUnsupportedAttachments();
      return;
    }
    if (!text && outgoingAttachments.length === 0) return;
    form.reset();
    clearAttachments();
    void viewModel.submit({
      text,
      mode: viewModel.mode ?? "stream",
      ...(outgoingAttachments.length > 0
        ? { attachments: outgoingAttachments }
        : {}),
    });
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitForm(event.currentTarget);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!shouldSubmitFromKey({
      key: event.key,
      shiftKey: event.shiftKey,
      isComposing: event.nativeEvent.isComposing,
      defaultPrevented: event.defaultPrevented,
    })) {
      return;
    }
    event.preventDefault();
    submitForm(event.currentTarget.form!);
  };
  const attachmentTitle =
    modelAcceptsAttachments === false
      ? MODEL_CANNOT_READ_IMAGES
      : modelAcceptsAttachments === null
        ? "Attachment support unknown"
        : SUPPORTED_IMAGE_TOOLTIP;
  return (
    <form
      aria-label="Copilot chat input"
      className="lens-copilot__input"
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      onPaste={handlePaste}
      onSubmit={submit}
    >
      <input
        ref={fileInputRef}
        aria-label="Choose image attachment"
        accept={SUPPORTED_IMAGE_ACCEPT}
        className="lens-copilot__file-input"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0] ?? null;
          event.currentTarget.value = "";
          void attachImageFile(file);
        }}
        type="file"
      />
      {viewModel.customAddOns?.some((addOn) => addOn.capability.available) ? (
        <div className="lens-copilot__accessories">
          {(viewModel.customAddOns ?? [])
            .filter((addOn) => addOn.capability.available)
            .map((addOn) => (
              <span
                key={addOn.id}
                className="lens-copilot__accessory-chip"
                data-addon={addOn.id}
              >
                {addOn.label}
              </span>
            ))}
        </div>
      ) : null}
      <button
        aria-label="Add content"
        className="lens-copilot__attach"
        onClick={() => fileInputRef.current?.click()}
        title={attachmentTitle}
        type="button"
      >
        <Plus size={16} />
      </button>
      <textarea
        name="message"
        aria-label={DEFAULT_LENS_CHAT_LABELS.placeholder}
        placeholder={
          viewModel.readonly
            ? "Read-only branch"
            : viewModel.placeholder ?? DEFAULT_LENS_CHAT_LABELS.placeholder
        }
        disabled={disabled}
        defaultValue={viewModel.draft}
        onKeyDown={onKeyDown}
      />
      <button
        type={viewModel.inFlight ? "button" : "submit"}
        onClick={viewModel.inFlight ? () => void viewModel.stop() : undefined}
      >
        {viewModel.inFlight ? DEFAULT_LENS_CHAT_LABELS.stop : DEFAULT_LENS_CHAT_LABELS.send}
      </button>
      {attachments.length > 0 ? (
        <CopilotAttachmentPreview
          attachments={attachments}
          onRemove={removeAttachment}
        />
      ) : null}
      {attachmentError ? (
        <div className="lens-copilot__attachment-error" role="alert">
          {attachmentError}
        </div>
      ) : null}
    </form>
  );
}

function CopilotAttachmentPreview({
  attachments,
  onRemove,
}: {
  attachments: ComposerImageAttachment[];
  onRemove: (id: string) => void;
}) {
  return (
    <div className="lens-copilot__attachments" aria-label="Attached images">
      {attachments.map((attachment) => (
        <span className="lens-copilot__attachment-chip" key={attachment.id}>
          {attachment.previewUrl ? (
            <img
              alt=""
              className="lens-copilot__attachment-thumb"
              src={attachment.previewUrl}
            />
          ) : (
            <ImageIcon size={14} />
          )}
          <span>{attachment.label ?? attachment.path}</span>
          <button
            aria-label={`Remove ${attachment.label ?? attachment.path}`}
            onClick={() => onRemove(attachment.id)}
            title="Remove attachment"
            type="button"
          >
            <X size={14} />
          </button>
        </span>
      ))}
    </div>
  );
}
