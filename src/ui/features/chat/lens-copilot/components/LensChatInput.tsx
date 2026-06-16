import type { FormEvent, KeyboardEvent } from "react";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import { DEFAULT_LENS_CHAT_LABELS } from "./labels";
import { normalizeSubmittedText, shouldSubmitFromKey } from "./inputLogic";

export function LensChatInput({ viewModel }: { viewModel: LensChatViewModel }) {
  const disabled = viewModel.readonly || Boolean(viewModel.bootError);
  const submitForm = (form: HTMLFormElement) => {
    const data = new FormData(form);
    const text = normalizeSubmittedText(String(data.get("message") ?? ""));
    if (!text || disabled) return;
    form.reset();
    void viewModel.submitText(text);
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
  return (
    <form className="lens-copilot__input" onSubmit={submit}>
      <textarea
        name="message"
        aria-label={DEFAULT_LENS_CHAT_LABELS.placeholder}
        placeholder={viewModel.readonly ? "Read-only branch" : DEFAULT_LENS_CHAT_LABELS.placeholder}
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
    </form>
  );
}
