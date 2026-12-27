# Comment threads UI and port

Ticket Brief embeds the shared thread, retaining drafts across section switches.
The host may contribute a per-entry action to writable card threads. Board
uses it to open a draft follow-up with source, project and track. Only the
operator-confirmed Create writes the ticket and manual link; opening the
draft does not change the thread or send a notification.
An optional voice contribution inserts dictation into the draft, never sends it.
Phone thread and file comment fields support the same action.
Insert at the captured selection only in the unchanged draft. An intervening
edit or change of target invalidates the capture. Keyboard composition stays
native. The mic never invokes Save, Send or mention delivery.
An unedited dictated draft carries the main composer's bounded voice context
on each recipient's Nexus DM, outside the saved thread envelope. Manual edits
clear that context. Save only never requests cleanup.
File chips use shared type colours and glyphs in threads, chat and tickets.
Path inference affects presentation only; review verdicts require explicit data.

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
| `addressEntry(entryId, [{recipient, label, agentId?}])` (optional) | `comments.address(entry_id, [{recipient, label, agent_id?}])` (wire `comments.entry_address`) |
| `recordReceipt(snapshotId, receipt)` (optional) | `comments.recordReceipt(entry_recipient_id, {state, provider_id, message_id} or {state, detail})` |
| `subjectKey(subject)` | the backend's key: task id, decision id, file path, or `"<projectId or empty>:<path>"` |
| `subscribe(listener)` | the change event below; idempotent unsubscribe |

- `createRuntimeCommentsPort(runtime.comments)` in `runtimeCommentsPort.ts`
  is the one adapter and the one file that names wire fields. A change to the
  C39 wire shape is a change to that file only.
- The adapter consumes the runtime `comments` namespace only. Core comments
  code imports no Action Board, Nexus or plugin code.
- A subject is `{kind: "task", taskId, alias?, title?}`,
  `{kind: "decision", decisionId, alias?, title?, projectId?}`,
  `{kind: "element", owner, elementId, projectId, title, link}` or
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
  `DeliveringCommentsPort` with both). `addressEntry` sends the recipients
  the renderer resolved at Send (each its exact identity, label and agent id)
  and maps the result to `{entryId, entryAlias, recipients: [{snapshotId,
  recipient, label, deliveryState, message}]}`, one per distinct recipient in
  the order asked. It records data only; the renderer hands each message to
  Nexus and records Nexus's answer with `recordReceipt` ( simplified).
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
   out of visible labels. There is no target picker: who receives a send is
   the recipients from the shared entry rule ("Sending to an agent").
6. No pending send and no automatic replay: reopening a thread sends nothing
   and queues nothing; a send happens only on the person's Send (with a
   target shown) or a surface's Send of saved notes; there is no Retry. Nothing in the
   UI calls a relay verb.
7. Provenance is shown by the port's five cases and nothing else, visually:
   every comment shows an avatar and a name, then at most one provenance
   icon, then its time and alias. No provenance phrase or explanation is
   inline in the row.
   - Avatars are decorative beside the name. The user: a neutral user glyph
     and the stored name. In the Project Threads conversation, local placeholder
     names use the same verified project operator as the thread list and
     contributors, falling back to “You”. This changes display only.
     Script, relay and door replies use the shared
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
   In the Files reader a draft outlives its panel, the file shown and the pane:
   the comments of that file list it as "Not saved yet" and lead back to its
   place.
   Every kept draft also outlives Lens (`src/lib/unsentText.ts`): the text, its
   place, the open discussion and the message it answers. The same holds for a
   note on a pin (`reviewNoteDrafts.ts`) and an update on a ticket. It is written
   as it is typed, sent by no one but the person, and forgotten once it is saved
   or cleared. Each window keeps its own; a window that still runs keeps its text
   to itself, and what a closed one left joins what is there, never replaces it.
   A phone keeps nothing after a restart, and neither does the reply field of a
   preview card.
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
      A refusal during the shared first save blocks subsequent delivery.
      On ports with separate open and append operations it also prevents
      the append after the open returns. Writes already dispatched keep their actual
      result; nothing is resent, retried or polled. Loaded threads and
      comments stay; drafts stay, shown read-only as kept text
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
    Shared ports save the discussion and first comment with one
    `openWithEntry` call. An unchanged draft at the same placement reuses
    its request ID after failure. The outcome reaches its owner. Open plus
    first comment is one operation: the owner's start lock and
    `openingThread` (the New thread composer's busy state) hold until the
    first append settles, and a second start while one is out is refused.
    Coalesced refreshes keep the strongest requirement asked for: a
    recipient change that arrives during a read is served by the trailing
    read, and survives a read that failed or was dropped.

## Sending to an agent

Project plan and code-diff notes use their existing project comment store,
not the C39 thread store. Their own runtime owner notification is unchanged.
Resolve explicit mentions on submission, dispatch via the project delivery
port only after the save succeeds and report unreachable names without
reposting the note. Never forward the selected quote as authored text.

The person sends a saved comment to one of the subject's linked agents; the
agent receives the C39 message-thread envelope in an ordinary DM. The agent runs the embedded script command to post a reply directly to
that discussion (rule 7). Core comments code never imports a
provider: the host passes a `CommentDelivery`
(`src/ports/comments/CommentDeliveryPort.ts`):

- `loading`: true during the first read of the project's links and
  designation. A composer keeps its draft editable while it waits for a
  owner, including the thread's initial recipient read.
- `targets`: the subject project's linked agents, each `{linkId, label,
  recipient (the exact runtime-link identity), state}`; `state` (online,
  offline, unavailable, unresolved) is shown, never a reason to send or not.
- `ownerLinkId`: the subject's OWNER while it is a current target (exact
  target id; names never match), else `null` (Operator 2026-12-10). A task's
  owner is its assignee (the ticket's "Owner"); a decision's is its asking
  agent by exact project target ID. Only a decision without asking
  metadata defaults to the project manager. Explicit non-agent, unavailable and
  ambiguous requesters do not redirect to the manager. For files, use the assigned file owner (Files threads, Files HTML and
  PDF review, Mockups). It replaces `askerLinkId` and `assigneeLinkId`
  (retired 2026-12-10, Operator's routing rule). The Action Board's Owner picker
  (task detail and new task) stores a linked agent by its exact target id
  (`linkedTicketOwners`; an id that is not exactly one target's is not
  offered) and shows it by name, so a task given to an agent there has that
  agent as its comment owner ( r2); an assignee stored by name only is
  no owner, on a projectless task too ( r3: exact ids only, never a
  name, also for the ticket-close notification). Every view that shows a task's owner (the owner chip and frame
  header, the list's owner column, its filters and its grouping, labelled by
  name and keyed by id, board cards, subtask and related-ticket rows, the
  ticket peek) reads the stored id through the one resolver
  `ticketOwnerDisplay` with the project's `linkedTicketOwners`
  (`ticketOwnerNames.tsx`): a linked agent's name; a plain stored name as is;
  an agent id no linked agent has reads "Unknown agent", the id only on hover
  ( r2.1).
- `projectManagerLinkId`: the C41 designation's row id when its project,
  kind, source and target id match a current delivery target, else `null`.
  It marks the manager in the @ list; it is no default (a decision's owner
  is supplied as `ownerLinkId`).
- `unavailableReason`: why there is nothing to send to, else `null`.
- `storedRecipientLabel(recipient)` (optional) reads the exact link's saved
  label, including when its delivery provider is unavailable.
- `send(target, {text, key})` → `{status: "accepted", providerId,
  messageId}` | `{status: "refused" | "unknown", reason}`.

Behaviour (`CommentThreads`, `useCommentThreads`, the one send path
`src/ui/features/comments/sendComment.ts`; each line tested). **Simplified per
Operator 2026-12-10:** "this is just supposed to be a parser: check how
many are mentioned, send them all in nexus." Lens parses, records and hands
over; delivery, queueing and retry are Nexus's.

1. Offered only with a `delivery` and a port that can send (`addressEntry`
   and `recordReceipt`; `canSend`), and only on an open thread while comments
   are writable. Sending is independent of the legacy reply listener and
   credentials.
2. **Who a comment goes to, for EVERY comment surface** (thread comments in
   ticket and decision discussions and in Files threads, projectless file
   threads, replies, decision Discuss notes, file-reader drafts, and review
   notes in Mockups and Files HTML and PDF):
   - **Use the [entry recipient rule](comment-threads.md#entry-recipients).**
     Show the recipient list below the draft, for example “to @reviewer and @Designer”.
     A new ticket, page or file comment defaults to the owner unless it starts with a mention.
     New decision notes always include the owner, even with a leading mention.
     Review notes keep the assigned reviewer or the recipient selected in the review picker.
     An explicit reply addresses the author or, for one's own entry, its saved recipients.
     All mentions add recipients once. Missing identities never fall back to the owner.
   - **Resolved at Send, from live data.** When Send is pressed, the host's
     CURRENT delivery (its live roster and links, read through a getter or
     ref, never a copy captured while typing) resolves every name
     (`resolveCommentRecipients`). "@reviewer" goes to whichever agent is reviewer in
     live data at that moment (a live agent: state `online` or `offline`). A
     name that is not exactly one live agent is not sent and the comment says
     "@reviewer isn't a live agent." (or that it matches more than one). The owner
     is checked by its exact id: an id that is not a live agent now gets
     nothing and the comment says the owner isn't reachable. Names never
     stand in for the owner. Nothing pins an @name to an id before Send: the
     draft mention bindings ( r2) and the Discuss "an agent you
     mentioned is now a different link" warning are retired. The delivery's
     roster and Fleet names are invalidated by their providers' change events
     (`useProjectLinkedTargets`, `useProjectCommentDelivery`), so the value
     read at Send is current.
   - Show the owner chip only when the owner is a recipient. Do not add an
     owner prefix to an explicit reply. Save the parent address with the reply.
   - **One mention tokenizer.** `mentionSpans` in
     `src/ui/features/comments/CommentMentions.tsx` (with `MENTION_START` and
     `MENTION_END`) decides the chips and the parse alike: an "@" at the
     start, after whitespace or after an opening bracket or quote (so "(@ray)"
     counts), matched case-insensitively ("@RAY"), and not followed by more
     name characters (an email, or a dotted name like @reviewer.ops@other-computer, is
     not a mention). `mentionedNames` adds bare @names no agent has by the
     same rules, so an unknown name is reported rather than dropped.
   - **No sticky thread membership.** Mentioning someone never adds them for
     later comments, and no thread row decides who a comment goes to. There
     is no recipient picker, no Remove or Leave control and no "Add & send".
   - The Send button names this comment's recipients as the live data reads
     them while typing (a preview only; the send resolves again at Send);
     with nobody, it saves ("Save comment"). With no delivery host (or a port
     that cannot send), Save works whatever the read says.
   - The @ list offers the project's linked agents (the manager first and
     marked), then live Gateway agents not linked to the project
     (`rosterTargets`, "direct · not in project").
   - When the host supports local agent replies only (Windows), show
     each linked computer agent that cannot reply before Send. Skip
     those agents before addressing the entry. Save the text and send
     to all other resolved recipients, including human recipients.
   - Project comment bodies may link to a peer agent on that project's
     bound Gateway. This is a read-only reference lookup with exact
     chat navigation, not a mention or a route.
3. **The send** (`sendComment`): the comment is saved (unchanged rules 3, 4,
   8), then ONE store write, `comments.entry_address` (C39), records who it
   goes to and returns each recipient's message-thread envelope; then ONE
   ordinary Nexus send per recipient, owner first: `delivery.send(target,
   {text: envelope, key})`, the same per-recipient provider DM Lens uses to
   message an agent. The text only: no screenshot or attachment on any
   surface (screenshots are , to be rebuilt on this send). Nexus's
   answer is recorded as that recipient's receipt (`comments.receipt_record`:
   `accepted` → `accepted_by_bus` with the provider and message ids;
   `refused` → `failed` with Nexus's text; `unknown` → `unknown`). The
   receipt is data (the "Sent to" chips, reply filing), never a reason to
   send again.
4. **What is shown is Nexus's own result**, per recipient: "Sent to @a @b";
   "Not sent to @c: <the error text Nexus returned>"; "@x isn't a live
   agent."; the owner not reachable. There is NO Retry in Lens: no Retry
   button, retry state, resend or replay flow, no admission, freeze,
   membership or link proof, no "stuck" or "ready to retarget" banner, no
   Retarget or clear flow and no Lens-side queue, batch or obligation. A
   person who wants to send again writes again. A comment saved but not
   sent (Save only, a review note waiting for Send) is sent by the surface's
   Send, under these same rules.
5. The store-unavailable latch holds: a latched owner sends nothing (checked
   in the hook), and a refusal during the save latches it.
6. Retired with this simplification (do not reintroduce): `deliver`,
   `CommentDeliveryRequest` (`member`, `retry`, `file-owner-retry`,
   `direct-retry`, `several`), `admitForDelivery`, `resetDelivery`,
   `retargetRecipient`, `prepareDeliveryBatch`, `recordBatchReceipt`, the
   expected-membership and expected-links proofs on send, the click-time
   audience freeze, `bindDraftMentions`/`mentionMovedFrom`/`MENTION_MOVED`,
   the review Retry candidates and frozen batch members.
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
of /TH-128#3. They check the six-column table, emphasis, line breaks,
links, code and reference navigation. At a 360px viewport,
`tests/browser/task-open.mjs` checks the four-line card excerpt, keyboard
expansion and scrolling the last table column into view inside the comment.

- `src/ui/features/comments/DecisionDiscussion.test.tsx`: the decision
  Discuss over the real port, bindings, decoder and bridge with the fake
  backend: the open-thread count, nothing while reading, unknown on a
  failed read, no or only closed threads, a superseded read dropped on a
  decision switch; starting a thread on the captured decision with the
  shown project expected, replying, closing the panel; the project
  manager on a legacy decision and the decision envelope; another project's or a gone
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
  who a comment goes to (the owner plus its own mentions; no asker, PM or
  assignee default; nobody: saved only), cross-source identities, the
  saved row's send to that comment's own recipients, presence words and
  the quiet reason without targets; sending
  then the receipt, with the exact wire calls and message; a refusal shown
  with Nexus's reason and no Retry or second send;
  an unconfirmed or malformed answer recorded `unknown`; sending with the
  reply listener absent and without credentials; an accepted send whose
  receipt cannot be saved; the read-only latch; relay and historical door
  provenance; no send on a closed thread. Since 's simplification it also
  proves send-time live resolution (a rename or replacement between typing
  and Send reaches the current live agent; an owner id that went away gets
  nothing and says so; "@x isn't a live agent").
- `src/stores/extensions/commentDelivery.test.tsx`: the host composition
  (targets by Fleet kind, owner stamp and source; Fleet names, stored-label
  fallback; `ownerLinkId` by exact id only; the three reasons and no runtime; the
  send through the link's own provider with the host-stamped provider id;
  a gone or changed link refused; a provider throw contained; a failing
  project read contained).
- `src/ui/features/comments/mentionRoutingEnforcement.test.tsx`: Operator's routing rule
  (2026-12-10) and Sender's HOLD H1-H3: a comment goes to its own mentions
  plus the owner, other defaults only if mentioned; one tokenizer (a chip
  shown means a route, "(@ray)" and "@RAY" count, an email or dotted name
  shows no chip and routes nobody); no sticky membership after a remove
  and re-add; the owner's chip first in the field and leading the saved
  text; no join hover; a reply routed by itself; no PM default; the real-app
  bugs (the projectless file thread's composer, the mirror drawn at the
  field's scroll offset, visible selection).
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
  task saved only unless it mentions an agent (no PM default), the
  assignee's agent as the owner by exact id,
  the `nexus.dm_agent` arguments (agent id,
  name, the link's Gateway, the key and the complete message envelope), the
  receipt, then the agent's reply in the thread; an
  assignee that only names the agent is not the owner, and a Nexus refusal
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
  The send button names this comment's recipients (the owner plus its
  mentions) or says “Save comment”; there is no picker. Both presentations
  use the same routing, delivery, refusal and receipt handling.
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
  panel uses `CommentThreads` (`conversation`) for the stored task. The
  selected thread shows its entries directly. Other threads retain their
  disclosures. A local reply says “Reply” and a routed reply names the
  recipients. The composer sends through
  `useProjectCommentDelivery({projectId: the task's project, assigneeId})`
  with the same routing rule, the assignee as owner (Operator 2026-11-25: reply
  without leaving the tab). The task reference on the row stays a separate link that opens the
  task in the project's Action Board tab at that thread. The project's
  decisions that have threads are rows of the same kind (`D-<n>`, question,
  message count and last speaker, latest line), read with
  `comments.decision_summaries {project_id}` through
  `TaskDiscussionSummaries.useProjectDecisions` (reread on decision thread
  changes; at most 200, said when more exist), expanding to the decision's
  discussion with the project's delivery; a decision with open threads is
  Open, one with only closed threads Closed. The badge adds the decisions'
  open threads and the project's open surface threads. Incomplete reads leave the badge unknown. A failed read says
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
  `useProjectCommentDelivery({projectId, decisionAsker})` as `delivery` (core comments
  cannot build one), so who it goes to follows Operator's routing rule above,
  as for a task: the decision's owner is its requesting agent
  (`ownerLinkId`), plus the agents each comment mentions. Without
  `delivery`, comments are saved only.
  Mounting it in an extension means adding `DecisionDiscussion` (and, if
  needed, `type DecisionDiscussionProps`) to the comments door in `host.ts`
  and to the exact list in `commentsBoundary.test.ts`.
- Decision note sender: `useDecisionNoteSender({decisionId, decisionRef,
  projectId, delivery})` (`useDecisionNoteSender.ts`, exported from
  `@/ui/features/comments` with `DecisionNoteSender`,
  `DecisionNoteSenderInput`, `DecisionNoteSendResult`) returns `{ready,
  recipientLabel, recipientKey, note, send(text, expected?)}` for
  a host with its own note box. A note goes to the decision's owner (its
  requesting agent) plus the agents the note itself @mentions, the owner
  first, under Operator's routing rule ( r2: the decision card's Discuss
  note included); nobody else is a default. Mentions are read as the panel
  reads them (`mentionTargetsOf` and `mentionedTargetsIn` in
  `recipientDecision.ts`, on the shared tokenizer) from the delivery shown at
  the call, and the saved text leads with the owner's `@name`
  (`withOwnerLead`). `recipientLabel` names the owner; a sent note's result
  carries `sentTo` (every recipient by name, owner first), which the decision
  card's status shows as avatar chips ("Sent to @manager @reviewer",  r2.1). `recipientKey` is opaque, bound as the
  panel binds a recipient (link, identity, row): the recipient's link
  id, its exact identity (project, kind, source, target id), the thread it
  goes to (empty for a new one) and its admission row on that thread (empty
  when the send registers one), NUL-separated; null for nobody. A host holds it from the click and
  passes `{recipientKey}`: when the key at the call differs (another agent,
  someone where there was nobody, a link id re-pointed to another agent, a
  different admission row, another thread), `send` returns "Not sent: who this goes to
  changed after you clicked. Nothing was written." before any thread, append,
  registration or delivery; the target compared is the one the call then
  uses, and the store's expected links and rows refuse any later
  change. It is the panel's first comment and Send on the panel's own owner
  (`useCommentThreads` for the decision subject): who it goes to is the
  shared `recipientsDecision` (`recipientDecision.ts`, the panel's composers'
  rule) on the decision's most recent open thread (older pages read until
  one is found), else as for a new thread; it sends
  through `appendTo` or `startThread` with the click's authority and the
  panel's `CommentSendIntent` (registered rows, the host's current roster
  check), so every send rule applies unchanged: the exact link id
  and identity on every new registration and admission (`expected_links`),
  the thread's rows proved before each (`expected_membership`), the local
  generation fence, and the store's in-transaction refusals
  (`comment_link_changed`, `comment_membership_changed`). `onSent` on the
  intent hands back the send's own outcome. `note` says why the recipient
  is not known (an unreadable thread…). `ready` is false until the
  discussion, its rows and the delivery's owner are read (a failed read is
  never "nobody"). `send` uses what was shown at the call;
  it refuses with nothing written when not ready, when the shown open
  thread is in another project than shown, or when the open is refused
  (another project's or a gone decision, re-checked in the open's
  transaction); else it reuses that thread or opens one, appends the note
  and sends it; a link or row changed since it was shown leaves the
  note saved and sends nothing. Results: `{ok: true,
  threadRef}` only for a recorded `accepted_by_bus` (or an earlier accepted
  admission); `{ok: false, saved: true, message}` for a saved note not sent
  (the provider's reason, or no recipient: "Saved as TH-n#m. Not sent to an
  agent…"); `{ok: false, saved: false, message}` when nothing was saved
  (`useDecisionNoteSender.test.tsx`).
- A ticket or decision discussion can be opened from prose or an inline code
  span using its address, such as `/TH-194` or `D-8/TH-9`. A bare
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
  are kept by it: by that one occurrence, never by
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
  highlighted words opens their thread. Files uses the review Notes header, status filters and
  desktop float/dock preference. Filters affect the file list, not the anchored draft.
  Quote or source anchor, line range and owner context accompany the full-width
  growing composer; mention ink wraps with its textarea. Phone keeps the sheet.
  A mark opens `FileCommentPanel` in the reader's side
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
  into the avatar and the comment alias into the time's hover; Not sent and
  Details become a warning and info mark; an unsent
  comment's send shows the target's identicon; Send shows a send mark and the
  target's name; the saved line is spoken only. Below a 44rem `file-viewer`
  container (the side panel) the panel reflows under the document, both full
  width, the panel growing up to 45% of the height. On Gateway mobile
  at 760px or narrower, the same panel opens as a bottom sheet
  above the file without resizing or remounting its reader. `useFileComments`
  lists the file's threads and calls `observeFile` on open, after a thread
  opens and when the person comes back to the window, never on a timer; a
  change reloads the shown text. Delivery is the project the file belongs to as `observeFile`
  reports it (C39: a document in a project's own Nerve Center folder
  belongs to that project whatever project is active; else the project
  whose linked folder holds it) (`useProjectCommentDelivery`). Only a
  successful answer that the file is in no project (`projectId: null`)
  permits the fallback to the window's active project (the projects rail's
  `activeProjectIdForRail`: the main surface's project, or its chat
  session's), and a new thread's subject then names that project
  (`projectId`); its manager is no default (Operator's routing rule). A failed observation, an answer that
  does not say (`projectId` undefined) or a port that cannot observe is not
  "no project": the reader keeps the last answer for the file, and before
  any answer it offers no agent. With neither project and no file owner,
  comments are saved here only unless they mention an agent. Who a file
  comment goes to is Operator's routing rule: the file's assigned owner
  (`ownerLinkId`) plus the agents it mentions, the owner's chip first. The
  projectless file comment thread uses the same composer (mention list,
  in-field chips, owner chip first); the panel's "Draft · goes to @owner ▾"
  / "Draft · needs owner" pill is retired (2026-12-10), and the reader's
  header Owner chip remains the file-owner control. A saved comment of a
  thread with no project (TH-9) is sent like any saved comment, to its own
  recipients by the same rule; the store adopts the file's owner (C39).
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

In full and card discussions, a recognised agent’s name, avatar and preview actions open the thread project’s Fleet chat. The stored relay author ID must match a single project Fleet target, including across Gateway sources. For a local script that recorded its speaker name as its ID, the stored link label and live Fleet label must both match that name uniquely. In both cases the link must already have existed when the comment was written. Missing, ambiguous or replaced links leave the author display-only. A stored recipient also requires its exact source and target. Provenance controls retain their own actions.

### Ticket and decision reference peeks

A resolved ticket or decision peek reads the subject’s summary for its comment count.
Opening Discussion reads up to two newest entries per thread through the comments
port. Multiple threads offer an explicit thread choice and older-thread paging.
The selected thread’s last two entries show their stored author and time. The
single reply field appends a local comment to the exact thread. On an open subject
with no threads, the first Post starts the discussion. Opening a peek or its
discussion never creates a thread. A closed subject or thread retains readable
history. Posting requires an open destination. A committed append shows Posted.
Compact discussions share the full discussion's routing (owner plus authored
mentions), agent sending and delivery receipts. A failed append retains its draft. If the first thread opened before
the append failed, retry uses that thread. Switching subjects or comment-store
owners starts a separate visit. Clicking the Discussion toggle, tabbing out
with a draft, or a temporary alias lookup failure preserves the text for the
same resolved subject and runtime. Escape in an open discussion discards
its active unsent reply and returns focus to Discussion. A second Escape
returns focus to the chip. Other threads keep their drafts. A pending post
retains its text until its receipt arrives. If a peer opens the first thread
while a reply has no destination, its author must choose a thread before
posting the draft.

### Compact discussion in expanded subject rows
The bundled `InlineSubjectDiscussion` host door reuses the reference peek's
compact comment reader and reply implementation for decision rows and reference
peeks. It resolves the exact task or decision subject, reads the count without
opening a thread, and creates a first thread only when the person posts.
Needs you ticket, install and discussion rows host the Ticket Rail's
`CommentThreads` (`presentation="card"`) with `useProjectCommentDelivery`,
giving Operator's routing rule (the owner plus each comment's mentions; the
asking agent only if mentioned), C40 delivery and receipts in place while
keeping no-project tickets with no owner and no mention save-only
(`NO_PROJECT_REASON`). `SubjectDiscussionProvider`
owns both compact-discussion and `CommentThreads` UI state (unsent drafts
and selected thread state) for the current runtime,
comments port and subject above collapsible row and inspector boundaries.
Collapsing a row or switching inspected rows keeps each subject's unsent draft
and thread selection; changing runtime, comments port or subject
fences it so drafts never bleed into another owner. For
`InlineSubjectDiscussion`, Escape clears the active unsent draft, closes the
discussion and returns focus to Discuss before the surrounding row can close.
Existing multiple-thread selection and write-refusal behavior apply. A
discussion closed by a decided decision accepts a follow-up reply, reopening
that discussion only. The answer and decided state stay intact.

The bundled `useDecisionOutcomeSender` door uses the project's existing C35
provider delivery to tell the kind-qualified asking agent directly. It does
not append a discussion comment or register a thread recipient row. C43 freezes
the current answer, exact linked recipient, message and idempotency key before
sending; accepted-by-bus receipts never imply the recipient read the message.
Failed/unknown receipts retain the frozen message for a retry. Identity ids
are canonical ids (for Nexus, the runtime link's agent target id), never names.

### Ticket references inside chat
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

 lookup-failure correction: host rail availability is explicit. Detached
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

**Save, then Send** ( slices 1–2; routing per the rule of
2026-12-10). On PDF and HTML review, saving a note or reply only stores it; it
never sends or captures, even when it names an agent. The saved text leads with
the file owner's `@name` (`withOwnerLead`), and mentions are read by the shared
tokenizer (`mentionSpans`). One **Send island** (`ReviewSendIsland`, the same
one Mock-ups use, C47 N2) sends every waiting note. Since 's
simplification (Operator 2026-12-10) each note is sent on its own through the one
send path (`sendComment`, "Sending to an agent"): at Send, from live data, to
the file's assigned owner (exact id, if live) plus the agents THAT note's text
@mentions, one ordinary Nexus send each, the text only, with Nexus's result
shown per recipient and no Retry. There is no project-manager or
linked-recipient fallback, and the thread's earlier mentions do not route a
later entry. The PDF toolbar's "Send marked pages", the PDF card's "Save &
Send" and the HTML footer's "Send visible notes" and picker are retired, and so
are the shared admission of a note's audience (`direct_review_recipients`), the
durable review batch and its Retry candidates. A project file's assigned owner
routes its notes as a standalone file's does, and a saved reply is owner-led
like a new note. Notes on an older rendition remain available to inspect but
cannot be sent. HTML replies return a revised review rendition, not an
in-place PDF tracked suggestion.

**Screenshots are out of .** No send carries a screenshot or attachment;
the island camera and the comment-box camera are not part of the send (
is to be rebuilt on top of the simple send). Image review retains its existing text sends.

The Send island is file-owned, as in C47 N2: it belongs to the file under
review, identified by its path. Re-selecting the same path (the Explorer's
`fileVisit` advancing) keeps the island and any in-flight send, which completes
this island. A different path retires an in-flight send's presentation: the new
file's island starts idle, and the old send never changes its phase; the old
send's receipt is still recorded for its own file.
Enforcement: `FileReviewHost.test.tsx` and `PdfUnifiedEditor.test.tsx`
( r1.2 cases); the routing rule, the owner's lead and the shared
tokenizer: `src/ui/features/comments/mentionRoutingEnforcement.test.tsx`.

Send freezes the admitted audience for retries. A bus receipt shows
the note awaiting a return. A version-bearing reply to that discussion makes
the return available to inspect, accept, or follow up. An edited anchor
can be kept against the newer rendition.

## Synthetic file ownership and batch send
The Files reader exposes a one-click `Owner` chip (`FileOwnerChip`) in the
header and a Send bar (`FileOwnershipBar`) when unsent drafts exist,
backed by `CommentsPort.getFileOwner` / `setFileOwner` / `listFileUnsent`:

- **Exact owner resolution:** when a stored agent owner carries a persisted
  exact `recipient` identity, `resolveOwnerTarget` matches only that exact
  linked target and fails closed (`null`, showing "Owner not found") if it is
  retired or unlinked rather than guessing a namesake. Handle-only lookup is
  reserved for genuinely unbound legacy `.mockup-owner` records and requires a
  unique match within the active project's linked targets.
- **Individual compose vs Batch Send:** when ownership has settled to a live
  linked agent owner, `useFileOwnership` sets `ownerLinkId` to that owner, so
  every individual comment goes to it plus the agents it mentions (Operator's
  routing rule); when settled as human (`Operator`), unassigned, or
  owner-not-found, `ownerLinkId` is `null` and a comment goes only to the
  agents it mentions (none: saved only), never to a project manager or
  assignee by default.
- **Send of saved drafts ( simplified, Operator 2026-12-10):** the bar's
  Send sends EACH waiting draft through the one send path (`sendComment`):
  that draft's owner (the file owner, by exact id, if live at Send) plus the
  agents its own text @mentions, one ordinary Nexus send each, the text only,
  with Nexus's result shown per recipient. The  durable batch
  (`sendFileCommentsBatch`, `prepareDeliveryBatch`, `recordBatchReceipt`, the
  batch message and key, the frozen-owner partitions, Retarget and "clear
  stuck") is retired.


### Owner selection for standalone Editor files
The Editor uses the same `FileOwnerChip`, `useFileOwnership` controller and
persisted `file_owners` record for comments and review prompts. Once the file
is confirmed outside all project roots, the Owner chip's owner picker offers current local and
peer agents from the provider's roster, including agents with no project
link. Peer labels include the node. The file's explicitly assigned owner is
the owner every comment and edit request goes to (plus the agents a comment
mentions). There is no implicit choice of the first agent or the active
project's manager. The owner follows
the file path when switching tabs or reopening a document.

Sending through a roster owner registers no standing thread recipient. Unassigned
and human-owned files still accept local notes. An unresolvable stored owner
stays named but does not route a send to a namesake: the owner is checked by
its exact id against the live roster at Send, and an id that is not live gets
nothing and is shown not reachable. There is no Retry. Existing review pins on external files keep the
project and exact audience recorded on their threads. The file-level owner
only routes projectless sends, regardless of the active workspace. Files in
project roots use their assigned file owner (the header Owner chip) and
project-authorized delivery; there is no recipient picker.

### Project agent filter
Opening Threads from an agent row selects that display name as a separate
filter. Match recognised comment authors and recorded agent mentions in
the displayed project. Search older pages on demand, including closed
discussions, and disclose incomplete reads. A subject title or a mention
in plain text alone cannot satisfy this filter. Free-text search remains
independent. A name match is only a display hint and grants no launch or
delivery authority. The launch form shows the proposed instruction and
source for review before sending anything.

## Project collections

`TaskDiscussionSummaries.useProjectSurfaces` shares the project-scoped `listProjectSurfaceThreads` read between the
badge and the list. Page notes appear once as Pages. Other files, captured quotes and visual reviews have separate collections.
The list counts each decision as one row, while the tab badge counts its open threads individually.

Rank sources before filtering by the most recent comment, falling back to thread creation for empty threads and
breaking ties by source key. Show up to three illustrated shortcuts. All sources includes the rest and supports search.
Selecting a source includes closed discussions. Search and filters work across the full loaded set, displayed 30 rows at a time.
The default layout opens on the table. Focus can open the first discussion in a wide pane. Preserve manual selection by ID.

Open a file, page or captured quote discussion with its exact project and thread filter. File replies use the same entry recipient rule.
A captured quote never opens or resolves a file path. Review marks use the shared read-only renderer and page older entries
by thread ID. Replies to a visual mark stay in the review host with the original placement and version.

## Shared client transport

Keep `CommentThreads`, `CommentsPort` and `runtime.comments` as the one
client path for Files and tickets. A committed change invalidates the
affected discussion. After a gap, reload a page from the owner before
resuming. Keep paging cursors separate from the change stream position.
Preserve the draft and its original subject when a write fails.

A mounted discussion passes its subject to the comments port. A shared
runtime watches only that authorized subject. The first confirmed read
invalidates the pane once to cover a write racing the initial render.
A gap, reconnect or boot change requires a fresh authorized read before
following changes again. Unmount or source replacement retires the watch.
In the same visit, a confirmed write also refreshes mounted readers of that
subject after checking each reader's authority. This works while the change
feed is stalled or retrying. It never advances the feed cursor. A listener
failure cannot reject a committed write. The callback exposes no storage
rows, revisions or authority tokens.

[Existing suites and acceptance checks](./threads-parity.md)

The shared client uses the host's [discussion ownership](./comment-threads.md#discussion-ownership)
checks. Selecting a project in the UI cannot override a file's physical owner.
A missing or disabled Board provider makes its discussions unavailable.

The shared comments port exposes the committed `dispatchKey` on each addressed
recipient. Send passes that key and the returned message unchanged to the
provider, then returns the key with the receipt. Only legacy keyless responses
use a locally generated send key.

### Comments among an agent's messages

A comment and its answer travel as Nexus messages with a JSON envelope. One reader
(`plugins/lens.nexus/ui/messageThread.ts`) turns them into words and a place by name before
any chat, list, preview, peek or search shows them.

- `readableMessage` gives one line for any message: "Done (on plan.md:5)". It also reads
  a message that a list has put on one line or cut off.
- Fields that this Lens does not know are ignored. They never bring the raw message back.
- An answer names no file. The comment that it answers does, and passed through the same
  reader. Otherwise the discussion is looked up.
- The marked text and what was said before are folded away.
- An agent's step that sends an answer or asks for earlier messages reads as that
  (`commentStep.ts`), recognised by the header in it and not by the program that ran it.
- An answer that could not be added to its discussion says why
  (`comments.unplacedAnswers`, by message ID, renewed with `subscribeChanges`).
- Nothing shows an ID of a person, an agent, a discussion or a comment. A ticket keeps its `T-12`.

### Files and pictures in comments

A comments port that has `attachments` (`src/ports/attachments/AttachmentStore.ts`)
takes files. No installed port has it yet, so nothing offers a file.

- Adding answers at once with a link: ID, name, type and size. The upload goes on by
  itself, and Send does not wait for it. The box asks the store for the state by the ID.
- The draft holds the links beside its text and by the same rules. A comment may consist of files only.
- What does not fit is said before it is added. The store gives the limits.
- A saved comment shows a picture small, any other file as a card, and says when one
  is still uploading, was not uploaded or is missing. A picture is only ever pixels in a data address of a raster
  type: SVG, pages and addresses to fetch are never drawn.
- The tray, the cards and the gallery are the chat's own.
- Not yet: the notes on PDFs and mock-ups. They have their own box and store.

### Discussions on the shared store

`sharedDiscussions` (`src/stores/threads/sharedDiscussions.ts`) gives the
runtime's `comments` over the shared commands, for tickets and files. The
panels and the comments port stay as they are. No installed runtime uses it
yet: all surfaces switch together.

- The Board says who owns a discussion on a ticket or a decision. Only the one ticket is read. A
  new title or a move between two open columns does not end a write.
- Commands name a thread, a comment or a delivery by ID. The host remembers
  the subject from the answers that showed that ID. An ID that no answer
  showed is not found. The store still checks the thread under its subject.
- A refused batch may be made again, up to three attempts. A clash over a
  thread's number is `ref_counter_conflict`. `forbidden` means no permission:
  it is never repeated, and never shown as a clash. A lost answer, a
  restart and a changed owner never are, and the draft stays.
- Everything that shows one subject shares one watch. While the store does not
  answer, the host asks less and less often, at most once a minute.
- A screen names the subject that it watches. Lists over many subjects (ticket
  rows, a project's decisions and files, the marks of a review) share one watch per visit.
  It says only that something changed. They read one at a time, once more
  if it says so meanwhile. The Board still announces its own changes.
- An address of one message is for Lens and the agents. People see the
  discussion only (`TH-12`), in text, names and tooltips. A marker in text
  that names one message looks like that, opens the discussion, pages back to the
  message and marks it for a moment. Copying the text gives all that was
  written. `comments.lookup` finds it, also when nobody opened the discussion in
  this visit. Whoever owns the
  subject says what it is about and opens it (`discussionOwners`): the Board for
  tickets and decisions, Files for files. A marker of any other kind is plain text.
- Reply on one message sends its address along and shows "Answering <name>"
  above the text until it is saved or taken back. The answer stands below what it
  answers, in one flat list, with "answers <name>". Rows have no number
  there, because the numbers would jump; a screen reader hears author and time. A
  store without addresses offers no such reply and keeps the numbers.
- Every watch belongs to a visit. A screen that was opened before there was one,
  or that outlives one, is watched anew in the next and reads again. The host
  announces each change of visit (`onVisitChange`).
- Ticket summaries read the Board once for up to 200 tickets, and fail when it
  cannot be read.
- The host that recovers replies is not built yet. It must give `recoverReplies`
  a `warn` that writes the event's name to Lens's log, without text or names.
- What the store does not offer refuses. Nothing falls back to the former
  store. The file owner and reviews are not discussions and still use it.
- A refusal reaches the person by its kind, without subjects and revisions.

#### Files

- A screen hands over where it shows a file. The host resolves links, finds the
  project and looks up the ID there on every call. No screen builds a key, and
  the path in a panel's local state never leaves the window.
- Before its first comment a file has no ID: its list is empty, and nothing is
  written by looking. The first comment shows at once in the windows of its
  host and, as soon as Nexus tells of it, elsewhere.
- The same file is the same place behind links, in the same project, with the same
  ID. No ID may become the first one. How it was saved does not matter: most
  agents and editors, and Lens itself, put a new file in the old one's place.
  So a file that was deleted and made anew at its place by something outside Lens
  cannot be told from a saved one, and counts as the same file.
- A list says which file it was read for: its place behind links, project,
  ID, and how often this host renamed a file away from or to that place. A new discussion carries that back. No ID and no project are known
  answers, not missing ones. If the link points elsewhere, the project or the ID is
  another, the file is gone, or Lens itself renamed it, nothing is written, the text
  stays, and the next save goes to what the person sees then.
- The first attempt fixes the file, and what is written is copied then. Every
  later attempt, and the check just before the write, must find the same file, or
  nothing is written. No attempt goes to another ID, except from none to
  the first, and two writes share nothing they check. If the file was
  saved since the last look, the attempt starts over, three times at most.
- One gap is accepted: the store does not see the disk. What happens to the file in
  the milliseconds between that last check and the write is not noticed.
- A write that is tried again stays with the runtime installation it began on.
- A discussion on a part of a file is kept under the file's ID. It may be the
  file's first and then gives it one, under the same rules.
- The selected part must still stand when the comment is written, with an ID or
  without: the quote at the captured columns, or within the captured whole
  lines, and both within the file. The thread keeps the hash of the bytes that
  were checked. Otherwise nothing is written (`selection_changed`), the text
  stays and the person selects again. Over 2 MB it is refused.
- No write leaves after the visit it began in has ended, also when it ended
  while the disk was looked at.
- Only a rename that Lens did, and that succeeded, moves a file's discussions,
  a first comment that came during the rename included. Before each attempt
  the new place must still have a file, be no link (nothing follows one), and have no other file's ID.
  A link that is renamed moves nothing. If Nexus does not take the move the
  file keeps its new name, and the result says that its comments stayed.
- The rename dialog names what stays with the old name: over the shared store
  no comments, only earlier versions. If the comments could not follow, a notice
  says so after the rename.
- A file that goes to another project starts without comments there. The
  earlier ones stay where they were. The panel names that project and shows
  them to read only, or says nothing if the project is not visible.

[The suites that must pass over this store](./threads-parity.md#running-the-suites-over-the-shared-store).
