import type { FileReviewRuntime } from "../types/reviews";
import { invokeBackend } from "../transports/nativeBackend";

export const fileReview: FileReviewRuntime = {
  open: (path) => invokeBackend("comments.review_open", { path }),
  content: (path, version) =>
    invokeBackend("comments.review_content", { path, version }),
  note: (input) => invokeBackend("comments.review_note", { ...input }),
  edit: (input) => invokeBackend("comments.review_edit", input),
  sendEntry: (path, threadId) =>
    invokeBackend("comments.review_send_entry", { path, thread_id: threadId }),
  keep: (path, threadId, version) =>
    invokeBackend("comments.review_keep", {
      path,
      thread_id: threadId,
      version,
    }),
  remove: (path, threadId) =>
    invokeBackend("comments.review_remove", { path, thread_id: threadId }),
};
