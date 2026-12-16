export { TaskDiscussionMark, TaskDiscussionSummaries, useTaskDiscussionSummaryMap, useTaskDiscussionUnread } from "./TaskDiscussionMark";
export { CommentThreads, type CommentThreadsProps } from "./CommentThreads";
export { DecisionDiscussion, type DecisionDiscussionProps } from "./DecisionDiscussion";
export {
  useDecisionNoteSender,
  type DecisionNoteSender,
  type DecisionNoteSenderInput,
  type DecisionNoteSendResult,
} from "./useDecisionNoteSender";
export { ReadOnlyCommentThreads, type ReadOnlyCommentThread } from "./ReadOnlyCommentThreads";
export { NOT_SENT_MARKER } from "./commentFormat";
export { useDecisionOutcomeSender } from "./useDecisionOutcomeSender";
// The public subject type, so hosts can name what they pass without
// reaching into the port module.
export type { CommentRange, CommentSubjectInput } from "@/ports/comments/CommentsPort";
// Where comments can be sent: the host builds it (C40 "Sending to an agent").
export type {
  CommentDelivery,
  CommentDeliveryOutcome,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
// The file-reader comment parts, for Nerve Center page comments (iteration 6,
// lane A4): extensions reach them only through the host's one comments door.
export {
  canSend,
  FileChangeLog,
  FileCommentPanel,
  FileOwnerChip,
  FileOwnershipBar,
  formatOwnerDisplay,
  HUMAN_OWNER_DEFAULT,
  resolveOwnerTarget,
  useFileComments,
  useFileOwnership,
  type FileCommentFocus,
  type FileCommentMark,
  type FileCommentsState,
  type FileOwnershipController,
  type SourceBlock,
} from "./fileReader";
export { sendComment, resolveCommentRecipients, allTargetsOf } from "./sendComment";
export { blockForLine, blockPlacement, selectionPlacement, sourceLines, threadInBlock } from "./fileComments";
export { documentNoteMentionsFor } from "./DocumentNote";
export { useCommentVoice } from "./commentVoice";
export { CommentRecipientPicker, type CommentRecipientPickerProps } from "./CommentRecipientPicker";
export { useCommentMentions, type CommentMentionControl } from "./CommentMentions";
export { mentionTargetsOf } from "./recipientDecision";
export { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
