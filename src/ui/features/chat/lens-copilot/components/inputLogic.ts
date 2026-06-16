export type KeySubmitInput = {
  key: string;
  shiftKey: boolean;
  isComposing: boolean;
  defaultPrevented: boolean;
};

export function shouldSubmitFromKey(input: KeySubmitInput): boolean {
  return (
    input.key === "Enter" &&
    !input.shiftKey &&
    !input.isComposing &&
    !input.defaultPrevented
  );
}

export function normalizeSubmittedText(text: string): string {
  return text.trim();
}
