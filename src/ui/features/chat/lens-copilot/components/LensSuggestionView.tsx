import type { LensChatViewModel } from "../adapters/chatContractAdapter";

export function LensSuggestionView({
  viewModel,
}: {
  viewModel: LensChatViewModel;
}) {
  if (
    viewModel.inFlight ||
    viewModel.readonly ||
    viewModel.bootError ||
    viewModel.suggestions.length === 0
  ) {
    return null;
  }
  return (
    <div className="lens-copilot__suggestions" aria-label="Suggestions">
      {viewModel.suggestions.map((suggestion) => (
        <button
          key={suggestion.id}
          type="button"
          className="lens-copilot__suggestion"
          onClick={() => void viewModel.submitText(suggestion.text)}
        >
          {suggestion.title}
        </button>
      ))}
    </div>
  );
}
