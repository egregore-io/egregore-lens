import type { FileReviewRuntime } from "../types/reviews";
import { invokeBackend } from "../transports/nativeBackend";

export const fileReview: FileReviewRuntime = {
  open: (path) => invokeBackend("comments.review_open", { path }),
  run: (path) => invokeBackend("comments.design_run_read", { path }),
  runScope: (input) => invokeBackend("comments.design_run_scope", { ...input }),
  branchRun: (input) =>
    invokeBackend("comments.design_run_branch", {
      path: input.path,
      from_revision: input.fromRevision,
      name: input.name,
      expected_generation: input.expectedGeneration,
    }),
  content: (path, version) =>
    invokeBackend("comments.review_content", { path, version }),
  note: (input) => invokeBackend("comments.review_note", { ...input }),
  edit: (input) => invokeBackend("comments.review_edit", input),
  sendEntry: (path, threadId, version, entryId) =>
    invokeBackend("comments.review_send_entry", {
      path,
      thread_id: threadId,
      ...(version !== undefined ? { version } : {}),
      ...(entryId !== undefined ? { entry_id: entryId } : {}),
    }),
  keep: (path, threadId, version) =>
    invokeBackend("comments.review_keep", {
      path,
      thread_id: threadId,
      version,
    }),
  remove: (path, threadId) =>
    invokeBackend("comments.review_remove", { path, thread_id: threadId }),
  recordSave: (input) =>
    invokeBackend("comments.review_record_save", {
      path: input.path,
      ...(input.author !== undefined ? { author: input.author } : {}),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      ...(input.mergeWindowSec !== undefined
        ? { merge_window_sec: input.mergeWindowSec }
        : {}),
      ...(input.expectedSha256 !== undefined
        ? { expected_sha256: input.expectedSha256 }
        : {}),
      ...(input.acceptedSuggestionIds !== undefined
        ? { accepted_suggestion_ids: input.acceptedSuggestionIds }
        : {}),
      ...(input.markRebinds !== undefined && input.markRebinds.length > 0
        ? {
            mark_rebinds: input.markRebinds.map((item) => ({
              thread_id: item.threadId,
              page: item.page,
              key: item.key,
            })),
          }
        : {}),
    }),
  suggestionCreate: (input) =>
    invokeBackend("comments.review_suggestion_create", {
      path: input.path,
      ...(input.threadId !== undefined ? { thread_id: input.threadId } : {}),
      author: input.author,
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      kind: input.kind,
      page: input.page,
      ...(input.rect !== undefined ? { rect: input.rect } : {}),
      ...(input.beforeText !== undefined
        ? { before_text: input.beforeText }
        : {}),
      ...(input.afterText !== undefined
        ? { after_text: input.afterText }
        : {}),
      ...(input.anchorKey !== undefined
        ? { anchor_key: input.anchorKey }
        : {}),
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
      ...(input.baseHash !== undefined ? { base_hash: input.baseHash } : {}),
    }),
  suggestionSetStatus: (input) =>
    invokeBackend("comments.review_suggestion_set_status", {
      path: input.path,
      suggestion_id: input.suggestionId,
      status: input.status,
    }),
  restoreVersion: (path, version) =>
    invokeBackend("comments.review_restore_version", { path, version }),
};
