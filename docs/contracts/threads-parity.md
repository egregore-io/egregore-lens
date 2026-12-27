# Threads v1 parity checklist

Use the existing [storage and delivery](comment-threads.md), [shared UI](comment-threads-ui.md) and [runtime link](project-runtime-link-port.md) assertions as the baseline. Run the same scenarios through the new adapter. Record results by test on both builds. Before editing, skipping or deleting any failing test, write down the observed difference, the expected behavior, the evidence and whether the test or product is wrong. A passing fixture alone cannot establish that a real client used Nexus.

## Existing behavior suites

The Python column names files under `src-tauri/src-python/lens/domains/comments/tests/test_<name>.py`. The UI column gives filenames under `src/ui/features/comments/`. Run both directories in full, including the implementation checks below.

| Behavior to retain | Python | UI |
| --- | --- | --- |
| Open by stable subject, page without mixing threads, preserve author and Markdown, reject malformed metadata and stale reads | `comment_threads`, `comment_metadata` | `CommentThreads.test.tsx`, `useCommentThreads.test.tsx`, `commentPopover.test.tsx`, `commentThreadsStyles.test.ts`, `commentsBoundary.test.ts` |
| Keep drafts across refresh, separate save from send, preserve explicit addressing and reply participants | `entry_address`, `comment_admission`, `suggestion_sources`, `minimal_messages` | `commentDrafts.test.ts`, `draftBinding.test.tsx`, `commentComposerLayout.test.ts`, `explicitChoice.test.tsx`, `recipientDecision.test.ts`, `recipientMentionPicker.test.tsx`, `commentMentionThread.test.tsx`, `commentMentions.test.tsx`, `mentionChips.test.tsx`, `mentionParticipant.test.tsx`, `mentionRoutingEnforcement.test.tsx` |
| Refuse stale links and memberships, isolate scopes, preserve failed sends, deduplicate retries and keep receipts | `addressing_routing`, `comment_delivery`, `link_precondition`, `membership_precondition`, `capability_link_revocation`, `reply_capabilities` | `addressingAndRouting.test.tsx`, `commentDelivery.test.tsx`, `linkChange.test.tsx`, `sendComment.test.ts`, `legacyEntrySend.test.tsx` |
| Close terminal discussions, publish once after commit, publish nothing on rollback, retain task and decision context | `discussion_lifecycle`, `board_lane_threads`, `decision_threads` | `discussionLifecycle.test.tsx`, `taskCardDiscussion.test.tsx`, `TaskDiscussionMark.test.tsx`, `DecisionDiscussion.test.tsx`, `useDecisionNoteSender.test.tsx`, `useDecisionOutcomeSender.test.tsx`, `useProjectCommentThreads.test.tsx` |
| Resolve command targets, preserve history order and sender, refuse invalid replies and show committed replies to readers | `cli_reply`, `lens_thread`, `lens_thread_lifecycle`, `live_reply`, `reply_ingress` | `CommentThreads.test.tsx`, `useCommentThreads.test.tsx` |
| Retain file scope, placement and drift, owner selection and unavailable recipients | `file_threads`, `file_anchors`, `file_item_capture`, `file_ownership`, `nerve_center_project`, `page_component_blocks` | `FileChangeLog.test.tsx`, `FileCommentMarks.test.tsx`, `FileCommentPanel.test.tsx`, `FileOwnership.test.tsx`, `ownerUnreachableDisplay.test.tsx`, `codeLineComments.test.ts`, `fileComments.test.ts`, `fileComments.rows.test.ts` |
| Keep review notes local until sent, preserve version and partial batch results | `file_reviews`, `review_batch` | `reviewGate2.test.tsx`, `sendFileComments.test.ts` |

### Integration checks

- Decode and refuse malformed responses in `src/ports/comments/runtimeCommentsPort.test.ts` and `src/runtime/implementations/tauriDomains.comments.test.ts`. Under `src/runtime/agui/`, run `commentThreadsChangedDelivery.test.tsx`, `externalCommentRefresh.test.tsx` and `actionBoardDetailComments.test.tsx` for invalidation and external updates.
- Check routing, human roster filtering and delivery evidence in `src/stores/extensions/{commentDelivery,commentDeliveryRosterHumans}.test.tsx`, `plugins/lens.nexus/ui/{projectNexusCommentDelivery,projectNexusCommentDelivery.roster}.test.ts` and `plugins/lens.nexus/lens_nexus_plugin/tests/test_comment_dm.py`. Keep provider discovery covered by `src/plugin/__tests__/registerManifestPlugins.test.tsx` and `plugins/lens.nexus/ui/ProjectNexusIntegration.test.tsx`.
- Check host selection and navigation in `src/ui/extensions/projects-dashboard/ProjectCommentThreads.test.tsx`, `src/ui/features/references/chips/{DiscussionChip,DiscussionPeekReply,InlineSubjectDiscussion,PeekDiscussion}.test.tsx` and `src/ui/features/references/openDiscussionReference.test.ts`.
- Run `tests/browser/{task-open,file-comment-rows,phone-line-comments}.mjs` and `tests/smoke/file-notes.spec.ts` for narrow Markdown, file placement, phone interaction and mention alignment. The smoke spec uses static HTML. These checks do not exercise offline reply delivery.

## Implementation checks and replacements

| Existing files | Behavior that must survive |
| --- | --- |
| `lens_thread_stdlib_only`, `cli_stderr_and_schemas` | Commands run without a development environment, preserve result fields and keep stderr clean. Prove this with packaged lens-cmd and Python absent. |
| `cli_socket_and_perf_marks`, `reply_credentials`, socket cases in `reply_ingress` and `live_reply` | Keep bounded operations, verified origin, private credentials and explicit failure when the authority is unavailable. The old test requiring Lens to be running applies to the socket path. With Nexus running and Lens closed, expect successful authorized delivery. Keep unrelated performance log checks. |
| `src-tauri/src-python/lens/stores/tests/test_comment_threads_schema.py` and `test_comment_threads_migration.py` | Preserve safe concurrent creation, identity, atomicity and rejection of unknown shapes. Historical SQLite imports are outside this pre-release increment. Keep migration tests while that store ships. |
| SQLite assertions in `lens_thread`, `board_lane_threads` and `reply_capabilities` | Carry consecutive numbering, committed visibility, rollback silence and one receipt per identical reply into Nexus integration tests. Preserve authorization and replay safety when replacing local capability files. |

## Current command inventory

All 36 suffixes come from `src-tauri/src-python/lens/domains/comments/service.py` under `comments.`. This maps responsibilities. It does not introduce wire aliases. Keep existing handlers while other consumers still use them.

| When | Responsibility | Existing commands |
| --- | --- | --- |
| First increment | Open or find a thread on one subject, page threads and entries, append and close | `thread_open`, `thread_resolve`, `threads_list`, `entries_list`, `entry_append`, `thread_close` |
| First increment | Explicit send with recipient snapshot, evidence and bound replies. Nexus owns delivery, receipt and reply persistence | `entry_address`, `receipt_record`, `agent_reply` |
| First increment | Replace global polling and local socket availability with scoped change subscriptions and transport status | `latest_entry_id`, `reply_status` |
| Later | Reopen a closed discussion, edit subscribers and aggregate host summaries | `thread_reopen`, `recipients_list`, `recipient_add`, `recipient_remove`, `task_summaries`, `decision_summaries` |
| Later | File observation, changes, owner and unsent notes | `file_observe`, `file_changes_list`, `file_owner_get`, `file_owner_set`, `file_unsent_list` |
| Later | Design work | `design_run_read`, `design_run_scope`, `design_run_branch` |
| Later | Review, suggestions and versions | `review_open`, `review_content`, `review_note`, `review_edit`, `review_keep`, `review_remove`, `review_send_entry`, `review_record_save`, `review_suggestion_create`, `review_suggestion_set_status`, `review_restore_version` |

## End-to-end acceptance

- Start with a real file and a ticket in a fresh home. Use the existing Lens data declarations and scope rules. Read the same thread from two authorized consumers, and refuse unauthorized callers, unknown subject versions, oversized descriptors and expired admission. Confirm a source path grants no file access.
- Send once, close every client and deliver the same reply twice plus an out-of-order reply. Restart between commit and publication. Reopen the original thread on phone, desktop and lens-cmd with Electron closed for the command check. Verify stable ordering, one receipt and one notification obligation per distinct reply, no second send and no cross-owner address reuse.
- Race close against append, retry a failed write with the same mutation ID, interrupt a subscription and reconnect after a cursor gap. Check revision, page continuity, convergence and absence of partial writes. Verify access logs show only declared Nexus operations, with no private database, cross-owner SQL or Lens worker.
- Measure queue delay, write-ahead log cost, common read and mutation latency on the same machine and fixture before and after. Report both runs and investigate regressions before sign-off.

## Findings before cutover

At `4c53767dd` the shared UI run passed 470 tests in 40 files. The comments
service run passed 573 and failed five. No tests were changed.

- **Test wrong** in `test_cli_reply.py`. The negative parameter case rejects
  `TH-1`, a valid file discussion under C39. Distinguish invalid syntax from
  a valid reference whose resolved subject is unauthorized.
- **Test wrong** in `test_decision_threads.py` and both interpreter cases in
  `test_lens_thread_stdlib_only.py`. They expect a private Python script
  command. C39 and `lens_thread.py` now emit the public `lens-cmd` invocation.
  Retain shell quoting, the exact home, decision type and absence of a
  development-environment dependency.
- **Test setup wrong** in `test_discussion_lifecycle.py`. The duplicate gate
  blocks creation of “Board close abandon” after “Board close done” before
  any discussion opens. Use distinct subjects and retain both closure
  outcomes and their events. This run does not establish closure parity.

## Running the suites over the shared store

```
vitest run --config src/stores/threads/__tests__/parity.config.mjs <files>
```

The suites keep their own words. Their commands go to the real shared commands
on a stand-in with Nexus's table definitions and guards.

The stand-in keeps each message's address from the suites, because they call a comment
by its number (`TH-1#2`). Reply on one message, the order of answers and rows
without numbers are tested in `sharedDiscussions.test.tsx`.

What was changed in a suite, and why the suite was wrong:

- `discussionLifecycle`: it expected no new discussion on a decided decision.
  The rule permits one (Decided-decision follow-up exception), and the comments
  service has a test for it. The suite's stand-in was corrected with it. A
  withdrawn decision still takes none.
- `useDecisionNoteSender`, `commentDelivery`, `actionBoardDetailComments`: they
  expected the key of a send to contain the recipient's row ID. The key is the
  store's own, and only has to stay the same for the same send.
- `runtimeCommentsPort`, `commentDelivery`: they recorded a receipt without the
  dispatch key that the address had answered with, and `unknown` or accepted
  after a settled `failed`. The one product caller, `sendComment`, returns the
  key. An unsettled send may still be settled, a settled one stays as it is.
- `runtimeCommentsPort`, `actionBoardDetailComments`: they pinned the private
  Python reply command. Agents now get the public `lens-cmd` one.
- `runtimeCommentsPort`, `CommentThreads`: they pinned the refusal's wording with
  a row ID in it. The kind of refusal is checked, and that the text says why.
- `runtimeCommentsPort`, `CommentThreads`: a broken row cannot be in the shared
  store, whose table refuses it. The stand-in keeps a sound row and breaks the
  answer, so the screens' defence is still tested. The same goes for a delivery
  with a state that does not exist, and for where a text has moved to.
- `runtimeCommentsPort`: a range had only one of its two columns. Both stores
  refuse that.
- `runtimeCommentsPort`, `CommentThreads`: they allowed no call but comment
  commands. The shared store asks the Board who owns a discussion. Reads of the
  Board are allowed now, writes are not.
- `CommentThreads`: a ticket that never was let one start writing. The shared
  store says at once that it is not there, so the ticket now goes away while its panel is open.
- `commentDelivery`: the store was refused before anything was written, and the
  panel may show that first. It is refused after the text now.
- `CommentThreads`, wrong product: after a failed read of an older page, any
  change elsewhere read it again. Now only the button does.

What a suite asks of today's store alone, skipped over the shared one:

- `DecisionDiscussion`, "an addressed change is quiet", and both event tests of
  `commentThreadsChangedDelivery`: the shared store says that something
  changed, not what.
- `externalCommentRefresh`, the two tests of the check when a window comes back:
  the shared store has one change feed instead.
- `actionBoardFeatureVisits`, a new ticket with the ID of a deleted one: with
  shared discussions the ID stays reserved until Undo.

Still open over the shared store:

- `runtimeCommentsPort`, "pages the project read": there is no list of the
  file discussions of a whole project yet.
