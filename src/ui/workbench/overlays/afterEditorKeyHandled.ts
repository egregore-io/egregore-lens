// Key precedence between window-wide capture listeners and Lens editors with
// the editor preview on (contract §6c R4).
//
// Such an editor marks its host with EDITOR_SCOPE_ATTRIBUTE. A capture-phase
// window listener that would act on a key (the floating chat's Escape) hands
// a key aimed inside that scope to afterEditorKeyHandled instead of acting at
// once: the editor (vim, Find, CodeMirror) sees the key first, and the action
// runs only if the editor left the key unconsumed. It then also consumes the
// key, so no later host listener (the Escape coordinator's takeover exit)
// acts on the same key as well.
//
// Without the marker (the preview off, or any other target) nothing changes.
export const EDITOR_SCOPE_ATTRIBUTE = "data-lens-editor-scope";

export function editorScopeOf(target: EventTarget | null): Element | null {
  return target instanceof Element ? target.closest(`[${EDITOR_SCOPE_ATTRIBUTE}]`) : null;
}

/**
 * For a key inside an editor scope: run `action` after the editor, if the
 * editor did not consume the key, and return true. Otherwise return false
 * (the caller keeps its existing behaviour).
 */
export function afterEditorKeyHandled(event: KeyboardEvent, action: () => void): boolean {
  const scope = editorScopeOf(event.target);
  if (!scope) return false;
  // A bubble listener on the scope element runs after the editor's own
  // handlers (inside it) and before any window listener.
  const afterEditor = (seen: Event) => {
    scope.removeEventListener("keydown", afterEditor);
    // A key the editor consumed, or one an input method is composing with,
    // is not the caller's to act on.
    if (seen !== event || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    action();
  };
  scope.addEventListener("keydown", afterEditor);
  // If the editor stopped the key on its way in (an IME composition), the
  // listener is never reached: drop it once this dispatch is over. Not a
  // microtask: for a real key press those run between listeners, before the
  // key reaches the editor.
  setTimeout(() => scope.removeEventListener("keydown", afterEditor), 0);
  return true;
}
