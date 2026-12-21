# Agent Peek Card with Chat in Place (T-481)

Status: DRAFT (T-481) · 2026-11-29 · Lens References & Nexus UI
Design authority: Operator's approved v4 mock-up (`index-v4.html` / `notes.md`: *"this is perfect"*)

## 0. Decision — One Card, Full Hover Peek, Direct Click Navigation

Every `@agent` reference peek renders ONE card (`AgentPeekCard`) at a fixed width of `min(23.375rem, calc(100vw - 1rem))` (`374px` at `17px`/`16px` UI scale, clamped to small viewports), growing in place when collapsed/expanded rather than switching between separate peek and docked chat cards.

### Phone visit (T-1300)

Only in the mobile renderer (`html[data-lens-mobile]`) at 760px or narrower,
the same reference chips and previewable rows use **tap to peek, double-tap
to open, hold for the existing menu**. The first tap opens immediately; the
280ms window recognizes a second tap at the same point through the sheet.
Touch warms preview code, not private content. Use already-authorized cached
data where available; file authorization is checked on every visit. A 550ms
hold or native context menu cancels activation. Scrolling cancels a hold.
Nested row controls remain independent. A double-tap delegates once to the
existing trigger, preserving the exact lane, file validation and ticket route.
Menus appear as bottom sheets; the chip itself, including a peer's qualified
written identity, short visual name and node colour, is unchanged.

The preview opens in a modal bottom sheet, with a visible close control,
without focusing the reply field automatically. Agent and channel peeks
start expanded. Ticket and file peeks start compact with the same preview,
availability checks and open actions. The agent card also shows model and
usage from the exact current Gateway, agent, session and node's reported
runtime facts and the current turn from the existing stream/work projection.
Invalid, missing or offline metrics are not estimated or borrowed. Draft,
send, transcript, approval and question behavior stays with the same
provider session. Scoped agent chips and rail rows may use this gesture;
ordinary author names and unresolved people do not gain a new identity.

### Desktop visits

- **Click on `@agent` or `#channel` chips** always navigates directly to the agent session / channel (never opens a peek instead of navigating).
- **Hover or keyboard focus on `@agent` or `#channel` chips** opens the full interactive peek directly (`AgentPeekCard` expanded with transcript + composer; `ChannelPeekCard` with recent channel history + reply composer).
- **Click on `T-<n>` ticket chips** follows T-510: outside Action Board, hovering or focusing previews the ticket in `ReferencePeek`. Clicking it dismisses any active hover peek and opens the real reading-width 2-column dimmed `ActionBoardTicketPopup` modal with `"Go to Action Board"` in its header (never pinning the compact `ReferencePeek` card); inside Action Board with a rail available, clicking opens the right rail directly.
- Non-agent/channel/ticket peeks (`decision`, `file`, `message`, `question`, `discussion`) and Fleet/board-row clicks keep their existing behavior unchanged.
- **People and agents named by the app, not written as `@agent`** (T-959, Operator 2026-12-03) open **no hover peek at all**: Action Board owner avatars, Control Center Activity rows and actors, comment authors and recipients, channel message authors, and owner chips inside ticket and decision peeks (`PeekFor person`, `ProjectPersonPeek`, `PersonChip`). They show only the plain name as a tooltip; their clicks (lane button, chip open and menu) are unchanged. The only agent hover peek outside `@agent` chips is the rails' details-only peek (`AgentDetailsPeek`, T-638) on Nexus rail and Projects rail Fleet rows.

A linked-node agent (T-1033) can be named with `@name@node` or a short
`@name` only when the eligible local and peer roster does not make that short
name ambiguous. The chip shows only the short name (T-1037), keeps the
canonical `name@node` as its written text, accessible name and tooltip, and
the hover peek shows the node. Each peer connection (node) has one stable
colour from the project palette (T-1057, `peerColour`: a hash of the
lower-cased node, `.local` ignored): the chip's fill and border, the ring
around its avatar and the edge of the peek's node badge use it, so every
agent on one node shares it. The hue is never the text colour: chip and badge
text keep their normal ink (at least 4.5:1 on Paper and Obsidian). Local agent chips get no colour and stay as they were. Click resolves
the exact Gateway, agent and node again. Normal email
addresses and URLs are not agent references. Project comment bodies can
look up peers on the project's bound Gateway through the same agent
reference; the lookup never adds a comment recipient or changes its delivery.

## 1. Card States & Lifecycle

### Expanded (default on hover after 350 ms or keyboard focus)
- **Header row**:
  - Avatar (`Identicon`) + agent name (both clickable to open the agent's session in the main area when `openMain` is available, else `openRail` / `open`).
  - Harness icon (`<HarnessIcon />` with `role="img"`, accessible label, and tooltip for `Claude Code`, `Codex`, `Antigravity`, `OpenCode`, `Hermes`, `Gemini`, `Pi`, `Egregore` — no visible text word in the header).
  - State badge:
    - **Working**: green (`--lens-good`) with spinner (`Working`). Amber is never used for working.
    - **Needs you**: amber (`--lens-warning`) when a pending permission/question request exists (`Needs you`).
    - **Online** / **Idle**: positive/neutral dot (`Online` / `Idle`).
    - **Offline**: muted (`--lens-text-faint`) with moon icon (`Offline`).
  - **Header open icons** (replacing the legacy `PeekFoot` bar on agent peeks):
    - **Open in main area** (`SquareArrowOutUpRight`, tooltip `"Open in main area"`) → invokes `openMain()`, closes card.
    - **Open in right rail** (`PanelRight`, tooltip `"Open in right rail"`) → invokes `openRail()` / `actions.open()`, closes card.
- **Line 2**: Currently running tool (`liveTool.title`) while working when reported by the stream, else `work`, else `"Not on anything the app knows of"`.
- **Recent conversation transcript**: Bounded scrollable list (`role="log"`), auto-scrolled to the latest message, updating live as messages stream in while the card is open. Terminal historical queue commands (`completed` without `nativeQueued` awaiting native proof) are excluded so they cannot crowd out agent replies; active sends and `completed + nativeQueued` items awaiting exact native submission proof remain visible and retire only by exact submission identity (`commandId` / `clientMessageId`, never by matching prompt text).
- **Full waiting request** (when pending):
  - Permission command block, optional working directory chip, **Allow once**, **Always for `<command>`** (when a Lens rule offer exists), and **Deny**.
  - Question prompt, description, lettered option buttons, and `"Something else"` custom write-in form.
- **Inline message box** (rounded composer shell matching `composer.css`, borderless `<textarea>`, round primary send button with `ArrowUp`):
  - `Enter` sends; `Shift+Enter` inserts a newline.
  - Offline agents keep honest feedback (disabled composer with `"Offline"` indicator; never fabricates held/queued delivery).
  - Real send failures restore the draft and surface the error inline.
- **Bottom-edge chevron**: `ChevronUp` (tooltip `"Collapse"`) collapses to the compact small summary while preserving any unsent draft; `ChevronDown` (tooltip `"Expand chat"`, or `"Expand chat (unsent draft)"`) re-expands in place and focuses the message box.
- **Dismissal**:
  - Dismisses on pointer leave (150 ms close delay) or container scroll/wheel when the composer is idle/unfocused.
  - **Stays open** while the user is focused/typing in the message box.
  - **Closes immediately** on `Escape` (returning focus to the chip) or on a click elsewhere (`onPointerDownOutside`), **even when there is unsent draft text**.

### Compact / Small (when explicitly collapsed via bottom-edge chevron)
- Same header row (width, avatar/name, harness icon, state, main/rail open icons), Line 2, at most 1 latest message row (clicking re-expands and focuses the message box), compact waiting request summary (permission Allow/Deny inline; question clicks to re-expand), and bottom-edge `ChevronDown` to re-expand. No message box is shown while collapsed.

## 2. Draft Persistence & Chip Mark

- Unsent draft text is stored per resolved agent peek key (`scopedPeekKey`) in `agentPeekDrafts` (in-memory store).
- Collapsing or closing the card preserves the unsent draft; reopening restores it into the message box.
- While a non-empty draft is stored, the agent chip carries `data-has-draft="true"` and renders a subtle unsent-draft dot (hidden visually while the peek card itself is open).
- Sending a message clears the stored draft for that agent key (and restores it if delivery fails).

## 3. Port & Nexus Real-Data Wiring

- `ScopedReferenceProvider.openPeekSession?(token, entry, scope)` returns an optional `AgentPeekSession` (`getSnapshot()`, `subscribe(listener)`).
- `ScopedReferenceProvider.openChannelPeekSession?(token, entry, scope)` returns an optional `ChannelPeekSession` (`getSnapshot()`, `subscribe(listener)`, `setExpanded?(expanded)`).
- `registerManifestPlugins.tsx` forwards both `openPeekSession` and `openChannelPeekSession` only while the plugin activation is current and enabled, scoping `scope` to the plugin's own links.
- `plugins/lens.nexus/ui/nexusAgentPeek.ts` binds the real `NexusUi` session stream (`sessionStream`, `sessionConversationRows`, `retainSessionObserver`, `bootstrapSession`), live hook requests (`hookRequests.watchLane`, `forLane`, `reply`, `alwaysAllow`), exact-session `send("session", ...)` (`agentId`, `sessionId`, `gatewayUrl`), and `openAgentSession` (`openMain`).
- `plugins/lens.nexus/ui/nexusChannelPeek.ts` binds real Gateway channel history (`threadHistory` refreshed on `conversationRevisions` updates with in-flight coalescing + live `channelLanes` updates when mounted) and exact-Gateway/sourceEpoch/membership-fenced `send("thread", ...)`.
- Channel peek replies use [C13 authored mentions](./chat-pane-binding.md#authored-mentions-t-981); agent peeks submit to sessions and never fan out.
- `ChannelPeekCard` renders `#channel` peeks full on hover/focus with recent messages and an inline reply composer, while clicking the `#channel` chip navigates directly to the channel.
- Ticket previews (T-1699) are suppressed inside `InActionBoardHost` on hover, focus and long press. The board’s copyable ticket ID also skips the preview in detached ticket details. Click, alternate click and context menus retain their destinations. Other reference types keep their own preview policies.
- Ticket clicks (T-510): `InActionBoardHost` positively identifies Action Board surfaces (`ActionBoardDetail`, `ActionBoardViews`, `ActionBoardList`); inside Action Board with a rail available, clicking a ticket chip opens the right rail directly; outside Action Board (including ordinary docked `ChatPanel` chats), hovering/focusing shows the structured `ReferencePeek` preview while clicking dismisses any active hover peek and opens the real reading-width 2-column dimmed `ActionBoardTicketPopup` modal with `"Go to Action Board"` in its header (focus trapped inside the modal and restored to the surviving trigger on dismiss, without restoring focus on `"Go to Action Board"`).
- Providers that only implement `peek()` (non-Nexus or lightweight test providers) seamlessly render read-only peek cards without live streaming or send.

## 4. Rich Peek Read & Reference Boundary (T-621)

- **Single-boundary envelope decoding**: `nexusAgentPeek.ts` and `nexusChannelPeek.ts` filter recorder evidence rows (`row.evidence || row.authorKind === "evidence"`) and decode positively identified top-level `nexus.agent-hook/v1` envelopes once at the bridge boundary, stamping `decoded: true` so decoded text that mentions JSON examples or `nexus.agent-hook/v1` prose is never reclassified a second time.
- **No unscoped local file reads on hover**: Text-derived `Attachments:` blocks in peek messages render strictly as inert filename labels (`PeekMessageBody.tsx`), never invoking automatic bridge thumbnail reads from untrusted message text (C30/C44).
- **Isolated static quote citations**: Quotes inside peek messages render inside an inert `ChatQuoteNavigationContext` provider (`canReveal: () => false`) so a quote from another lane can never activate or jump the host transcript.
- **Non-recursive reference chips**: `PeekMessageBody` provides an explicit `ReferenceScope` + `ReferenceBudget` so `@agent`, `#channel`, and `T-###` chips render cleanly even from unscoped hosts while `InsidePeek` prevents nested hover peeks.
