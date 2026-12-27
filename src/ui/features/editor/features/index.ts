import type { Extension } from "@codemirror/state";
import { editorFindEnabled, editorMenuEnabled } from "./defaults";
import { findFeature } from "./find";
import { heldLineFeature } from "./heldLine";
import { lineCommentsFeature, type LineCommentOptions } from "./lineComments";
import { menuFeature } from "./menu";

export type EditorFeatureOptions = {
  /** Comments on line ranges from the line-number gutter (inert until enabled). */
  lineComments?: LineCommentOptions;
};

// The one place the editor's optional features are composed. Each feature is
// an editor-local module that supplies CodeMirror extensions (and, later, the
// commands a menu calls). Features never hold their own copy of the document,
// history, clipboard or save; those stay with the wrapper and CodeMirror.
// Listed before the default keymap so a feature's keys win (Escape closes
// Find before it would collapse a selection).
export function editorFeatures(options: EditorFeatureOptions = {}): Extension[] {
  return [
    heldLineFeature,
    ...(editorFindEnabled ? [findFeature()] : []),
    ...(editorMenuEnabled ? [menuFeature()] : []),
    ...(options.lineComments ? [lineCommentsFeature(options.lineComments)] : []),
  ];
}
