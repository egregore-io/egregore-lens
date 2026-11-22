import type { EditorState } from "@codemirror/state";

// 1-based line and 1-based UTF-16 column of the main selection head.
export function lensCursorPosition(state: EditorState): { line: number; column: number } {
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  return {
    line: line.number,
    column: head - line.from + 1,
  };
}
