# C44 · Interactive chat elements

An element belongs to one transcript row in one resolver-owned chat. Its
identity is the pair of chat ID and element ID. The source row, posted
answers and tagged discussion rows are transcript facts. Lens stores local
drafts and presentation preferences under that identity.

A registered type supplies a body and description. The frame owns pinning,
placement above the composer, navigation to the source row in the same pane,
collapse, dismiss and the mode control. Each element has one editable body.
The composer stays available while the user works on an element.

The agent declares interactive or sterile mode. A user override takes
precedence. Sterile bodies receive no send callback. Elements without an
outbound action have a disabled mode control. Selecting an answer in the set editor, changing
mode, pinning, collapsing and dismissing are local actions.

The ask type accepts one to four questions. Each has a unique ID, a header,
a prompt, two to four options and a free-text alternative. Pending multi-question
sets page one question per page (`Back`, `i of N`, `Next`, Enter advancing until
the last page) while preserving drafts and per-question discussions across pages;
single-question sets render unpaged without pager chrome. A user posts the
set through the owning chat's ordinary submit callback. An accepted post
locks the answers and folds the element to an inline summary. A rejected
submission keeps the draft editable.

A discussion belongs to one question in one set. Sending a discussion
message carries those two IDs. An agent reply must identify the same pair
to appear in the thread. Both reply editors share one pending send per
question. Its acknowledgement clears the submitted draft only if the user
has left it untouched. Neither comment changes an answer.

Nexus session lanes project completed ask tool calls or a validated question
set in an agent transcript row through the chat row-renderer registry.
Unrecognised or malformed rows retain their ordinary transcript rendering.

## Agent messages

The dedicated `lens-ask-mcp` stdio server exposes `lens_ask_user` and
`lens_reply_to_question`. An ask returns its set ID and question IDs
immediately. An agent can also post the ask arguments as a JSON message
in its session transcript, with an optional `set_id`. Lens derives a stable
ID from the source message when that field is absent.

A submitted answer message begins with `[lens_ask_user <set_id> · answers]`
and carries an `answers` JSON block keyed by question ID. A question comment
begins with `[lens_ask_user <set_id> · question <question_id>]`. A reply
tool call names the same IDs. Restoring the transcript reconstructs the
answers and discussions from those records.

## Question reference peeks

A source card exposes its transcript set ID as a reference. In prose a
`Q-<number>` or `ask_<id>` reference resolves only when the current chat
projects one matching set or question. A missing or ambiguous match remains
plain text. Lens allocates no question aliases. Go to conversation reveals
the source row in that pane.

An open peek borrows the editable body from the dock or transcript. Both
placements share drafts, submit locks, transcript resolution and the user's
mode override. A single-choice question accepts an explicit option click or
submitted free-text answer. Multi-select and multi-question sets keep the
set editor and its explicit Send answers action. An accepted answer closes
answer selection. Follow-up discussion messages carry the same set and
question IDs through the owning chat. Escape closes the open discussion and
discards its visible unsent reply or free-text answer. An untouched reply
awaiting acknowledgement remains available for retry if it fails. Other
questions keep their drafts and answer selections. Sterile, expired,
dismissed and unwritable questions remain read-only.
