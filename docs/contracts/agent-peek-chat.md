# Agent Peek Card with Chat in Place (T-481)

Status: DRAFT (T-481) · 2026-11-29 · Lens References & Nexus UI
Design authority: Earl's approved v4 mock-up (`index-v4.html` / `notes.md`: *"this is perfect"*)

## 0. Decision — One Card, Two Sizes in Place

Every `@agent` reference peek renders ONE card (`AgentPeekCard`) at a fixed width of `min(23.375rem, calc(100vw - 1rem))` (`374px` at `17px`/`16px` UI scale, clamped to small viewports) in both **Small** and **Expanded** sizes, growing in place rather than switching between separate peek and docked chat cards.

Non-agent peeks (`decision`, `file`, `message`, `question`, `discussion`, `person`) and Fleet/board-row clicks keep their existing behavior unchanged. `#channel` peeks use the live `ChannelPeekCard` (`openChannelPeekSession`) with expandable messages and reply-in-place, and ticket clicks follow T-510 (pinning the ticket peek outside Action Board while keeping direct right-rail opening inside Action Board).

## 1. Card States & Lifecycle

### Small (default on hover after 350 ms or keyboard focus)
- **Header row**:
  - Avatar (`Identicon`) + agent name (both clickable to open the agent's session in the main area when `openMain` is available, else `openRail` / `open`).
  - Harness label (`Claude Code`, `Codex`, `Antigravity`, `OpenCode`, `Hermes`).
  - State badge:
    - **Working**: green (`--lens-good`) with spinner (`Working`). Amber is never used for working.
    - **Needs you**: amber (`--lens-warning`) when a pending permission/question request exists (`Needs you`).
    - **Online** / **Idle**: positive/neutral dot (`Online` / `Idle`).
    - **Offline**: muted (`--lens-text-faint`) with moon icon (`Offline`).
  - **Header open icons** (replacing the legacy `PeekFoot` bar on agent peeks):
    - **Open in main area** (`SquareArrowOutUpRight`, tooltip `"Open in main area"`) → invokes `openMain()`, closes card.
    - **Open in right rail** (`PanelRight`, tooltip `"Open in right rail"`) → invokes `openRail()` / `actions.open()`, closes card.
- **Line 2**: Currently running tool (`liveTool.title`) while working when reported by the stream, else `work`, else `"Not on anything the app knows of"`.
- **Latest message**: At most 1 latest message row; clicking it expands the card in place and places focus in the message box.
- **Waiting request summary**:
  - **Command permission**: compact row with command preview, **Allow once** (`Check`), and **Deny** (`X`) buttons directly on the small card.
  - **Question**: compact clickable row; clicking expands the card to answer in place.
- **Bottom-edge chevron**: `ChevronDown` along the card's bottom edge (tooltip `"Expand chat"`, or `"Expand chat (unsent draft)"` when a draft exists; no words) expands the card in place and focuses the message box.
- **No message box** is shown in the small size.
- **Dismissal**: Closes when pointer leaves (150 ms close delay), on container scroll/wheel, on `Escape`, or on click outside.

### Expanded (in place)
Triggered by:
1. **Clicking an `@agent` mention chip** (or pressing `Enter` on a focused chip) — opens **already expanded** with focus placed directly in the message box.
2. **Clicking the bottom-edge chevron** on the small card — expands in place with focus in the message box.
3. **Clicking the latest message preview** on the small card — expands in place with focus in the message box.
4. **Clicking a waiting question** on the small card — expands in place to answer.

Contents:
- Same header row (width, avatar/name, harness, state, main/rail open icons).
- **Recent conversation transcript**: Bounded scrollable list (`role="log"`), auto-scrolled to the latest message, updating live as messages stream in while the card is open.
- **Full waiting request** (when pending):
  - Permission command block, optional working directory chip, **Allow once**, **Always for `<command>`** (when a Lens rule offer exists), and **Deny**.
  - Question prompt, description, lettered option buttons, and `"Something else"` custom write-in form.
- **Inline message box** (rounded composer shell matching `composer.css`, borderless `<textarea>`, round primary send button with `ArrowUp`):
  - `Enter` sends; `Shift+Enter` inserts a newline.
  - Offline agents keep honest feedback (disabled composer with `"Offline"` indicator; never fabricates held/queued delivery).
  - Real send failures restore the draft and surface the error inline.
- **Bottom-edge chevron**: Flips to `ChevronUp` (tooltip `"Collapse"`), returning to the small size while preserving any unsent draft.
- **Dismissal**:
  - **Stays open** when pointer leaves and when the surrounding chat scrolls.
  - **Closes immediately** on `Escape` (returning focus to the chip) or on a click elsewhere (`onPointerDownOutside`), **even when there is unsent draft text**.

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
- `ChannelPeekCard` renders `#channel` peeks on hover/focus with latest 2 messages (expandable to 8 messages) and an inline reply composer, while clicking the `#channel` chip opens the channel.
- Ticket clicks (T-510): `InActionBoardHost` positively identifies Action Board surfaces (`ActionBoardDetail`, `ActionBoardViews`, `ActionBoardList`); inside Action Board with a rail available, clicking a ticket chip opens the right rail directly; outside Action Board (including ordinary docked `ChatPanel` chats), clicking pins the ticket peek card open with a `"Go to Action Board"` button (alternate-click still opens the popup).
- Providers that only implement `peek()` (non-Nexus or lightweight test providers) seamlessly render read-only peek cards without live streaming or send.
