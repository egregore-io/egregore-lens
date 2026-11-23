import type { Extension } from "@codemirror/state";
import { editorFindEnabled, editorMenuEnabled } from "./defaults";
import { findFeature } from "./find";
import { menuFeature } from "./menu";

// The one place the editor's optional features are composed. Each feature is
// an editor-local module that supplies CodeMirror extensions (and, later, the
// commands a menu calls). Features never hold their own copy of the document,
// history, clipboard or save; those stay with the wrapper and CodeMirror.
// Listed before the default keymap so a feature's keys win (Escape closes
// Find before it would collapse a selection).
export function editorFeatures(): Extension[] {
  return [...(editorFindEnabled ? [findFeature()] : []), ...(editorMenuEnabled ? [menuFeature()] : [])];
}
