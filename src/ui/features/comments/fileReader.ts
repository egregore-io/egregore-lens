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
  movedPlacement,
  syncedCodeLineFocus,
  type CodeLineThread,
} from "./codeLineComments";
export { FileCommentMarks, type FileCommentMarksProps } from "./FileCommentMarks";
export { FileCommentPanel, FileNotesRail, placeGone, type FileCommentPanelProps } from "./FileCommentPanel";
export { FileOwnerChip, FileOwnerMenuContent, type FileOwnerChipProps, type FileOwnerMenuContentProps } from "./FileOwnerChip";
export { FileOwnershipBar, type FileOwnershipBarProps } from "./FileOwnershipBar";
export {
  AUTO_PICK_OWNER_ENABLED,
  formatOwnerDisplay,
  HUMAN_OWNER_DEFAULT,
  matchAutoPickCandidateStrict,
  resolveAutoPickTarget,
  resolveOwnerTarget,
  useFileOwnership,
  fileOwnerForTarget,
  type FileLastWriterHint,
  type FileOwnerAutoPickCandidate,
  type FileLastSend,
  type FileOwnershipController,
} from "./useFileOwnership";
export {
  isWaitingFileComment,
  sendFileComments,
  unsentFileComments,
  type FileCommentSendResult,
  type UnsentFileComment,
} from "./sendFileComments";
export { EarlierFileComments } from "./EarlierFileComments";
export { useResolvedFold } from "./ResolvedFold";
export { canSend } from "./sendComment";
export { WaitingElsewhere } from "./FileCommentsColumn";
export { useWaitingElsewhere } from "./useWaitingElsewhere";
export { CommentPanelStateProvider } from "./commentPanelState";
export { placeScope, useUnfinishedComments, type UnfinishedComment } from "./unfinishedComments";
export { useFileComments, type FileCommentMark, type FileCommentsState } from "./useFileComments";
export {
  detachedListItem,
  BLOCK_KIND_ATTRIBUTE,
  SOURCE_END_ATTRIBUTE,
  SOURCE_START_ATTRIBUTE,
  wholeFilePlace,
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
