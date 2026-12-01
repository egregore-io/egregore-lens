import type { KeyboardEvent } from "react";

export type ComposerImeKeyEvent = {
  keyCode?: number;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
};

export type ComposerSubmitKeyEvent = ComposerImeKeyEvent &
  Pick<
    KeyboardEvent<HTMLElement>,
    "key" | "shiftKey" | "ctrlKey" | "metaKey"
  >;

/**
 * True while an IME composition session is active on a key event.
 * Checks both `nativeEvent.isComposing` and legacy `keyCode === 229`
 * (reported by WebKit and some IMEs even when `isComposing` is false).
 */
export function isImeComposing(event: ComposerImeKeyEvent): boolean {
  return (
    Boolean(event.nativeEvent?.isComposing) ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229
  );
}

export type ComposerSubmitMode = "enter" | "mod-enter";

/**
 * True when a keydown event should submit a composer input:
 * - `"enter"`: Enter without Shift, outside IME composition.
 * - `"mod-enter"`: Ctrl+Enter or Cmd+Enter, outside IME composition.
 */
export function shouldSubmitComposerKey(
  event: ComposerSubmitKeyEvent,
  mode: ComposerSubmitMode = "enter",
): boolean {
  if (isImeComposing(event)) return false;
  if (event.key !== "Enter") return false;
  if (mode === "mod-enter") {
    return event.ctrlKey || event.metaKey;
  }
  return !event.shiftKey;
}
