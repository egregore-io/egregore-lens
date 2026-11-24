// File-reader comments: the public door for a host that shows a file
// (margin marks, the panel beside the file, the per-file watch).
import type { FileCommentFocus } from "./fileComments";
import type { FileCommentMark } from "./useFileComments";

export { FileChangeLog, type FileChangeLogProps } from "./FileChangeLog";
export {
  CODE_LINE_REFUSALS,
  codeLineFocus,
  codeLineRefusal,
  codeLineThreads,
  syncedCodeLineFocus,
  type CodeLineThread,
} from "./codeLineComments";
export { FileCommentMarks, type FileCommentMarksProps } from "./FileCommentMarks";
export { forgetFileCommentChoices } from "./fileCommentChoices";
export { FileCommentPanel, type FileCommentPanelProps } from "./FileCommentPanel";
export { useFileComments, type FileCommentMark, type FileCommentsState } from "./useFileComments";
export {
  BLOCK_KIND_ATTRIBUTE,
  SOURCE_END_ATTRIBUTE,
  SOURCE_START_ATTRIBUTE,
  type FileCommentFocus,
  type SourceBlock,
} from "./fileComments";

/** What a file viewer needs to draw one file's comment margin. */
export type FileReaderComments = {
  path: string;
  marks: readonly FileCommentMark[];
  focus: FileCommentFocus | null;
  onFocus: (focus: FileCommentFocus) => void;
  readOnly?: boolean;
  /**
   * The viewer's refusal of new comments on exact lines now (what it shows
   * is not the saved file), null when it has none; the panel checks it
   * again when a comment is saved.
   */
  onSourceBlock?: (reason: string | null) => void;
};
