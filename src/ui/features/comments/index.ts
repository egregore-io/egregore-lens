export { CommentThreads, type CommentThreadsProps } from "./CommentThreads";
export { ReadOnlyCommentThreads, type ReadOnlyCommentThread } from "./ReadOnlyCommentThreads";
export { NOT_SENT_MARKER } from "./commentFormat";
// The public subject type, so hosts can name what they pass without
// reaching into the port module.
export type { CommentRange, CommentSubjectInput } from "@/ports/comments/CommentsPort";
