# Comment threads UI and port

Status: In build. The port, the change-event path and the shared UI are
implemented with TypeScript tests. Running-app verification pending.
Owner: core Lens. Port: `src/ports/comments/`. Shared UI:
`src/ui/features/comments/`. Storage and wire: [comment threads](./comment-threads.md)
(C39).
Registry: [00-index.md](./00-index.md) (row C40)

Comment threads are a core, reusable discussion attached to a typed subject
(a task, a decision, a file or a range of one, later more). This contract fixes how renderer code
reads and writes them: one port, one adapter, one change event path, and the
behaviour every host gets from the shared UI.

## The port

`CommentsPort` (`src/ports/comments/CommentsPort.ts`) is the only way UI code
reaches comment threads. Its types are the UI's own (camelCase view types,
cursors, a typed `CommentsPortError`); no wire field name crosses it.

| Port call | Runtime call (C39) |
|---|---|
| `listTaskSummaries(taskIds)` | `comments.listTaskSummaries(taskIds)`, in batches of up to 200 distinct IDs |
| `listTaskCommentThreads(taskIds)` | The same task summary read. For tasks with multiple comment threads or an older summary without a thread identity, page `comments.listThreads` by task subject, requesting one entry per comment thread. |
| `listDecisionSummaries(decisionIds)` | `comments.listDecisionSummaries(decision_ids)`, in batches of up to 200 distinct IDs; `{decisionId, count, openThreads, state, latest}` per decision with a thread. A row it cannot read (no `open_threads`, a negative or non-integer count, an unknown state) refuses the whole answer: a failed read is never an empty list or a zero. |
| `listThreads(subject, {entryLimit?, threadLimit?, olderThan?})` | `comments.listThreads({subject: key fields}, {entry_limit, thread_limit, threads_before})` |
| `listEntries(threadId, {olderThan?, limit?})` | `comments.listEntries(thread_id, {before, limit})` |
| `openThread(subject, {title?})` | `comments.openThread(stored subject, {title?, expect_project_id?})` (no recipients; `expect_project_id` only for a decision subject with a `projectId`) |
| `appendComment(threadId, body)` | `comments.append(thread_id, {kind: "note", body})` (no author) |
| `closeThread` / `reopenThread(threadId)` | `comments.closeThread` / `reopenThread` |
| `listRecipients` / `addRecipient` / `removeRecipient` | the recipient verbs |
| `admitForDelivery(entryId, [{threadRecipientId, label}])` (optional) | `comments.admit(entry_id, [{thread_recipient_id, label}])` |
| `recordReceipt(snapshotId, receipt)` (optional) | `comments.recordReceipt(entry_recipient_id, {state, provider_id, message_id} or {state, detail})` |
| `subjectKey(subject)` | the backend's key: task id, decision id, file path, or `"<projectId or empty>:<path>"` |
| `subscribe(listener)` | the change event below; idempotent unsubscribe |

- `createRuntimeCommentsPort(runtime.comments)` in `runtimeCommentsPort.ts`
  is the one adapter and the one file that names wire fields. A change to the
  C39 wire shape is a change to that file only.
- The adapter consumes the runtime `comments` namespace only. Core comments
  code imports no Action Board, Nexus or plugin code.
- A subject is `{kind: "task", taskId, alias?, title?}`,
  `{kind: "decision", decisionId, alias?, title?, projectId?}` or
  `{kind: "file_range", path, range, quote, projectId?, resourceId?,
  revision?, contentHash?, before?, after?, headingPath?, language?}`. The
  task's and decision's `alias` and `title` are display hints for the chip
  and never reach the backend; undefined optional fields are not sent. A
  decision's `projectId` is the project the host shows it in: it is sent as
  the open's `expect_project_id`, never stored (`null` or absent: none).
- Limits are clamped to the backend bounds (entries 1-100 per thread page,
  threads 1-50, older entries 1-200), so a call is never refused for size.
- Each task summary carries `{taskId, count, state, latest}`. The latest entry
  has `{id, createdAt, preview, author}` using the same author mapping as a
  full entry. An empty thread has no latest entry. A task without threads
  is omitted. Cards refresh summaries through the existing change event.
  For older summaries without state, the adapter reads the comment threads
  on the task. If the displayed entry has changed between reads, its mark
  stays quiet until a refresh establishes its state. Legacy thread-only
  ports may omit the summary read.
- Mapping rules: an entry's provenance has five explicit cases, and only the
  first is the user's.
  - `local_user`: the user (`author.kind` `user`, provenance `local`).
  - `relay` with its relay ids (provider and message) and an agent author: a
    verified agent (`agent`, `relay`).
  - `local_script`: an agent-authored reply posted directly to the thread store.
    The view carries the supplied speaker name and ID (`agent`, `script`).
  - `local_reply_door` with its stored evidence (a `reply_capability_id` and
    a `reply_to_entry_id`, no relay ids, an agent-authored `reply` with a
    label or id): a reply for that captured recipient (`reply_door`; the
    display name is the captured author label, or “Agent” when the label is
    missing or repeats the agent ID). Relay authors follow the same name rule.
  - Anything else (an unknown or missing source, a relay without its ids or
    agent author, malformed or incomplete door evidence): `unrecognised`,
    never falling through to the user or to a verified agent. Its view
    author is `{kind: "unrecognised", label: ""}`: no stored label and no
    stored id is exposed.

  The author view's optional `id` is the stored author id, set only on a
  recognised agent row (`agent` or `reply_door`) that has a non-empty one,
  and read from the stored author alone (never from a capability, relay or
  request id). It is display seed material for an avatar, not authenticated
  caller proof. It is not qualified by source, so two sources (or two
  surfaces) can give the same id and draw the same avatar: the same mark
  never claims the same identity. The user's rows carry no `id`.

  The capability id is a provenance reference, not a credential: the adapter
  reads it only to recognise the row and never copies it into the view. A
  receipt state outside `not_sent`, `accepted_by_bus`, `failed`, `unknown`
  maps to `unknown`; a missing receipt stays `null`. There is no `delivered`
  state. A delivery view is `{snapshotId, threadRecipientId, recipientLabel
  (the original label used for replay), recipient (exact identity), targetId, state, detail,
  messageId}` (`messageId` is the latest receipt's bus message id, else
  `null`).
  For a historical receipt whose label is missing or repeats a link kind
  or target ID, the thread uses the linked agent's display name. When
  that name is unavailable, it shows the stored link label or “Agent”.
- The send side (both optional, so a read-only or legacy port can omit them
  and then offers no agent send; the runtime adapter is a
  `DeliveringCommentsPort` with both). `admitForDelivery` sends the explicit
  thread recipients and their labels only and maps the result to
  `{entryId, entryAlias, replayed, recipients: [{snapshotId, recipient,
  label, deliveryState, message}]}`. The host sends the admitted message
  verbatim through the selected provider. `recordReceipt` carries the
  provider's result, either `{state: "accepted_by_bus", providerId, messageId}`
  or `{state: "failed" | "unknown", detail}`.
- Every call rejects with `CommentsPortError {code, message}`: `message` is
  the backend's own words without the transport prefixes, `code` is
  `store_unavailable | not_found | thread_closed | invalid | unavailable |
  failed`. `store_unavailable` (the profile's comment store was refused when
  it opened, C39 "comment store unavailable") is decided first with
  `isCommentStoreUnavailableError`, whatever the reason says ("must",
  "cannot", "not found" or "is closed" included). `unavailable` is a missing
  or failing bridge and `not_found` a missing subject or thread; the three
  never share a code.
- The port has no send or relay verb. Appending stores a comment; it never
  sends one. Admission and receipts are records: the sending itself is a
  provider's, outside this port.

## Change event

The backend emits `comment_threads_changed` after each in-process thread
write, and with `change: "subject_deleted"` when a task is deleted with its
threads (C39). It is sent only as an AG-UI `CUSTOM` event on the global
`agui` channel, the same path as `action_items_changed` (C38):

`comment_threads_changed` → `decodeRuntimeEvent` `comment_threads.changed` →
`useGlobalAguiBridge` (the one change map, beside `sessions.changed`,
`projects.changed` and `action_items.changed`) → window event
`LENS_COMMENT_THREADS_REFRESH_EVENT` (`"lens:comment-threads-refresh"`,
`src/lib/protocol.ts`) with the payload as `detail` → `CommentsPort.subscribe`
listeners, as `{threadId, subjectKind, subjectKey, change}` (`null` for a
missing field).

Mounted subscriptions share one check of `comments.latest_entry_id` every three
seconds per runtime while the document is visible. The first sample and a changed
ID refresh the open thread and task summaries through their existing reads.
Visibility restoration checks immediately. The final unsubscribe stops the watcher.

## Shared UI behaviour

`CommentThreads` (`src/ui/features/comments`) takes `{subject, port?,
readOnly?, unavailableReason?, label?, delivery?, presentation?}`; `port` defaults to the
runtime port (`useRuntimeCommentsPort`), and `null` means none is available.
`delivery` (a `CommentDelivery`, below) is where comments can be sent;
absent or `null`, the panel only saves, exactly as before. Its state
lives in `useCommentThreads(port, subject)`, drafts in `commentDrafts.ts`.
It must behave as follows; each line is tested.

1. Subject chip: a task shows its `T-<n>` alias and title; a file range shows
   its path, line range and quoted text. The chip is informational: showing
   it never reads, opens or fetches the file.
2. Threads for the subject, newest first: an open thread is expanded, a
   closed thread is folded and read-only. Each thread shows its `TH-<n>`
   alias (copyable) and its comments in order with author, time and the
   comment alias `TH-<n>#<m>`. Comment bodies in the Threads tab, ticket Discussion and card discussion
   use the ticket description's static Markdown renderer with scoped reference
   chips. Headings, emphasis, lists, code and GFM tables retain their structure.
   Saved prose keeps its authored line breaks. A plain HTML break tag also
   works before another Markdown block. Links can use a reference definition
   anywhere in the same comment. Other HTML displays literally, and images
   display their alt text. Wide tables scroll inside the comment.
3. One composer action, Send (Ctrl or Cmd+Enter), with no note/ask split.
   Close comment thread, Reopen and New comment thread. A closed thread has no composer; if
   the backend refuses an append because the thread was closed elsewhere, the
   refusal is shown and the text is kept. On a subject that is done, dropped,
   decided or withdrawn (`subjectClosed` from the list read, C39 "Discussion
   lifecycle") there is no new-thread composer, New comment thread and
   Reopen are disabled with the reason as their hover text, and an empty
   panel says so ("No discussion." on a card, the reason as its hover). A
   thread its subject closed shows "Closed (ticket done)" and its Reopen
   stays disabled ("start a new discussion") after the subject reopens.
4. Append acknowledgement is not delivery. After a successful append the UI
   says the comment is saved, never sent or delivered ("Saved as TH-1#2. Not
   sent to an agent yet."; with a target chosen, "Saved as TH-1#2." and the
   row shows the send). A user comment with no delivery record shows a muted
   icon and "not sent", with "Saved here. Not sent to an agent yet." on hover.
   A recorded receipt shows its own state;
   `unknown` (or any unrecognised state) is never presented as sent; only a
   recorded `accepted_by_bus` receipt is. These delivery states stay as
   visible words, never folded into an icon.
5. Each selected recipient has a read-only chip with an Identicon seeded by
   the target ID and the linked agent's Fleet name. An unavailable name falls
   back to the exact project link's stored label, then “Agent”. The target ID
   is available in the chip's hover title. Link kinds and raw agent IDs stay
   out of visible labels. The target picker changes who receives a send.
6. No pending send and no automatic replay: reopening a thread sends nothing
   and queues nothing; a send happens only on the person's Send (with a
   target shown) or on a comment's own send or Retry button. Nothing in the
   UI calls a relay verb.
7. Provenance is shown by the port's five cases and nothing else, visually:
   every comment shows an avatar and a name, then at most one provenance
   icon, then its time and alias. No provenance phrase or explanation is
   inline in the row.
   - Avatars are decorative beside the name. The user: a neutral user glyph
     and the stored name. Script, relay and door replies use the shared
     identicon (`Identicon` from `@/ui/design/primitives`, never a plugin
     import) seeded from the view's stored author `id`, else the label.
     That id is not qualified by source, so marks can collide across
     sources: the same mark never claims the same identity. A door reply's
     identicon takes the shared muted treatment, so a captured recipient's
     mark never reads as verified authorship. An unrecognised row: a
     placeholder and the name "Unknown"; no stored label or id is shown (or
     present in the view).
   - Icons are distinct by shape and by accessible name, never by colour
     alone: the user has none; a verified relay has a relay icon named "Sent
     by the agent over Nexus" (tooltip the same); a door reply has a terminal
     icon named "Reply for <label> via Lens reply command" with the tooltip
     "Answered with the Lens reply command", whose popover holds the
     provenance note (possession of the comment's reply key and local-user
     access in this profile, not which process or agent wrote it); an
     unrecognised source has a warning icon named "Unrecognised source"
     (tooltip the same). A script reply shows a terminal glyph labelled
     "Posted with the thread reply script" beside the supplied speaker name. A door reply is never shown as the
     user, never as a relay, never as verified or authenticated, has no
     delivery marker, and never shows the capability id.
   - Each icon is a native button: its tooltip shows on a deliberate hover
     or keyboard focus, and click, Enter or Space opens its popover (the
     `Popover` primitive: `aria-expanded`, `aria-controls` naming the
     popover, a dialog labelled by its first line, which restates the
     meaning). Escape closes it and focus returns to the same button
     without reopening the tooltip, so with no other overlay open a second
     Escape is the host's (an open tooltip may still consume one). A later
     deliberate hover or Tab shows it again. Nothing is hover-only: the
     accessible name and the popover carry every tooltip's meaning.
   - One accessible name per button, and the tooltip is visual only: every
     comments tooltip renders with `aria-hidden="true"` on its content,
     which also hides Radix's `role="tooltip"` copy, and the button sets its
     own `aria-describedby`, overriding the one Radix adds while open. A hint
     equal to the name (relay, unrecognised, info, the kept-draft lock) has
     no description. The door's distinct hint ("Answered with the Lens reply
     command") is the button's one description: a visually hidden element
     rendered with the button, with a unique id per trigger, referenced from
     the first render and unchanged as the tooltip opens and closes. It is
     spoken with the button's name, once. `aria-expanded` and the popover's
     explanation stay.
   - The popovers keep a collision padding from the window edge (local to
     them) and show Lens's focus outline, not the browser's default. The
     unrecognised icon uses the defined `--lens-warning` colour.
   - An entry's head lays out by the entry's own width (the entry is an
     `inline-size` container; the head is who: avatar, name, icon, then
     meta: time, alias). Default: who takes its own line and the meta wraps
     below it, aligned to the end. From 15.5rem (248 px; a 1600 px window's
     278 px entry) one compact line, a long name ellipsised; 248 px holds
     "Unknown" beside a longer alias such as "TH-128#12". At 7.25rem
     (116 px) and below (the 800x600 window's 81.5 px entry) the name keeps
     `min(3.5rem, 100%)` beside the avatar, the icon and the meta wrap to
     their own lines, and the alias takes its own line when it must (an
     alias longer than the line wraps inside itself, never clipped). At a
     216 px panel (180 px entry) "Unknown" shows in full; at 117 px the
     name, the icon and the whole alias stay reachable with no clipping and
     no sideways scroll ("Unknown" may shorten to about "Unkno…" there, its
     accessible name intact). The full name always stays in the DOM.
   - Copy: one constant each in `commentFormat.ts` (`RELAY_PROVENANCE_LABEL`,
     `replyDoorAuthorText`, `REPLY_DOOR_TOOLTIP`, `REPLY_DOOR_PROVENANCE_NOTE`,
     `UNRECOGNISED_SOURCE_TEXT`, `UNKNOWN_AUTHOR_NAME`).
8. Drafts belong to the user, per subject and thread (or per subject for a
   new thread). A draft typed in one thread or subject never appears in
   another; refreshes, change events and thread list changes never write over
   it. A successful Send clears the draft only if it still holds the text that
   was sent; text typed while the append was in flight is kept. A failed Send
   keeps the text.
9. Pagination is bounded (threads and older comments by cursor). A page that
   arrives after the subject or thread changed, or after a newer request for
   the same list, is dropped. A refresh keeps older comments already loaded
   when they join up with the refreshed page.
10. Two unavailable states, never confused, and nothing crashes in either.
    - An unavailable subject (the host says so, the backend answers "not
      found", or the subject was deleted with its threads) shows "This task
      is no longer available" (or the file range's line) and is read-only.
      Its words are unchanged; it has its own icon, distinct from the
      store's lock.
    - A refused comment store (`store_unavailable` from any operation:
      first, replacement or change-event read, older page, recipient read,
      open, append, close, reopen) latches the owner that started it (the
      `useCommentThreads` controller), also when a newer read of the same
      list had superseded that read: a refusal is evidence about the store,
      so it latches before stale content is dropped (a superseded ordinary
      error is still dropped). A refusal answered for an owner that is no
      longer current never latches the current one. The panel shows a
      compact banner, not itself a live region: a lock icon (the defined
      `--lens-warning` colour), "Comments are read-only"
      (`STORE_READ_ONLY_TEXT`) and an info button named "Why comments are
      read-only" (`STORE_DETAILS_LABEL`, tooltip the same, on hover and
      focus) whose popover holds the full sentences (`STORE_UNAVAILABLE_TEXT`;
      they never claim nothing was changed) and the backend's reason; Escape
      closes it and focus returns to the button.
      - One announcement: each panel always renders one polite, atomic
        `role="status"` announcer, visually hidden and empty, and on the
        transition its text becomes those sentences and the reason. The info
        button is outside it. A repeated refusal does not change its text;
        recovery empties it. No alert is raised for the same refusal: an
        operation's outcome under a refused store (a write not saved, a
        thread not started, closed or reopened) stays as visible, non-live
        text, the notice keeping the typed `store_unavailable` code (never
        matched from the backend's words). Other alerts and receipts are
        unchanged, and nothing says every pending operation failed.
      - Focus: focus moves to the info button, as the app did it (a visible
        ring via `data-focus-ring`, no tooltip), only when this panel's
        focused control was taken away: the panel held the focus in the
        switching render, or a Send intent is still valid and focus fell to
        the body (or stayed on the disabled control). The intent records,
        at dispatch, the focused control of this panel (the Send button, or
        the composer for Ctrl+Enter) and this owner, because Send is
        disabled while the save is out and the browser drops its focus
        before the refusal arrives. It is honoured once, on this owner's
        switch, and dropped on a Tab, a pointer press anywhere (blank space
        included), focus arriving on any other element (another panel
        included), the window losing focus, success, a non-store failure, a
        newer Send, a task switch or unmount. Never from another pane, never
        when nothing in the panel was focused (a background refresh), never
        on a repeated refusal. While read-only a focus request is retired,
        so a later recovery never pulls focus into a composer.
      - Recovery focus: on recovery of the same owner, if focus was on the
        info button or inside its open popover and is lost with them, it
        moves to the panel's "Comments" heading (`tabIndex=-1`, Lens's ring),
        whether the panel has no threads or many. Never to a composer, never
        from a surviving control or another pane, never across a task
        switch.
      - The owner is the port instance and the subject together (as
        `useCommentThreads` owns them), never the subject key alone: the
        same subject through a new port is a new owner. The send intent,
        the switching snapshots and their cleanup belong to that owner; a
        switch counts only between two renders of the same owner, and
        recovery focus only for the owner that switched to read-only
        itself, so a new owner neither recovers the previous owner's focus
        nor consumes its pending intent.
      - An inactive window (`document.hasFocus()` false) never gets a
        programmatic focus move, to the info button or to the heading, by
        either path; none is kept for the window's return.

      While latched, the new-thread and
      reply composers, Send,
      Close/Reopen, New comment thread, the "Start a comment thread" empty state, "Show
      older comment threads" and "Show earlier comments" are hidden (the panel has
      no recipient actions), and the hook itself refuses append, start,
      close, reopen and older pages, so a retained callback writes nothing.
      A new thread's first comment re-checks the latch when the open
      returns: a refusal that arrived meanwhile means it is never sent (the
      open's result stands). Writes already dispatched keep their actual
      result; nothing is resent, retried or polled. Loaded threads and
      comments stay; drafts stay in memory, shown read-only as kept text
      marked by a focusable lock whose accessible name and tooltip are
      "Unsent text, kept while comments are unavailable"
      (`KEPT_DRAFT_LABEL`).
      It opens only when a full refresh (a change event or a replacement
      read) that started after the latest refusal has its page adopted for
      the same current owner: the replacement state is built first, and the
      published unavailable state and the hook's dispatch latch open
      together in that one step. A page that cannot be applied (malformed,
      or throwing while it is applied) leaves both closed. A read that
      started before the latest refusal, a success already received, a
      retired or other owner's answer and an older page never open it.
11. Failure isolation: a failing port call shows an inline error in the
    panel; the panel never throws into its host surface.
12. A read-only thread list (`ReadOnlyCommentThreads`) renders threads an
    adapter supplies, with no composer and no actions, for a future legacy
    plan-comments adapter. That adapter is not built.
13. Two panels on different subjects never mix threads, drafts or errors.
14. Every operation belongs to the owner that started it: one port and one
    subject identity (`useCommentThreads` controller). From its first call to
    its last continuation it uses that owner's port and subject, never the
    current ones re-read after an await, so nothing reaches a replacement.
    A new thread's first comment goes to the port that opened the thread,
    and its outcome still reaches the caller that owns the draft. Open plus
    first comment is one operation: the owner's start lock and
    `openingThread` (the New thread composer's busy state) hold until the
    first append settles, and a second start while one is out is refused.
    Coalesced refreshes keep the strongest requirement asked for: a
    recipient change that arrives during a read is served by the trailing
    read, and survives a read that failed or was dropped.

## Sending to an agent

The person sends a saved comment to one of the subject's linked agents; the
agent receives the C39 message-thread envelope in an ordinary DM. The agent runs the embedded script command to post a reply directly to
that discussion (rule 7). Core comments code never imports a
provider: the host passes a `CommentDelivery`
(`src/ports/comments/CommentDeliveryPort.ts`):

- `loading`: true during the first read of the project's links and
  designation. A composer keeps its draft editable while it waits for a
  default, including the thread's initial recipient read.
- `targets`: the subject project's linked agents, each `{linkId, label,
  recipient (the exact runtime-link identity), state}`; `state` (online,
  offline, unavailable, unresolved) is shown, never a reason to send or not.
- `askerLinkId` (optional): the target the asking agent names exactly by its
  target id when unambiguous across current project links (names and
  whitespace variants never match; duplicate target ids across sources match
  none), else `null`.
- `assigneeLinkId`: the target the task's assignee names exactly by its
  target id (names never match), else `null`.
- `projectManagerLinkId`: the C41 designation's row id when its project,
  kind, source and target id match a current delivery target, else `null`.
- `unavailableReason`: why there is nothing to send to, else `null`.
- `storedRecipientLabel(recipient)` (optional) reads the exact link's saved
  label, including when its delivery provider is unavailable.
- `send(target, {text, key})` → `{status: "accepted", providerId,
  messageId}` | `{status: "refused" | "unknown", reason}`.

Behaviour (`CommentThreads`, `useCommentThreads.deliver`; each line tested):

1. Offered only with a `delivery` and a port that admits (`admitForDelivery`
   and `recordReceipt`), and only on an open thread while comments are
   writable. Sending is independent of the legacy reply listener and credentials.
2. The target is explicit and visible before every send. The full panel
   places its "Send to" picker beside Send. The compact presentation names
   the target on Send (also with marks) and opens the picker from Change
   recipient. **Who a comment goes to (the explicit-choice cut, Bravo
   2026-11-24).**
   - **Automatic default:**
     - The thread's registered rows are counted BEFORE they are filtered to
       linked targets. ONE row whose agent is a linked target (matched by
       project, kind, source and target id) is the default.
     - With no registered recipient, and membership KNOWN: the exact
       unambiguous asking agent (`askerLinkId`), then the linked project
       manager, then the exact assignee, each only if not removed from the
       thread (exact-identity tombstones stay excluded); else "Save only".
       Any automatic fallback is OFFERED, never silently substituted: the
       action reads "Add <name> to thread and send" (successor, ruling 1,
       Bravo 2026-11-24). A hover is not consent to a lasting registration. The
       same holds for a new thread's first comment and for a saved comment's
       row action ("Add <name> to thread and send TH-1#1", which sends that
       saved comment: no second comment).
     - "No removed record" proves nothing unless removed records were read:
       with an active-only membership port (no recipient context read), the
       asking agent, the manager and the assignee are not offered.
     - With several registered rows (even if only one is linked here): the
       thread shows them, and each comment needs a choice ("Several agents
       are on this thread. Choose who this comment goes to."). Never a group
       send and never a substitute asking agent or manager.
     - One registered row whose agent is not linked here: Save only.
     - Pending, failed or incomplete evidence is never "none": no automatic
       Send and no saved-row shortcut. The recipient list says why ("Lens
       could not read who this thread goes to."), never "No one is on this
       thread". The composer keeps its own "Save only" action meanwhile.
     - A recipient change from any pane makes that thread's membership
       unknown until it is read again. A new thread's recipients are read at
       once.
     - Plain "Save only" is always there and changes nothing. With no
       delivery host (or a port that cannot send), Save works in either view
       whatever the membership read says.
   - **Explicit membership actions:**
     - Membership changes only by explicit, durable actions in the recipient
       checklist: "Add <name> to thread" and "Remove <name> from thread", with
       the hover "<name> will receive later comments on this thread" or "<name>
       will no longer receive later comments on this thread". Neither sends.
     - Never a hidden add, never a removal inferred from an untick, never a
       temporary add and remove around a send.
     - On a thread with recipients, the checklist ticks who THIS comment goes
       to among them: a subset changes no membership. A registered recipient
       is admitted through its row and is never added again.
     - Each pick is bound to the exact identity AND the registered row it was
       picked as. If that row is removed (from any pane), the choice needs
       renewing ("An agent you chose is no longer linked to this project.
       Choose who it goes to again."). A choice among registered members
       never becomes an add-and-send, even when the thread becomes empty.
     - On a new thread, or one with no recipient, any linked agent can be
       chosen, and the chosen agents join with the first send ("Add <names>
       to thread and send"). Such a pick stands only while the thread has no
       recipient.
     - **An explicitly picked @mention (T-968, Owner in TH-364; supersedes
       the not-added case of A-140 / ruling 4 of 2026-12-02).** Picking a
       linked agent from the @ list, when that agent is not on the thread,
       adds them on the labeled Send action only ("Add <name> to thread and
       send to <names>"), through the existing recipient admission path
       (registration, then admission, with the same membership and link
       proofs). Nothing else joins anyone: typing a name without picking it,
       Save only, an @name that is not one of the panel's linked agents, a
       link that is unknown or no longer current at Send, or pending or
       failed membership. Membership grants only what any recipient has
       (later comments and the reply to a delivered comment), and no
       reference reads.
     - Project comment bodies may link to a peer agent on that project's
       bound Gateway (T-1033). This is a read-only reference lookup with
       exact chat navigation, not a mention pick or a membership change.
       Editing a picked local mention into a qualified or dotted name
       drops its mention-only recipient. Detection and removal use the same
       whole-token boundary, so a final period is punctuation and an
       extended name is a different token. Explicit audience picks stay unchanged.
     - A thread with no project reads its @mentions against the panel's
       linked agent links only (all of one project, filtered to the delivery
       targets' exact identities): a linked agent is the chat's agent chip
       with its peek; any other agent, a channel or a message id stays text,
       and nothing is read for them. It is never given a Gateway scope.
     - The full panel keeps one recipient per comment in its select, and
       reaches the SAME audience controls from "Thread recipients": several
       for one comment, Add and Remove (one shared checklist, not a second
       picker).
   - **Suggestions:**
     - Suggestions are "Add <name> to thread" chips. Their sources are:
       - reply evidence, which is UNBOUND (no relay-time binding): a reply
         names an author id (relay or reply door, "(suggested from reply
         id)") or a name (script, "(suggested from reply name)"). Both are
         explicitly unverified matches, never the factual "replied here".
         The chip shows the destination's own avatar (seeded by its exact
         identity, so a namesake on another source looks different) and,
         on hover, the destination and its source;
       - the recipients of the newest other thread on the subject, "(on
         another thread here)";
       - the agent of the last accepted send, "(last sent)".
     - Each chip binds to the exact linked identity shown and is checked
       again when pressed. Missing, ambiguous (a namesake) or unlinked: no
       chip and no substitute.
     - A reply chip keeps the exact identity it was first shown for in this
       panel. When that identity is replaced (a namesake on another source
       or agent), the chip disappears, and adding someone needs a
       deliberate new choice from the project's current agents.
     - A reply never subscribes its author, and nothing adds anyone
       automatically.
   - **Unchanged:** if an explicitly chosen agent stops being a target, the
     draft keeps its text and waits for a new choice: never the default
     instead, never the rest of the choice. A choice belongs to its draft and
     is cleared when that draft is saved (not when the save fails).
   - **Several chosen:** they are admitted in ONE `comments.entry_admit`
     (frozen), then sent one by one in admission order. Each recipient's
     outcome is its own record (sent, refused, unknown) with its own Retry,
     which re-admits the same frozen set (the store replays it) and sends to
     that recipient only, with its original message and key. A refused store
     stops every further dispatch. An admission that did not complete is said
     once, and its Retry names and asks for the whole choice. That Retry
     keeps the rows already registered for the choice: it never adds anyone
     again. An accepted (or answered) send whose receipt could not be
     written says "Receipt unavailable" on that recipient's record, with its
     known outcome in Details (never "No receipt yet"), and its Retry sends
     to that recipient only, with the frozen set and key.
3. Send with a target saves the comment (unchanged rules 3, 4, 8). Then the
   SAME owner sends it, under ONE rule: the authority (the owner and its
   refusal epoch), the audience (the exact identities chosen) and the
   membership baseline (the thread's membership generation, registered rows
   and, when read, removed rows) are all captured at the CLICK, before any
   await. They are re-validated after EVERY await, up to and including
   admission and receipt. No step re-reads the current state as its new
   baseline or starts a fresh epoch.
   - **The host's preflight** (a Files "is this still about that line"
     check) runs after the click is captured. When it answers, the click
     must still stand: same owner and draft, no refusal since (even one
     followed by a recovery), and every chosen identity still linked as that
     identity. Otherwise nothing is opened, appended, added or sent, the
     draft stays, and a fresh click is needed.
   - **A held open, admission or provider answer** never resumes after a
     refusal and recovery, or on another port. It never reaches a second
     recipient and never writes a receipt; the person clicks again.
   - **A new thread whose open answered after a refusal** (even one
     followed by a recovery) keeps the thread. Its first comment is neither
     saved nor sent, and the draft moves to that thread.
   - **A new thread's membership baseline** is EMPTY from its creation, never
     what it became before the open answered. A change on it from another
     pane before the open's reply stops the first send.
   - **Membership must stand until ADMISSION.**
     - Before the first registration, a read proves the thread's rows are
       exactly the click's baseline.
     - Right before admission, a read proves they are exactly the baseline
       plus the rows this click registered ITSELF. That is how the click's
       own registration is told apart from anyone else's change; a read that
       fails proves nothing.
     - A proof read counts only if nothing changed the membership while it
       was pending: no Add or Remove of this panel running; no membership
       write of this panel started or settled across it (a per-thread LOCAL
       generation, moved by every Add, Remove and send registration,
       whether or not it succeeded or announced anything); and nothing
       announced since the send began except its own registrations (the
       added rows the events name). A read crossed only by a local write is
       renewed, at most 3 reads in all; a read crossed by anyone else's
       change proves nothing, whatever it returns.
     - What a send has seen announced is kept only while it runs (at most
       64 changes, then it proves nothing); nothing is logged for the
       panel's lifetime.
     - These reads stop early; they are not the atomic check. The STORE
       makes it: `comments.recipient_add` and a NEW `comments.entry_admit`
       carry `expected_membership` (the proved active rows and, when read,
       the removed rows). Inside the write transaction, before any mutation
       or event, a thread whose rows differ refuses with
       `comment_membership_changed`: nothing is added or admitted. A frozen
       admission's replay (a Retry) is not refused.
     - If a proof fails or the store refuses, the comment stays saved,
       nothing more is added or sent, no own add is undone, and the row says
       "Not sent: who this thread goes to changed before it was sent. Choose
       who it goes to again." (no Retry).
   - **The picked link must still be linked, as picked.**
     - Each pick is the exact runtime link chosen at the click: its link id
       and identity. A registered member's first send of a comment (from
       the composer or the saved row) and a Retry before admission carry
       it with the row; a row alone is only a frozen admission's replay.
     - Before EACH new registration and before admission, the WHOLE chosen
       set (not just the next pick) is checked against the host's CURRENT
       roster, and nothing may have been announced on the thread but the
       send's own adds. One pick unlinked, or a membership change between
       two registrations: nothing more is added or admitted; earlier own
       adds stay.
     - The STORE checks it too: every new `comments.recipient_add` and a
       NEW `comments.entry_admit` carry `expected_links` (the whole chosen
       set's link ids and identities). Inside the write transaction each
       must still be the project's current link for its identity (a link
       replaced by another for the same identity is not), and every row
       added or admitted must have one; otherwise `comment_link_changed`:
       nothing is added or admitted, and no other link is frozen in its
       place. A row-only Retry carries no link, so the store replays its
       frozen admission and refuses a new one. A frozen replay is not
       refused.
     - The comment stays saved and the row says "Not sent: <name> is no
       longer linked to this project. Choose who it goes to again." (or,
       for a refusal of a set, "an agent you chose was relinked or unlinked
       since"), with no Retry, no send and no receipt.
   - **A send that never reached admission** (a failed add, a failed
     admission) has no frozen audience. Its Retry carries the ORIGINAL
     click's baseline and own rows. If the thread changed since (say,
     another pane added someone after a failed first add), the Retry adds
     and sends nothing and asks for a current choice.
   - **Once admitted, the frozen audience stands.**
     - A multi-recipient send whose authority ended after a recipient was
       dispatched writes no receipt. That recipient says its known outcome,
       "Receipt unavailable" with its own Retry (the frozen set and key,
       sends only to it). Recipients not yet dispatched keep their own
       records. There is no whole-send Retry after admission.

   A saved, unsent comment offers one send action per
   registered recipient of its thread (through that recipient's row); on a
   thread with no recipient (membership known), the draft's default or
   explicit choice (it joins); with unknown membership, none. Each button
   addresses only its named target.
4. A send: admit the comment through the recipient's thread row (a target
   with no row is added first: only the default or a choice on a thread with
   no recipient, and a new thread's first comment), and send the admitted
   message
   with the key `lens-comment:<snapshot id>`; then record the provider's
   answer as the receipt (`accepted` → `accepted_by_bus` with the provider
   id and message id; `refused` → `failed` with the reason; `unknown` or any
   unreadable answer → `unknown`). An admission replayed after acceptance is
   not resent. When the admitted identity has been unlinked, the UI records
   the failure and keeps the saved comment.
5. The row shows “Sending to triage…” during the send. An accepted receipt
   shows “triage: Accepted by the bus · m_42”. A refused admission or failed
   send shows a warning icon, “Not sent” and Retry on the affected comment.
   Unknown delivery keeps its own “Delivery unknown” state. The reason is
   available in the hover title and expandable Details. Retry uses the same
   saved comment and original recipient even if the picker has changed.
   Once admitted, it reuses the frozen snapshot, message and idempotency key.
   An interrupted send with no receipt offers Retry. A receipt-write failure
   shows “Receipt unavailable” and preserves the provider outcome in Details.
6. The store-unavailable latch holds: a latched owner sends nothing (checked
   in the hook), any refusal during a send latches it, and the send and
   retry buttons are hidden while read-only.
7. Delivery records appear on the user's outgoing comments. Direct replies
   show the script speaker and local provenance.
   Historical local reply-door rows keep their original provenance.

In Nexus chat, an inbound Action Board comment uses the shared Nexus signal
tile. Its header shows the Nexus mark, the kind “comment”, the Gateway
sender’s avatar and name, and the task and comment-thread refs. The body
renders `payload.content` as Markdown. A short comment starts expanded.
The disclosure and the task chip are separate keyboard controls. The
envelope and its agent-facing commands stay out of the tile. Malformed or
unrelated text follows the ordinary message path.

Opening the task chip preserves the originating chat and its draft. The
task and comment-thread refs together identify the destination. Opening
the same pair again focuses the existing task view. The tab title uses the
persisted task’s ref and title. Its detail opens in read mode with the
addressed comment thread expanded, the comment box and the usual Edit
action. The task tab has its own selection, independent of the global board
and project tabs.

The destination uses a workbench side tab. A task discussion has a local
conversation identity under C13 and opens without selecting a runtime
session. The right panel is the usual destination. When selecting a sibling
tab would unmount the right-panel chat that contains the chip, the workbench
opens the discussion in the bottom panel so both stay visible.
When the source chat is maximized, its overlay covers both tiled panels.
The same task surface opens above it as a floating pane.

Host: the Action Board task detail passes `useProjectCommentDelivery({
projectId: the stored task's project, assigneeId: the stored assignee id})`,
the extension host's composition (`src/stores/extensions/commentDelivery.ts`,
re-exported by name from the bundled-extension door `host.ts`). It reads the
project's runtime links and C41 designation (re-read on `projects_changed`).
An unavailable or vacated designation supplies no default. The host keeps
links of a registered integration's declared Fleet kinds
that the integration can deliver to (C35 `commentDelivery`; a link stamped
for another owner never goes to another provider; no source: not offered),
names them by the integration's Fleet rows (else the stored label) and
refreshes that Fleet once per capture. Its `send` re-finds the current link
by id and exact identity (else refused) and stamps `providerId` with the
integration's registered extension id. Reasons: "This task has no project,
so there is no agent to send it to.", "No agent provider is available in
this window.", "No agent is linked to this project yet."

## Tests

The Threads tab, ticket Discussion and open card tests render the saved body
of T-245/TH-128#3. They check the six-column table, emphasis, line breaks,
links, code and reference navigation. At a 360px viewport,
`tests/browser/task-open.mjs` checks the four-line card excerpt, keyboard
expansion and scrolling the last table column into view inside the comment.

- `src/ui/features/comments/DecisionDiscussion.test.tsx`: the decision
  Discuss over the real port, bindings, decoder and bridge with the fake
  backend: the open-thread count, nothing while reading, unknown on a
  failed read, no or only closed threads, a superseded read dropped on a
  decision switch; starting a thread on the captured decision with the
  shown project expected, replying, closing the panel; the project
  manager default and the decision envelope; another project's or a gone
  decision refused in place with nothing written, admitted or sent.
  `src/ports/comments/runtimeCommentsPort.test.ts` ("decision subjects"):
  key, filter, stored subject, expected project, batched summaries and
  refused malformed rows.
- `src/ui/features/comments/CommentThreads.test.tsx`: the panel over the real
  port, bindings, decoder and bridge with a fake Electron backend: chips,
  folding, aliases and copy; live refresh through the real change-event path;
  drafts surviving refresh and never crossing threads, subjects or panels;
  Ctrl+Enter, saved-not-sent wording and zero send/admit/relay calls; closed
  thread refusal shown with the text kept; reopen sends nothing; New thread
  after close and focus; Markdown bodies and literal raw HTML; script and relay agent rows; selection
  recipients; receipt wording; thread and comment paging; late pages dropped
  after a subject change; unavailable states; failing, throwing and malformed
  ports; the read-only list. Visual rows: avatar and name for every kind (the
  identicon seeded from the stored id, else the label; the door's muted; the
  user glyph; the unrecognised placeholder and "Unknown"), one icon per case
  with its exact accessible name and a distinct shape, no inline phrase or
  note, saved-not-sent still in words; each icon's tooltip on focus, its
  popover on activation (a native button; the click stands in for Enter and
  Space, which jsdom does not synthesise), associated by `aria-controls` and
  `aria-labelledby`, Escape closing it with focus back on the button; each
  tooltip anchored to its trigger (the design `PopoverTrigger` forwards its
  ref, `src/ui/design/primitives/overlays/Popover.test.tsx`); no
  capability id and no unrecognised stored label in the DOM. A refused store:
  the compact banner with its lock, the full copy and reason behind the info
  button, no composer, actions or paging, content and drafts kept (the lock's
  name and tooltip), zero writes and no retry; the missing-subject copy kept
  distinct with its own icon; an open in flight when the refusal arrives
  never sends its first comment; recovery on a change event with the draft
  intact; two panels isolated. One announcement: the announcer present and
  empty before, the same node updated on the transition, the only live
  region holding the refusal, no alert for it while the refused append's
  outcome stays as non-live text, the info button outside it, unchanged on a
  repeat. Focus: moved to the info button only when this panel's focused
  control disappeared; kept when it stays, is in another pane or nothing was
  focused; not moved on a repeat; a retired request never refocuses a
  composer on recovery. Send intent: the info button focused with a visible
  ring and no tooltip after a mouse click on Send, keyboard activation of
  Send and Ctrl+Enter, each refused (Send's real `disabled` change, with
  the browser's blur to the body simulated because jsdom neither blurs a
  disabled control nor lets `blur()` leave one); no move after a Tab away,
  a click on blank space, focus to another panel or the window losing
  focus; dropped on success and on a task switch; its listeners removed on
  unmount. No tooltip when a closing popover restores focus, a second
  Escape not consumed, a deliberate Tab or hover showing it; one accessible
  name (no `aria-describedby` repeating it) on the relay, unrecognised and
  info buttons and the kept-draft lock. Recovery: focus to the heading
  from the focused info button and from inside its open popover (with no
  threads); kept on a surviving control; never across a task switch. An
  inactive window (Ctrl+Enter, then the window blurs; recovery with the
  window blurred) gets no move, now or on its return. A second port on the
  same subject neither recovers the previous owner's heading focus nor
  consumes its pending intent; the same port and subject still recover.
  Descriptions: the door's description id and text the same before, while
  and after its tooltip shows and after its popover closes, rendered with
  the button; two door triggers, two ids; no description on equal-name
  hints; every tooltip aria-hidden (no accessible `role="tooltip"`).
- `src/ui/features/comments/commentThreadsStyles.test.ts`: the stylesheet's
  load-bearing rules (the defined `--lens-warning` for the two warning
  icons, the popover's Lens focus outline, the container-based entry head
  with its 15.5rem and 7.25rem rules and the narrow alias wrap, the
  measured widths for a "TH-128#12" alias, Lens's ring on script focus and on the
  heading).
- `src/ui/features/comments/commentDelivery.test.tsx`: sending, over the
  real port and bindings with the fake backend and a host delivery double:
  the four picker defaults, cross-source identities, stale PM fallback,
  explicit agent and "Save only" overrides, the saved-row PM shortcut,
  presence words, no picker and the quiet reason without targets; sending
  then the receipt, with the exact wire calls, message and key; a refusal
  with its reason and Retry replaying the same admission, message and key;
  an unconfirmed or malformed answer recorded `unknown`; sending with the
  reply listener absent and without credentials; an accepted send whose
  receipt cannot be saved; the read-only latch; relay and historical door
  provenance; no send or retry on a closed thread.
- `src/stores/extensions/commentDelivery.test.tsx`: the host composition
  (targets by Fleet kind, owner stamp and source; Fleet names, stored-label
  fallback; exact-id assignee only; the three reasons and no runtime; the
  send through the link's own provider with the host-stamped provider id;
  a gone or changed link refused; a provider throw contained; a failing
  project read contained).
- `src/ui/features/comments/commentPopover.test.tsx`: the explanation
  popover opens with a positive collision padding.
- `src/ui/features/comments/commentDrafts.test.ts`: draft ownership.
- `src/ui/features/comments/useCommentThreads.test.tsx`: operation ownership
  across a port and subject change (new thread, append, close), busy through
  open plus first comment (no duplicate thread or append), coalesced
  recipient requirements, including after a failed read. Ported from the
  owner's review probes. The store-unavailable latch: from a read, a
  recipient read, a write and an older page; retained callbacks write and
  page nothing, with no polling; a refusal between the open and the first
  append; a stale, retired-owner or older-page success never clears it, a
  fresh refresh does; a malformed, throwing or mid-application recovery page
  leaves the published state and the dispatch latch closed (a readable page
  opens both); a superseded recipient or older-comments refusal latches
  while a superseded ordinary error is dropped, and recovery needs a read
  started after it; a retired owner's refusal never latches the current one.
- `src/ui/features/comments/reviewGate2.test.tsx`: the owner's two Gate 2
  review probes, verbatim (malformed recovery keeps both closed; a
  superseded recipient refusal fences the owner).
- `src/ui/features/comments/commentsBoundary.test.ts`: no host imports (tests
  included); wire field names (reply and snapshot names included:
  `reply_to_entry_id`, `reply_capability_id`, `local_reply_door`,
  `mention_ordinal`, `link_id`) only in the adapter, which reads the reply
  provenance names itself; the host door's exact named exports and no Action
  Board import of core comments around it; avatars drawn only through the
  design-layer `Identicon` from `@/ui/design/primitives` (no plugin
  exception).
- `src/runtime/agui/actionBoardDetailComments.test.tsx`: the real mounted
  consumer (the Action Board detail importing through `host.ts`, the door not
  mocked): the selected task's threads, switching tasks, the editor's draft
  through comment refreshes, nothing sent, a failing port. Sending end to end
  in the renderer: the detail, the host hook, the REAL Nexus project binding
  over a real `NexusUi` with only its backend invoke faked: an unassigned
  task sent to its PM, the assignee's agent preselected by exact id,
  the `nexus.dm_agent` arguments (agent id,
  name, the link's Gateway, the key and the complete message envelope), the
  receipt, then the agent's reply in the thread; an
  assignee that only names the agent not preselected, and a Nexus refusal
  shown with its words.

- `src/ports/comments/runtimeCommentsPort.test.ts`: wire arguments of every
  port call through the real bindings to a fake Electron backend; mapping of
  aliases, relay authorship and receipts; the five provenance cases (script authors retain their chosen names, door
  replies with their label, malformed door evidence, unknown sources and
  relays without evidence as unrecognised); the stored author id only on
  recognised agent rows (none on the user's rows, none without a stored id,
  never a capability or message id) and no stored label or id on
  unrecognised rows; typed errors, `store_unavailable`
  first whatever its reason says, a missing bridge still `unavailable`;
  subject keys; only comment verbs called.
- `src/runtime/agui/commentThreadsChangedDelivery.test.tsx`: real frame →
  decoder → bridge → port path, beside the three existing change events;
  `subject_deleted`; idempotent unsubscribe.
- `src/runtime/agui/runtimeEvents.test.ts`: decoding.

## Hosts

- The shared panel's `discussion` presentation uses the host's task heading
  and description. Each thread initially shows a “Discuss · N” disclosure,
  last speaker and a single-line preview. A “Close comment thread” icon on
  that line calls `closeThread`. A closed comment thread shows a muted Closed
  mark and a Reopen button that calls `reopenThread`. History, provenance,
  receipts and paging stay available through the disclosure. The composer
  can reply to an open comment thread while history is folded. Closing the
  last open comment thread hides the composer. Reopen restores its draft.
  New comment thread explicitly starts a separate discussion.
  The send button names the recipient or says
  “Save comment”. Change recipient opens the existing picker. Both presentations
  use the same target resolution, delivery, refusal and receipt handling.
- Task cards use the batched summaries above. The mark shows the count,
  last speaker's avatar and a plain-text preview on hover. An incoming
  reply on an open comment thread has the waiting-on-you accent. A closed
  comment thread uses the quiet mark even for an unseen agent reply.
  Reply-door authors retain their muted avatar and provenance label. The reader's local profile remembers
  entry IDs shown in a focused, visible detail. A later entry gets the new
  accent until seen. If storage is unavailable, the current window keeps
  read state in memory.
- The project page labels its tab **Threads**. The filter defaults to Open.
  The tab names the open count for assistive technology. Its badge counts
  individual open comment threads on current tasks, including moved tasks.
  Open, Closed and All filter the rows independently of the badge. Rows
  sort by latest message time, or by creation time for an empty comment
  thread. Each shows the task ref and title, a one-line preview, last
  speaker’s avatar, message count and age. A reply from an agent on an
  open comment thread carries the waiting-on-you mark.
  The badge and list share one subscription through
  `TaskDiscussionSummaries.useProject`. A row is a button
  (`aria-expanded`) that expands IN PLACE to its discussion, a region
  labelled by the row, and a second click collapses it; one row is open at a
  time, kept by the task and thread (or decision) id taken at the click. The
  panel is the task card's Discuss: `CommentThreads` (`discussion`) for the
  stored task, opened at the row's thread, sending through
  `useProjectCommentDelivery({projectId: the task's project, assigneeId})`
  with the same recipient rules (Owner 2026-11-25: reply without leaving the
  tab). The task reference on the row stays a separate link that opens the
  task in the project's Action Board tab at that thread. The project's
  decisions that have threads are rows of the same kind (`D-<n>`, question,
  message count and last speaker, latest line), read with
  `comments.decision_summaries {project_id}` through
  `TaskDiscussionSummaries.useProjectDecisions` (reread on decision thread
  changes; at most 200, said when more exist), expanding to the decision's
  discussion with the project's delivery; a decision with open threads is
  Open, one with only closed threads Closed. The badge adds the decisions'
  open threads and is unknown while either read is. A failed read says
  "Comment threads could not be read." or "Decision threads could not be
  read." with a Retry; a read still pending is never "No comment threads".
- First host: the Action Board task detail (`ActionBoardDetail.tsx`), subject
  `{kind: "task", taskId, alias: T-<n>, title}` taken from the stored task
  (not the unsaved draft), panel label "Task comments". Selecting another
  task switches the subject; threads, drafts and errors never cross tasks.
  Comment refreshes never touch the detail editor's own draft, and a failing
  comments port leaves the editor working.
- Decision host: `DecisionDiscussion` (`src/ui/features/comments/DecisionDiscussion.tsx`,
  exported from `@/ui/features/comments` with `DecisionDiscussionProps`),
  props `{decisionId, decisionRef, projectId, delivery?}`. It is the task
  card's Discuss for a decision: a "Discuss" control (`aria-expanded`,
  `aria-controls`) whose name says the decision's open comment threads from
  `listDecisionSummaries` ("Discuss D-12, 2 open comment threads"; "no
  comment threads"; "no open comment threads" with the quiet closed mark),
  and, once opened, the shared `CommentThreads` in the `discussion`
  presentation, label "Comments on D-<n>", subject `{kind: "decision",
  decisionId, alias: decisionRef, projectId}`. While the summary is being
  read the control shows no number ("reading comment threads"); a failed
  read shows "?" and "comment threads could not be read", never "no comment
  threads". A read for an earlier decision or superseded by a newer read is
  dropped; it rereads on decision changes of that decision and on external
  appends, never on receipts or recipient changes. The panel stays mounted
  (hidden) while the host shows the same decision, so its drafts survive
  closing; another decision starts closed. The decision id and shown project
  are captured with the subject when Send is pressed, and the backend
  re-checks both inside the open's transaction: another project's decision
  refuses in place ("Could not start a comment thread." with "D-<n> belongs
  to another project"), a gone one says "Not saved: this subject no longer
  exists." and turns read-only; either way nothing is written, admitted or
  sent and the draft stays. Sending: the host passes
  `useProjectCommentDelivery({projectId})` as `delivery` (core comments
  cannot build one), so who it goes to follows the panel's explicit-choice
  rules above, as for a task (a new thread's or an empty thread's default is
  the project manager as "Add <name> to thread and send"; a decision has no
  assignee). Without `delivery`, comments are saved only.
  Mounting it in an extension means adding `DecisionDiscussion` (and, if
  needed, `type DecisionDiscussionProps`) to the comments door in `host.ts`
  and to the exact list in `commentsBoundary.test.ts`.
- Decision note sender: `useDecisionNoteSender({decisionId, decisionRef,
  projectId, delivery})` (`useDecisionNoteSender.ts`, exported from
  `@/ui/features/comments` with `DecisionNoteSender`,
  `DecisionNoteSenderInput`, `DecisionNoteSendResult`) returns `{ready,
  recipientLabel, recipientKey, registers, note, send(text, expected?)}` for
  a host with its own note box. `recipientKey` is opaque, bound as the
  panel binds a pick (link, identity, row): send or add, the default's link
  id, its exact identity (project, kind, source, target id), the thread it
  goes to (empty for a new one) and the registered row (empty when it adds
  them), NUL-separated; null for nobody. A host holds it from the click and
  passes `{recipientKey}`: when the key at the call differs (another agent,
  someone where there was nobody, the same agent now to be added, a link id
  re-pointed to another agent, a recipient removed and added back as a new
  row, another thread), `send` returns "Not sent: who this goes to
  changed after you clicked. Nothing was written." before any thread, append,
  registration or delivery; the target compared is the one the call then
  uses, and the store's expected links and membership refuse any later
  change. It is the panel's first comment and Send on the panel's own owner
  (`useCommentThreads` for the decision subject): the default is the shared
  `defaultDecision` (`recipientDecision.ts`, which the panel's composers
  use when nobody chose) on the decision's most recent open thread (older
  pages read until one is found), else as for a new thread; it sends
  through `appendTo` or `startThread` with the click's authority and the
  panel's `CommentSendIntent` (registered rows, the host's current roster
  check), so every explicit-choice rule applies unchanged: the exact link id
  and identity on every new registration and admission (`expected_links`),
  the membership proved before each (`expected_membership`), the local
  generation fence, and the store's in-transaction refusals
  (`comment_link_changed`, `comment_membership_changed`). `onSent` on the
  intent hands back the send's own outcome. `registers` is true when the
  send also adds the recipient (the button must say "Add <name> to thread
  and send"); `note` says why there is no default (several on the thread,
  an unreadable membership…). `ready` is false until the discussion, its
  membership and the delivery's defaults are read and a default stands (a
  failed read is never "nobody"). `send` uses what was shown at the call;
  it refuses with nothing written when not ready, when the shown open
  thread is in another project than shown, or when the open is refused
  (another project's or a gone decision, re-checked in the open's
  transaction); else it reuses that thread or opens one, appends the note
  and sends it; a link or membership changed since it was shown leaves the
  note saved and sends nothing. Results: `{ok: true,
  threadRef}` only for a recorded `accepted_by_bus` (or an earlier accepted
  admission); `{ok: false, saved: true, message}` for a saved note not sent
  (the provider's reason, or no recipient: "Saved as TH-n#m. Not sent to an
  agent…"); `{ok: false, saved: false, message}` when nothing was saved
  (`useDecisionNoteSender.test.tsx`).
- A ticket or decision discussion can be opened from prose or an inline code
  span using its address, such as `T-355/TH-194` or `D-8/TH-9`. A bare
  `TH-194` opens the discussion when the alias resolves to a ticket or decision.
  The chip verifies the thread’s stored owner and opens that owner’s side tab
  with the requested thread selected, including above a maximized chat.
  Reopening an address selects its thread and expands its history. Switching
  between threads of the same decision preserves each thread’s unsent reply.
  When opens overlap, the latest click selects the thread. The hover preview
  follows new comments in the active runtime. A failed read shows that the
  latest comment is unavailable. A successful read with no authored comments
  shows the empty state. Fenced code, Markdown links and relative filenames
  keep their original meaning.
- Decision comments in the Nexus chat: a `message-thread` envelope of type
  `decision` with id `D-<n>/TH-<m>` draws as the task's comment tile (same
  glyph, "comment" lane, sender, `D-<n> · TH-<m>` tag, Markdown body, no
  commands shown). Its `D-<n>` button ("Open decision D-<n>, comment thread
  TH-<m> in a side tab") opens the Action Board's `action-board-decision`
  right-panel tab (`{decisionRef, threadRef}`, restorable): the decision read
  by `projects.lookupRef`, its threads in the `discussion` presentation with
  the requested thread expanded and a live composer, delivery from the
  decision's own project; an unknown decision says "Decision D-<n> is
  unavailable.", any other address "Decision discussion unavailable.". The
  row carries `metadata.decisionDiscussion` (never `taskDiscussion`), is
  quoted "in comment thread D-<n>/TH-<m>" and offers no list item replies.
  A decision type with a task id, a task type with a decision id, another
  type, an extra field or a malformed envelope stays plain text
  (`decisionDiscussionTile.test.tsx`, `ActionBoardDecisionSurface.test.tsx`).
- The door: bundled extensions reach the panel only through the extension
  host boundary module `src/ui/extensions/host.ts`, which re-exports by name
  `CommentThreads`, `TaskDiscussionSummaries`, `TaskDiscussionMark` and the public types `CommentThreadsProps`,
  `CommentSubjectInput` and `CommentRange` from the core comments public entry
  `@/ui/features/comments` (no `export *`). The Action Board imports only that
  door; `check:ui-architecture` still refuses `@/ui/features` imports from
  `src/ui/extensions` with no exception added. This is the existing bundled
  extension boundary, not a new `@lens/plugin` or manifest-plugin grant:
  manifest plugins get nothing new. Core comments code depends on no host.
  `commentsBoundary.test.ts` guards the door's exact names and both
  directions.
- The delivery door: `host.ts` also re-exports by name exactly one hook,
  `useProjectCommentDelivery`, from the extension host's
  `@/stores/extensions/commentDelivery` (bundled extensions only; not a
  plugin grant). The Action Board passes its result to `CommentThreads` as
  `delivery`. Core comments code imports no extension host, project
  integration or plugin module (also guarded in `commentsBoundary.test.ts`,
  which now also lists the send-side wire names among those only the
  adapter may name).
- The Files reader (`src/ui/features/explorer`, door
  `@/ui/features/comments/fileReader`), rendered Markdown only. Subject
  `{kind: "file", path, placement?}` keyed by the absolute path; a new thread
  needs `placement` (`startLine`, `endLine`, `block`, `anchor`, `quote?`).
  Thread views carry `location` (placement plus where it is now: `state`
  `placed`/`edited`/`drifted`, `changeAlias`). `SourceMappedMarkdown` wraps
  each rendered top-level block in a plain element with `data-source-start`,
  `data-source-end` and `data-block-kind`; `FileCommentMarks` draws, in the
  reader's right gutter (absolutely placed, never moving the document), a
  counted mark beside each block with comments (avatar of an agent's last
  word, warning tone when drifted or edited) and an add mark on the block
  under the pointer. Each Markdown list item also has its own margin control.
  It saves the item's source lines, including continuations and nested items,
  as `list_item`. The whole-list control saves `list`. Each discussion opens
  on its own target, including when both cover the same lines. On file edits,
  every open thread (including `list_item`) re-anchors by its saved anchor
  text so moved lines follow their text; if the anchor text is gone, the
  thread stays visible in the margin and panel as Outdated with its original
  quote/excerpt, pinned near its old position (or at the top of the margin if
  the file has no blocks left). A thread only disappears from the open marks
  when explicitly closed. Highlighted words retain their quote and exact
  source range.
  A Markdown table row is one source line, so each
  rendered row (the header row and body rows, never the delimiter; in a list
  or quote too; not an HTML table's) also carries `data-source-row` (its line,
  from the renderer's position of the row in its block) and is a section of
  its own with the same marks beside it: a row comment is the same `file`
  placement on that line (`block` `table`, the row's source as `anchor`),
  relocated, edited and drifted by the same anchors (C39). Each Markdown
  `table` also carries its own source lines (`data-source-table-start`/
  `-end`, its delimiter included), so a table inside a quote or a list is a
  section of its own over those lines, also when they are all of the
  container's, and a table with no body rows still spans its delimiter. A
  thread stored as `table` shows on the row its first line is, except
  several lines from a header row down, which are that table's while they
  stay within it (else the block's); a thread stored with another kind (a
  whole quote or list) is its block's even on a table's lines. A table's own
  marks sit at its bottom edge, and no margin control covers another or a
  cell (a wide table scrolls sideways in its own box; the selection's
  Comment button stays inside the document). Words selected across rows of
  one table, or Shift (Shift+Enter) on another row's mark, place a comment
  on those rows' lines; the open thread's rows are highlighted. Rows are
  placed exactly, as the code view places lines (`exact`, with `rendered` so
  the panel still groups by section): the anchor is the rows' full saved
  text, and lines too long to store whole, or the line a cut-short preview
  ends inside, are refused with the draft kept. Each placement picked in the
  rendered view has an identity of its own (`choice`: exact rows, a whole
  section or words in a block, with the full source text of its lines as its
  evidence, kept apart from the stored anchor, which may be cut), and drafts
  and recipient choices are kept by it: by that one occurrence, never by
  line numbers or by identical text, so exact rows and a whole section stay
  apart on the same lines. Choices belong to one reader's visit of the
  file: its host's focus carries them, above the view switch, so a view
  switch keeps them while the panel stays, two readers of one file never
  share or retire each other's, they end with the visit, and a new comments
  owner (port) retires them. A refresh moves a choice only where the
  unchanged lines at the start and at the end of an edit put it, taken both
  ways (the longest unchanged start, and the longest unchanged end), and
  only when its full text is there; where the two put it in different
  places (an inserted or removed twin beside it: one survivor proves
  neither original) or neither does (its lines were edited), it is lost:
  nothing searches for its text or guesses
  between twins, and no later look proves it again. A lost choice comes
  back only through the person's own pick of its text when it is the one
  lost choice of that text (several: none), and never two old choices onto
  one place. Only a pick (a click or a selection) may bring one back: when
  the display follows a thread (a panel opened on it, or a thread asked for
  by another view), the thread is shown by its alias where it is now, but
  a new draft in that panel keeps the panel's own choice and its own proof,
  so following never authorizes a new thread. While its rendered structure is missing (a table put in a
  fence) it is not proved. Unproved, lost or unknown, it stays as chosen and
  the panel refuses a new thread until the person chooses again; a choice
  proved on another document than the one shown (a change while the margin
  was away) is refused too. The code view's exact lines are not converted on
  entering the rendered view: they keep their draft and their own checks. At
  save the placement taken at the click must still be the same, proved
  choice when the check ends, and for rendered rows the fresh read must be
  the very document shown; otherwise nothing is opened and the draft stays. Words selected inside one block show a Comment button
  beside the selection; it places a highlight comment on the lines holding
  the words (markup characters ignored; the whole block when they cannot be
  placed) with the exact `quote`. Open, located comments with a quote stay
  highlighted (CSS Custom Highlight API, no element added); clicking the
  highlighted words opens their thread. A mark opens `FileCommentPanel` in the reader's side
  pane: the block's threads through `CommentThreads` (`presentation:
  "discussion"`, `marks`, `threadFilter` to that block, `scope` per placement), a
  line per drifted or edited comment with its original anchor (a warning or
  pencil mark; the word is its hover and spoken text). Section paging skips
  non-matching file pages in one click (bounded), probes the live store below
  the exclusive cursor (`ref_number < before`) to suppress dead "Show older
  comment threads" buttons without relying on stale margin snapshots, retires
  in-flight scans on section switch, restricts recipient enrichment to matching
  threads with bounded concurrency so the shared Python bridge keeps write
  headroom, and moves keyboard focus to the newly revealed thread or heading
  when removing the final pager without stealing focus moved elsewhere. `marks` density
  (`CommentMarksProvider`, opt-in, off for the Action Board) folds words that
  repeat a mark into it, keeping each as hover and screen-reader text: the
  folded summary is a count pill, the last author's avatar and two lines of
  its text; the thread head drops Open and the count; the user's name folds
  into the avatar and the comment alias into the time's hover; Not sent,
  Retry and Details become a warning, retry and info mark; an unsent
  comment's send shows the target's identicon; Send shows a send mark and the
  target's name; the saved line is spoken only. Below a 44rem `file-viewer`
  container (the side panel) the panel reflows under the document, both full
  width, the panel growing up to 45% of the height. On Gateway mobile
  at 760px or narrower (T-1300), the same panel opens as a bottom sheet
  above the file without resizing or remounting its reader. `useFileComments`
  lists the file's threads and calls `observeFile` on open, after a thread
  opens and every 3 s while visible with comments; a change reloads the shown
  text. Delivery is the project the file belongs to as `observeFile`
  reports it (C39: a document in a project's own Nerve Center folder
  belongs to that project whatever project is active; else the project
  whose linked folder holds it) (`useProjectCommentDelivery`). Only a
  successful answer that the file is in no project (`projectId: null`)
  permits the fallback to the window's active project (the projects rail's
  `activeProjectIdForRail`: the main surface's project, or its chat
  session's), with its manager preselected, and a new thread's subject then
  names that project (`projectId`). A failed observation, an answer that
  does not say (`projectId` undefined) or a port that cannot observe is not
  "no project": the reader keeps the last answer for the file, and before
  any answer it offers no agent. With neither project, comments are saved
  here only. A saved comment of a thread with no project (TH-9) is sent
  like any saved comment: tick an exact agent of the file's project, then
  its "Send TH-n#m to <name>"; the store adopts the file's owner (C39).
  `FileChangeLog` (the same side pane, opened from the
  reader's toolbar, the panel header or a drifted comment's `FC-<n>` chip)
  lists `listFileChanges`: when, +added/−removed, the bounded diff, and a
  chip per comment the change moved, edited or drifted that opens it.

## Known limits

- The decision Discuss is not mounted by any surface in this slice (the
  Projects Decisions tab mounts it next). Its running-app and real-agent
  checks are pending.

- The mounted thread, board marks and compact tile have jsdom coverage.
  The outgoing Nexus message was verified live before the command fields
  were added. A real agent running the embedded command against an open
  desktop board still needs end-to-end verification. Visual review (the rows at 117,
  216 and 314 px panels, the rings on the info button and the heading),
  real keyboard and mouse use (Send's focus loss on disable, the second
  Escape reaching the host) and real screen-reader output (one name per
  button, the announcer with focus moving at the same moment) remain
  acceptance gates, not test claims.
- The copy is the owner's except one new short string, provisional:
  `STORE_DETAILS_LABEL` ("Why comments are read-only"), in
  `commentFormat.ts`.

In full and card discussions, a recognised agent’s name, avatar and preview actions open the thread project’s Fleet chat. The stored relay author ID must match a single project Fleet target, including across Gateway sources. For a local script that recorded its speaker name as its ID, the stored link label and live Fleet label must both match that name uniquely. In both cases the link must already have existed when the comment was written. Missing, ambiguous or replaced links leave the author display-only. A stored recipient also requires its exact source and target. Provenance and recipient-editing controls retain their own actions.

### Ticket and decision reference peeks

A resolved ticket or decision peek reads the subject’s summary for its comment count.
Opening Discussion reads up to two newest entries per thread through the comments
port. Multiple threads offer an explicit thread choice and older-thread paging.
The selected thread’s last two entries show their stored author and time. The
single reply field appends a local comment to the exact thread. On an open subject
with no threads, the first Post starts the discussion. Opening a peek or its
discussion never creates a thread. A closed subject or thread retains readable
history. Posting requires an open destination. A committed append shows Posted.
The full discussion owns recipient selection, explicit agent sending and delivery
receipts. A failed append retains its draft. If the first thread opened before
the append failed, retry uses that thread. Switching subjects or comment-store
owners starts a separate visit. Clicking the Discussion toggle, tabbing out
with a draft, or a temporary alias lookup failure preserves the text for the
same resolved subject and runtime. Escape in an open discussion discards
its active unsent reply and returns focus to Discussion. A second Escape
returns focus to the chip. Other threads keep their drafts. A pending post
retains its text until its receipt arrives. If a peer opens the first thread
while a reply has no destination, its author must choose a thread before
posting the draft.

### Compact discussion in expanded subject rows (T-388, T-572)

The bundled `InlineSubjectDiscussion` host door reuses the reference peek's
compact comment reader and reply implementation for decision rows and reference
peeks. It resolves the exact task or decision subject, reads the count without
opening a thread, and creates a first thread only when the person posts.
Needs you ticket, install and discussion rows host the Ticket Rail's
`CommentThreads` (`presentation="card"`) with `useProjectCommentDelivery`
(including `askerId` for exact-id asking-agent preselection), giving recipient
selection, explicit C40 delivery and receipts in place while keeping no-project
tickets honestly save-only (`NO_PROJECT_REASON`). `SubjectDiscussionProvider`
owns both compact-discussion and `CommentThreads` UI state (unsent drafts,
explicit recipient choices and selected thread state) for the current runtime,
comments port and subject above collapsible row and inspector boundaries.
Collapsing a row or switching inspected rows keeps each subject's unsent draft
and recipient/thread selection; changing runtime, comments port or subject
fences it so drafts never bleed into another owner. For
`InlineSubjectDiscussion`, Escape clears the active unsent draft, closes the
discussion and returns focus to Discuss before the surrounding row can close.
Existing multiple-thread selection and write-refusal behavior apply. A
discussion closed by a decided decision accepts a follow-up reply, reopening
that discussion only. The answer and decided state stay intact (T-392).

The bundled `useDecisionOutcomeSender` door uses the project's existing C35
provider delivery to tell the kind-qualified asking agent directly. It does
not append a discussion comment or register discussion membership. C43 freezes
the current answer, exact linked recipient, message and idempotency key before
sending; accepted-by-bus receipts never imply the recipient read the message.
Failed/unknown receipts retain the frozen message for a retry. Identity ids
are canonical ids (for Nexus, the runtime link's agent target id), never names.

### Ticket references inside chat (T-454, Owner 2026-11-27)

The shared ChatPanel selects right-rail activation for ordinary ticket-chip
clicks in all chat adapters, independent of the active project or a mounted
Action Board surface. The chip first uses the registered ticket opener, then
its actual layout's canonical task door. Explicit alternate gestures and the
context menu retain popup activation. A host without a layout falls back to
its overlay/navigation path rather than silently dropping a rail click.

A detached NativePaneWindow advertises popup ticket presentation because its
ephemeral layout does not draw a rail. It mounts the shared reference overlay
host; a chat chip opens a visible ticket there instead of mutating invisible
layout state. An overlay ticket waits until its popup host has mounted and
registered. A navigation-only host uses the same Go to board destination when
both overlay and layout decline the click.

T-454 lookup-failure correction: host rail availability is explicit. Detached
panes do not offer a right-rail reference action for their structural layout.
A failed ticket lookup stays in a visible shared dialog with Retry; it does
not close the overlay into an invisible rail. Retry refreshes the alias cache.

## Files review layer

Image and HTML files keep `FileReviewHost` via the Files `Review file` and
`Review elements` controls respectively:
a numbered region or text selection owns a discussion, the page and notes rail
share selection, filter, resolved state and shown version, and HTML text edits
can be discarded or saved as a new version. The frozen local HTML rendition and
text hit map are captured inside an isolated desktop renderer.

PDFs open directly in one unified surface (`PdfFileViewer`) combining manual
editing, inline/ambient AI asks (saving dirty edits fail-closed before agent
dispatch), beside-mark comments, on-document tracked AI suggestions, and a
unified undo + version history drawer (`PdfHistoryDrawer`) without a separate
Review mode switcher. Pending tracked suggestions render by stable original
page identity (`origin === "source"` + `sourceIndex`), flag and refuse stale
`base_hash` or deleted-page targets, stay out of saved PDF bytes until
accepted, and commit durable `accepted` status atomically in
`comments.review_record_save` only after the C30 binary save succeeds (with
rejections serialized by a per-suggestion sequence fence). Full-PDF candidate
loads (version restore and `pdf_patch`) pre-validate candidate bytes before
replacing live state, refuse when unsaved local edits exist, and preserve
disk-baseline signature and encryption protections. Legacy overlay versions
(`edits.length > 0`) cannot be restored as raw PDF bytes.

**Send marked pages** (T-1035) sends one message with the visible, open unsent
PDF marks in their actual pin order. It uses the selected owner or project's
linked recipient. Same-machine sends capture only the visible document area in
the workbench, with the numbered mark boxes and rendered drawings/highlights,
without the toolbar, thumbnails, comment card or floating edit controls. PDF
edits are saved and their exact rendition recorded before dispatch. An off-machine
recipient receives the comments with an explicit image-not-delivered status.
Retry uses the already prepared message and image reference without taking a
new capture or changing owners.

The HTML **Send visible notes** action uses the same one-message contract and
clips to the rendered HTML document, excluding the editing controls and notes
rail. Older renditions remain available to inspect but cannot be sent by this
action. HTML replies return a revised review rendition, not an in-place PDF
tracked suggestion. Image review retains its existing text sends.

Saving a note writes locally. Send uses the chosen linked agent in the file’s
project and freezes the admitted audience for retries. A bus receipt shows
the note awaiting a return. A version-bearing reply to that discussion makes
the return available to inspect, accept, or follow up. An edited anchor
can be kept against the newer rendition.

## Synthetic file ownership and batch send (T-660)

The Files reader exposes a one-click `Owner` chip (`FileOwnerChip`) in the
header and a Batch Send Bar (`FileOwnershipBar`) when unsent drafts exist,
backed by `CommentsPort.getFileOwner` / `setFileOwner` / `listFileUnsent` /
`prepareDeliveryBatch` / `recordBatchReceipt`:

- **Exact owner resolution:** when a stored agent owner carries a persisted
  exact `recipient` identity, `resolveOwnerTarget` matches only that exact
  linked target and fails closed (`null`, showing "Owner not found") if it is
  retired or unlinked rather than guessing a namesake. Handle-only lookup is
  reserved for genuinely unbound legacy `.mockup-owner` records and requires a
  unique match within the active project's linked targets.
- **Individual compose vs Batch Send:** when ownership has settled to a live
  linked agent owner, `useFileOwnership` sets `askerLinkId` to that owner so
  individual comments default to it; when settled as human (`Owner`),
  unassigned, or owner-not-found, `ownerDelivery` clears automatic PM/assignee
  defaults so individual comments never auto-ping an unintended agent.
- **Safe batch delivery:** `sendFileCommentsBatch` validates the 20,000-
  character send limit before admitting any entry, reads full recipient context
  (`listRecipientContext`, including removed tombstones) to prepare
  `expectedMembership` identically to individual C40 Send, admits each eligible
  unsent entry under C39/C40 preconditions, ratifies or replays one immutable
  durable batch via `prepareDeliveryBatch` (skipping `delivery.send` when
  already `accepted_by_bus`), delivers one Nexus DM with the bounded
  `[A-Za-z0-9._:-]{1,128}` key, and records one atomic batch receipt across all
  members via `recordBatchReceipt`.


### Owner selection for standalone Editor files (T-1034)

The Editor uses the same `FileOwnerChip`, `useFileOwnership` controller and
persisted `file_owners` record for comments and review prompts. Once the file
is confirmed outside all project roots, the picker offers current local and
peer agents from the provider's roster, including agents with no project
link. Peer labels include the node. The file's explicitly assigned owner is
the default for sending comments and edit requests. There is no implicit
choice of the first agent or the active project's manager. The owner follows
the file path when switching tabs or reopening a document.

Sending through a roster owner does not change thread membership. Unassigned
and human-owned files still accept local notes. An unresolvable stored owner
stays named but does not route a send to a namesake. Already admitted comments
keep their original destination. Individual Retry looks up that frozen exact
endpoint in the live roster, not the new-send choices, and reuses its original
message and dispatch key. Existing review pins on external files keep the
project and exact audience recorded on their threads. The file-level owner
only routes projectless sends, regardless of the active workspace. Files in
project roots retain their existing picker and project-authorized delivery.
