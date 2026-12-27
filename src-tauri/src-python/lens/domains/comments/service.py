"""Comments domain command service (core comment threads)."""
from __future__ import annotations

from typing import TYPE_CHECKING

from lens.domains.comments.summary_types import DecisionDiscussionSummaries, TaskDiscussionSummaries
from lens.runtime.command import CommandService, register_command
from lens.schemas.reviews import (
    DesignRunBranchArgs, DesignRunRead, DesignRunReadArgs, DesignRunScope, DesignRunScopeArgs,
    ReviewContent, ReviewContentArgs, ReviewEditArgs, ReviewFile, ReviewKeepArgs,
    ReviewNoteArgs, ReviewOpenArgs, ReviewRecordSaveArgs, ReviewRemoveArgs,
    ReviewRestoreVersion, ReviewSendEntryArgs, ReviewSuggestionCreateArgs,
    ReviewSuggestionSetStatusArgs,
)
from lens.schemas import (
    CommentAgentReplyArgs,
    CommentDecisionSummariesArgs,
    CommentEntriesListArgs,
    CommentEntriesListResult,
    CommentEntry,
    CommentEntryAddressArgs,
    CommentEntryAddressResult,
    CommentEntryAppendArgs,
    CommentFileChangesListArgs,
    CommentFileChangesListResult,
    CommentFileObserveArgs,
    CommentFileObserveResult,
    CommentFileOwnerGetArgs,
    CommentFileOwnerResult,
    CommentFileOwnerSetArgs,
    CommentFileUnsentListArgs,
    CommentFileUnsentListResult,
    CommentLatestEntry,
    CommentReceipt,
    CommentReceiptArgs,
    CommentRecipientAddArgs,
    CommentRecipientRemoveArgs,
    CommentRecipientsListArgs,
    CommentRecipientsListResult,
    CommentReplyStatus,
    CommentTaskSummariesArgs,
    CommentThread,
    CommentThreadOpenArgs,
    CommentThreadRecipient,
    CommentThreadResolveArgs,
    CommentThreadResolveResult,
    CommentThreadsListArgs,
    CommentThreadsListResult,
    CommentThreadStateArgs,
)

if TYPE_CHECKING:
    from pytauri import AppHandle


class CommentsService(CommandService):
    """Typed-subject comment threads. No verb edits or deletes a comment or
    writes a relayed comment. ``entry_address`` records who a saved comment
    was sent to and returns each one's message; ``receipt_record`` records
    Nexus's answer. ``agent_reply`` preserves the local script's explicit
    agent attribution and lifecycle rules through this host-owned door."""

    name = "comments"

    @register_command
    async def agent_reply(self, body: CommentAgentReplyArgs, app_handle: "AppHandle") -> CommentEntry:
        """wire: comments.agent_reply"""
        from lens.domains.comments.cli_reply import agent_reply_impl
        return await agent_reply_impl(body, app_handle)

    @register_command
    async def thread_resolve(
        self, body: CommentThreadResolveArgs, app_handle: "AppHandle",
    ) -> CommentThreadResolveResult:
        """wire: comments.thread_resolve"""
        from lens.domains.comments.threads import comment_thread_resolve_impl
        return await comment_thread_resolve_impl(body, app_handle)

    @register_command
    async def latest_entry_id(self, app_handle: "AppHandle") -> CommentLatestEntry:
        """wire: comments.latest_entry_id"""
        from lens.domains.comments.threads import latest_entry_id
        return CommentLatestEntry(id=latest_entry_id())

    @register_command
    async def reply_status(self, app_handle: "AppHandle") -> CommentReplyStatus:
        """wire: comments.reply_status"""
        from lens.domains.comments.reply_ingress import reply_status
        return reply_status()

    @register_command
    async def task_summaries(self, body: CommentTaskSummariesArgs, app_handle: "AppHandle") -> TaskDiscussionSummaries:
        """wire: comments.task_summaries"""
        from lens.domains.comments.threads import comment_task_summaries
        return comment_task_summaries(body)

    @register_command
    async def decision_summaries(
        self, body: CommentDecisionSummariesArgs, app_handle: "AppHandle",
    ) -> DecisionDiscussionSummaries:
        """wire: comments.decision_summaries"""
        from lens.domains.comments.threads import comment_decision_summaries
        return comment_decision_summaries(body)

    @register_command
    async def threads_list(self, body: CommentThreadsListArgs, app_handle: "AppHandle") -> CommentThreadsListResult:
        """wire: comments.threads_list"""
        from lens.domains.comments.threads import comment_threads_list_impl
        return await comment_threads_list_impl(body, app_handle)

    @register_command
    async def entries_list(self, body: CommentEntriesListArgs, app_handle: "AppHandle") -> CommentEntriesListResult:
        """wire: comments.entries_list"""
        from lens.domains.comments.threads import comment_entries_list_impl
        return await comment_entries_list_impl(body, app_handle)

    @register_command
    async def thread_open(self, body: CommentThreadOpenArgs, app_handle: "AppHandle") -> CommentThread:
        """wire: comments.thread_open"""
        from lens.domains.comments.threads import comment_thread_open_impl
        return await comment_thread_open_impl(body, app_handle)

    @register_command
    async def entry_append(self, body: CommentEntryAppendArgs, app_handle: "AppHandle") -> CommentEntry:
        """wire: comments.entry_append"""
        from lens.domains.comments.threads import comment_entry_append_impl
        return await comment_entry_append_impl(body, app_handle)

    @register_command
    async def thread_close(self, body: CommentThreadStateArgs, app_handle: "AppHandle") -> CommentThread:
        """wire: comments.thread_close"""
        from lens.domains.comments.threads import comment_thread_close_impl
        return await comment_thread_close_impl(body, app_handle)

    @register_command
    async def thread_reopen(self, body: CommentThreadStateArgs, app_handle: "AppHandle") -> CommentThread:
        """wire: comments.thread_reopen"""
        from lens.domains.comments.threads import comment_thread_reopen_impl
        return await comment_thread_reopen_impl(body, app_handle)

    @register_command
    async def recipients_list(self, body: CommentRecipientsListArgs, app_handle: "AppHandle") -> CommentRecipientsListResult:
        """wire: comments.recipients_list"""
        from lens.domains.comments.threads import comment_recipients_list_impl
        return await comment_recipients_list_impl(body, app_handle)

    @register_command
    async def recipient_add(self, body: CommentRecipientAddArgs, app_handle: "AppHandle") -> CommentThreadRecipient:
        """wire: comments.recipient_add"""
        from lens.domains.comments.threads import comment_recipient_add_impl
        return await comment_recipient_add_impl(body, app_handle)

    @register_command
    async def recipient_remove(self, body: CommentRecipientRemoveArgs, app_handle: "AppHandle") -> CommentThreadRecipient:
        """wire: comments.recipient_remove"""
        from lens.domains.comments.threads import comment_recipient_remove_impl
        return await comment_recipient_remove_impl(body, app_handle)

    @register_command
    async def entry_address(self, body: CommentEntryAddressArgs, app_handle: "AppHandle") -> CommentEntryAddressResult:
        """wire: comments.entry_address (who the user's Send went to, and each one's message)"""
        from lens.domains.comments.delivery import comment_entry_address_impl
        return await comment_entry_address_impl(body, app_handle)

    @register_command
    async def receipt_record(self, body: CommentReceiptArgs, app_handle: "AppHandle") -> CommentReceipt:
        """wire: comments.receipt_record (the provider's returned evidence)"""
        from lens.domains.comments.delivery import comment_receipt_record_impl
        return await comment_receipt_record_impl(body, app_handle)

    @register_command
    async def file_observe(self, body: CommentFileObserveArgs, app_handle: "AppHandle") -> CommentFileObserveResult:
        """wire: comments.file_observe (the one verb that reads a commented file)"""
        from lens.domains.comments.file_threads import comment_file_observe_impl
        return await comment_file_observe_impl(body, app_handle)

    @register_command
    async def file_changes_list(
        self, body: CommentFileChangesListArgs, app_handle: "AppHandle",
    ) -> CommentFileChangesListResult:
        """wire: comments.file_changes_list"""
        from lens.domains.comments.file_threads import comment_file_changes_list_impl
        return await comment_file_changes_list_impl(body, app_handle)

    @register_command
    async def file_owner_get(
        self, body: CommentFileOwnerGetArgs, app_handle: "AppHandle",
    ) -> CommentFileOwnerResult:
        """wire: comments.file_owner_get"""
        from lens.domains.comments.file_ownership import comment_file_owner_get_impl
        return await comment_file_owner_get_impl(body, app_handle)

    @register_command
    async def file_owner_set(
        self, body: CommentFileOwnerSetArgs, app_handle: "AppHandle",
    ) -> CommentFileOwnerResult:
        """wire: comments.file_owner_set"""
        from lens.domains.comments.file_ownership import comment_file_owner_set_impl
        return await comment_file_owner_set_impl(body, app_handle)

    @register_command
    async def file_unsent_list(
        self, body: CommentFileUnsentListArgs, app_handle: "AppHandle",
    ) -> CommentFileUnsentListResult:
        """wire: comments.file_unsent_list"""
        from lens.domains.comments.file_ownership import comment_file_unsent_list_impl
        return await comment_file_unsent_list_impl(body, app_handle)

    @register_command
    async def review_open(self, body: ReviewOpenArgs, app_handle: "AppHandle") -> ReviewFile:
        """wire: comments.review_open"""
        from lens.domains.comments import review
        from lens.stores.blocking import run_blocking
        return await run_blocking(review.open_review, body)

    @register_command
    async def design_run_read(self, body: DesignRunReadArgs, app_handle: "AppHandle") -> DesignRunRead:
        """wire: comments.design_run_read"""
        from lens.domains.design_runs import manifest as runs
        from lens.stores.blocking import run_blocking
        try:
            return DesignRunRead(**await run_blocking(runs.open_run, body.path))
        except runs.RunError as error:
            raise ValueError(f"[{error.code}] {error}") from None

    @register_command
    async def design_run_scope(self, body: DesignRunScopeArgs, app_handle: "AppHandle") -> DesignRunScope:
        """wire: comments.design_run_scope"""
        from lens.domains.design_runs import approval, manifest as runs
        from lens.stores.blocking import run_blocking
        try:
            return DesignRunScope(**await run_blocking(approval.scope, body.path, body.revision, write=body.write))
        except runs.RunError as error:
            raise ValueError(f"[{error.code}] {error}") from None

    @register_command
    async def design_run_branch(self, body: DesignRunBranchArgs, app_handle: "AppHandle") -> DesignRunRead:
        """wire: comments.design_run_branch"""
        from lens.domains.design_runs import branch, manifest as runs
        from lens.stores.blocking import run_blocking
        try:
            out = await run_blocking(branch.branch, body.path, body.from_revision, body.name, body.expected_generation)
        except runs.RunError as error:
            raise ValueError(f"[{error.code}] {error}") from None
        return DesignRunRead(root=out["root"], manifest=out["manifest"], created=out["revision"])

    @register_command
    async def review_content(self, body: ReviewContentArgs, app_handle: "AppHandle") -> ReviewContent:
        """wire: comments.review_content"""
        from lens.domains.comments import review
        return review.content(body)

    @register_command
    async def review_note(self, body: ReviewNoteArgs, app_handle: "AppHandle") -> ReviewFile:
        """wire: comments.review_note"""
        from lens.domains.comments import review
        return review.note(body, app_handle)

    @register_command
    async def review_edit(self, body: ReviewEditArgs, app_handle: "AppHandle") -> ReviewFile:
        """wire: comments.review_edit"""
        from lens.domains.comments import review
        return review.edit(body)

    @register_command
    async def review_keep(self, body: ReviewKeepArgs, app_handle: "AppHandle") -> ReviewFile:
        """wire: comments.review_keep"""
        from lens.domains.comments import review
        return review.change_mark(body, False)

    @register_command
    async def review_remove(self, body: ReviewRemoveArgs, app_handle: "AppHandle") -> ReviewFile:
        """wire: comments.review_remove"""
        from lens.domains.comments import review
        return review.change_mark(body, True)

    @register_command
    async def review_send_entry(self, body: ReviewSendEntryArgs, app_handle: "AppHandle") -> CommentEntry:
        """wire: comments.review_send_entry"""
        from lens.domains.comments import review
        return review.send_entry(body, app_handle)

    @register_command
    async def review_record_save(self, body: ReviewRecordSaveArgs, app_handle: "AppHandle") -> ReviewFile:
        """wire: comments.review_record_save"""
        from lens.domains.comments import review
        return review.record_save(body)

    @register_command
    async def review_suggestion_create(self, body: ReviewSuggestionCreateArgs, app_handle: "AppHandle") -> ReviewFile:
        """wire: comments.review_suggestion_create"""
        from lens.domains.comments import review
        return review.suggestion_create(body)

    @register_command
    async def review_suggestion_set_status(
        self, body: ReviewSuggestionSetStatusArgs, app_handle: "AppHandle"
    ) -> ReviewFile:
        """wire: comments.review_suggestion_set_status"""
        from lens.domains.comments import review
        return review.suggestion_set_status(body)

    @register_command
    async def review_restore_version(self, body: ReviewContentArgs, app_handle: "AppHandle") -> ReviewRestoreVersion:
        """wire: comments.review_restore_version"""
        from lens.domains.comments import review
        return review.restore_version(body)
