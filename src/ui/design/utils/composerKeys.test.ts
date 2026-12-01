import { describe, expect, it } from "vitest";
import { isImeComposing, shouldSubmitComposerKey } from "./composerKeys";

function keyEvent(
  overrides: Partial<{
    key: string;
    shiftKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    keyCode: number;
    isComposing: boolean;
    nativeKeyCode: number;
  }> = {},
) {
  return {
    key: overrides.key ?? "Enter",
    shiftKey: overrides.shiftKey ?? false,
    ctrlKey: overrides.ctrlKey ?? false,
    metaKey: overrides.metaKey ?? false,
    keyCode: overrides.keyCode ?? 13,
    nativeEvent: {
      isComposing: overrides.isComposing ?? false,
      keyCode: overrides.nativeKeyCode ?? overrides.keyCode ?? 13,
    },
  };
}

describe("composerKeys", () => {
  describe("isImeComposing", () => {
    it("returns true when nativeEvent.isComposing is true", () => {
      expect(isImeComposing(keyEvent({ isComposing: true }))).toBe(true);
    });

    it("returns true for legacy keyCode 229 even when isComposing is false", () => {
      expect(isImeComposing(keyEvent({ keyCode: 229, isComposing: false }))).toBe(true);
      expect(
        isImeComposing({ keyCode: 0, nativeEvent: { isComposing: false, keyCode: 229 } }),
      ).toBe(true);
    });

    it("returns false for normal non-composing key events", () => {
      expect(isImeComposing(keyEvent())).toBe(false);
      expect(isImeComposing({})).toBe(false);
    });
  });

  describe("shouldSubmitComposerKey", () => {
    it("matches unmodified Enter in enter mode and blocks Shift+Enter and IME", () => {
      expect(shouldSubmitComposerKey(keyEvent(), "enter")).toBe(true);
      expect(shouldSubmitComposerKey(keyEvent({ shiftKey: true }), "enter")).toBe(false);
      expect(shouldSubmitComposerKey(keyEvent({ isComposing: true }), "enter")).toBe(false);
      expect(shouldSubmitComposerKey(keyEvent({ keyCode: 229 }), "enter")).toBe(false);
      expect(shouldSubmitComposerKey(keyEvent({ key: "a" }), "enter")).toBe(false);
    });

    it("matches Ctrl+Enter and Cmd+Enter in mod-enter mode and blocks plain Enter and IME", () => {
      expect(shouldSubmitComposerKey(keyEvent({ ctrlKey: true }), "mod-enter")).toBe(true);
      expect(shouldSubmitComposerKey(keyEvent({ metaKey: true }), "mod-enter")).toBe(true);
      expect(shouldSubmitComposerKey(keyEvent(), "mod-enter")).toBe(false);
      expect(
        shouldSubmitComposerKey(keyEvent({ ctrlKey: true, isComposing: true }), "mod-enter"),
      ).toBe(false);
      expect(
        shouldSubmitComposerKey(keyEvent({ metaKey: true, keyCode: 229 }), "mod-enter"),
      ).toBe(false);
    });
  });
});
