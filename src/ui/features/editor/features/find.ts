import type { Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import {
  closeSearchPanel,
  findNext,
  findPrevious,
  openSearchPanel,
  search,
} from "@codemirror/search";

// Find and Replace for the Lens editor: CodeMirror's search panel, bound to
// the Find keys only. The panel hides its replace controls in a read-only
// editor, and replace commands refuse while read-only. Replacements are
// ordinary editor transactions, so they reach onChange, save and Undo like
// typing does.
//
// Deliberately not bound (they are not Find): Mod-d (select next
// occurrence), Mod-Shift-l (select all matches), Mod-Alt-g (go to line).
const findKeymap = [
  { key: "Mod-f", run: openSearchPanel, scope: "editor search-panel" },
  { key: "F3", run: findNext, shift: findPrevious, scope: "editor search-panel", preventDefault: true },
  { key: "Mod-g", run: findNext, shift: findPrevious, scope: "editor search-panel", preventDefault: true },
  { key: "Escape", run: closeSearchPanel, scope: "editor search-panel" },
];

const findTheme = EditorView.theme({
  ".cm-panels": {
    backgroundColor: "var(--lens-bg-secondary)",
    color: "var(--lens-text-secondary)",
  },
  ".cm-panels.cm-panels-top": {
    borderBottom: "var(--lens-border-width) solid var(--lens-border-subtle)",
  },
  ".cm-search": {
    padding: "var(--lens-space-2) var(--lens-space-3)",
    fontSize: "var(--lens-text-xs)",
  },
  ".cm-textfield": {
    backgroundColor: "var(--lens-bg-primary)",
    color: "var(--lens-text-primary)",
    border: "var(--lens-border-width) solid var(--lens-border-default)",
    borderRadius: "var(--lens-radius-xs)",
  },
  ".cm-textfield:focus": {
    outline: "var(--lens-border-width) solid var(--lens-border-focus)",
  },
  ".cm-button": {
    backgroundImage: "none",
    backgroundColor: "var(--lens-bg-tertiary)",
    color: "var(--lens-text-secondary)",
    border: "var(--lens-border-width) solid var(--lens-border-default)",
    borderRadius: "var(--lens-radius-xs)",
  },
  ".cm-searchMatch": {
    backgroundColor: "var(--lens-accent-faint)",
  },
  ".cm-searchMatch-selected": {
    outline: "var(--lens-border-width) solid var(--lens-border-focus)",
  },
});

export function findFeature(): Extension {
  return [search({ top: true }), keymap.of(findKeymap), findTheme];
}
