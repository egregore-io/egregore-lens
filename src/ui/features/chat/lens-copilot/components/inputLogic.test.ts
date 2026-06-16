import { describe, expect, it } from "vitest";
import { shouldSubmitFromKey, normalizeSubmittedText } from "./inputLogic";

describe("inputLogic", () => {
  it("submits on Enter without Shift or IME composition", () => {
    expect(shouldSubmitFromKey({
      key: "Enter",
      shiftKey: false,
      isComposing: false,
      defaultPrevented: false,
    })).toBe(true);
  });

  it("does not submit on Shift+Enter, composition, or prevented events", () => {
    expect(shouldSubmitFromKey({ key: "Enter", shiftKey: true, isComposing: false, defaultPrevented: false })).toBe(false);
    expect(shouldSubmitFromKey({ key: "Enter", shiftKey: false, isComposing: true, defaultPrevented: false })).toBe(false);
    expect(shouldSubmitFromKey({ key: "Enter", shiftKey: false, isComposing: false, defaultPrevented: true })).toBe(false);
  });

  it("normalizes submitted text by trimming outer whitespace", () => {
    expect(normalizeSubmittedText("  hello\n")).toBe("hello");
  });
});
