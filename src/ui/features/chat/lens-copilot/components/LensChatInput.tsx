import type { FormEvent } from "react";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import { DEFAULT_LENS_CHAT_LABELS } from "./labels";

export function LensChatInput({ viewModel }: { viewModel: LensChatViewModel }) {
  const disabled = viewModel.readonly || Boolean(viewModel.bootError);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const text = String(data.get("message") ?? "").trim();
    if (!text || disabled) return;
    form.reset();
    void viewModel.submitText(text);
  };
  return (
    <form className="lens-copilot__input" onSubmit={submit}>
      <textarea
        name="message"
        aria-label={DEFAULT_LENS_CHAT_LABELS.placeholder}
        placeholder={viewModel.readonly ? "Read-only branch" : DEFAULT_LENS_CHAT_LABELS.placeholder}
        disabled={disabled}
        defaultValue={viewModel.draft}
      />
      <button type={viewModel.inFlight ? "button" : "submit"} onClick={viewModel.inFlight ? () => void viewModel.stop() : undefined}>
        {viewModel.inFlight ? DEFAULT_LENS_CHAT_LABELS.stop : DEFAULT_LENS_CHAT_LABELS.send}
      </button>
    </form>
  );
}
