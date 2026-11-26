# Session-Lane Purity Contract — standard-contract spec

Status: RATIFIED (liv, 2026-07-04) · authored cara
Tracker row: C10 in /home/user/Projects/egregore-lens/internal/trackers/missing-contracts-hunt.md
Origin: "liv's blessed shape" comment + Earl's ruling (session lanes are
regular chats), previously enforced only by comment + one test.
> **Tracker** · row C10 · stage: **🟩 ENFORCED** · spec: cara · build: cara
> 🟩 enforced at `src/ui/workbench/contracts/chatLanePurity.ts` (DEV hard-error in `buildChatContract`); gates `src/ui/workbench/contracts/chatLanePurity.test.ts`
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0.a Amendment — D5 signal tiles (Earl, 2026-07-05)

Earl's D5 ruling post-dates ratification: session-lane turns that carry
`<nexus ...>` bus blocks render as D5 signal tiles — a per-ROW plugin
renderKind inside a `presentation: "conversation"` lane. The LAW is amended:

```ts
// LAW (amended): presentation === "conversation" => customAddOns = []
// pluginRowKinds are PERMITTED in any presentation — row decoration is
// registry-gated (C3 fallback), lane chrome (composer add-ons) is not.
```

I1 below is superseded accordingly; I2 stands. Ratifier (liv) notified.

## 0.b Amendment — the lane inbox (Earl, 2026-11-25, card T-248)

Earl: "nexus comments come as tool chips; I don't want it to look like a
tool chip, instead we put it in something like an inbox". This supersedes
0.a for the turns Nexus DELIVERS into an agent's session lane:

- A delivered turn is an input row whose text, once the paste envelope is
  removed, IS the daemon's envelope (a `<nexus-batch>` wrapper, or nothing
  but `<nexus …>` elements), starting on its own line. Operator text on separate lines
  after the envelope or before a complete trailing batch keeps its own bubble.
  Each direct child supplies one verbatim message. Fenced and unfenced Nexus
  examples in its body stay with the sender. Ambiguous framing preserves the
  original input. A harness notice, or any row that
  merely mentions a tag (prose, a code block, a quote, the agent's own text),
  is not one and stays whole as written. One classification
  (`sessionDelivery`) feeds both the conversation and the inbox. A delivered
  turn is no longer drawn as a D5 signal tile, nor as any row: no pill,
  icon or line in the conversation (Earl, 2026-11-25). Where it arrived is
  a quiet mark in the gutter right of the conversation column, level with
  the message row that follows it (the sender's 14 px avatar, a tiny count
  when more than one): an overlay of the inbox that adds no height to the
  rows, hidden when the gutter has no room; hover peeks inside the gutter,
  click opens the inbox at that item, and the inbox item can show its place
  in the conversation (a brief mark). Text typed after a paste stays the
  person's own row. The transcript's messages keep the turn as it came.
- The inbox floats over the conversation as an OVERLAY (the chat panel's
  `overlays` slot), never lane chrome and never a composer add-on, so I2
  stands: `addOns.custom` stays empty. It takes no width, never covers the
  composer or the scroll bar, and splits what Nexus delivered into DIRECT
  MESSAGES (DMs to the agent), CHANNELS (posts in channels it received,
  each marked with its channel) and NOTIFICATIONS (everything else;
  `kind="notification"` decides before `scope`), each with its own count
  and tab (Earl, 2026-11-25: channel posts are not DMs).
- The agent program's own events (a task notification, a subagent's
  report) are not Nexus deliveries: they stay in the conversation as
  harness notice rows. A subagent's report is folded by default (D-45):
  which subagent, that it reported, when; its text one click away, never
  drawn as the person's text.
- An agent's own text quoting a bus block keeps the D5 signal tile;
  channels and DMs are unchanged.
- Keys: Alt+I opens and closes the inbox from the lane, never from a place
  that types or keeps its own keys (input, textarea, select, editable or
  editor surface, another dialog); Esc closes it only when the inbox has
  focus or focus was left on nothing with no other layer open.
- Read state is per viewer (Gateway and proved local operator), kept beside
  the rail unread marks (`rail-read-marks.sqlite3`; commands
  `nexus.inbox_marks`, `nexus.inbox_seen`) and survives a restart.

Pins: /home/user/Projects/egregore-project/egregore-lens-inbox/plugins/lens.nexus/ui/laneInbox.test.ts
(classification, counts, read state, held and failed),
laneInboxLandings.test.ts (a delivery draws no row; where it arrived),
LaneInbox.test.tsx (tab, peek, panel, focus, narrow, the gutter mark),
laneInboxReads.test.ts and lens_nexus_plugin/tests/test_lane_inbox_read_marks.py
(persistence), tests/browser/lane-inbox.mjs (Chromium: nothing overlaps the
composer or the scroll bar at narrow and wide lane widths; marks sit in the
gutter and add no height; the failed-delivery dot; a folded builder's report).

## 0. Decision — what owns this seam

The chat contract derivation owns lane purity. A conversation surface whose
`presentation` is `"conversation"` is a PLAIN 1:1 chat: core rendering, core
composer, no plugin chrome. Only `presentation: "thread"` (and future
declared presentations) may carry plugin render kinds or composer add-ons.

Prime-law note: this invariant is expressed GENERICALLY — core never names a
plugin kind. "Plugin render kind" means: any `renderKind` that is not in the
built-in set of /home/user/Projects/egregore-lens/src/ui/features/chat/rendering/chatRenderRegistry.ts
(the registry knows built-in vs registered without naming either).

## 1. The derived record

For every built `ChatContract`:

```ts
type LanePurity = {
  presentation: "conversation" | "thread";
  pluginRowKinds: string[];      // renderKinds present that are NOT built-in
  customAddOns: string[];        // addOns.custom ids present
};
// LAW: presentation === "conversation" ⇒ pluginRowKinds = [] ∧ customAddOns = []
```

## 2. Derivation rules

- Producers (core chat, any plugin contract builder) stamp `renderKind` and
  `addOns.custom` ONLY under a non-conversation presentation. Evidence of the
  compliant shape: /home/user/Projects/egregore-lens/plugins/lens.nexus/ui/chatContract.ts
  (thread mode stamps `channel_message` + the posting-identity chip; session
  mode leaves rows and add-ons plain — with tests).
- The check is derivable purely from the contract object — no renderer
  involvement, no plugin knowledge.

## 3. Invariants (conformance tests)

- **I1**: a contract with `presentation: "conversation"` contains zero
  transcript rows whose `renderKind` is outside the built-in set.
- **I2**: same contract contains zero `addOns.custom` entries.
- **I3**: the derivation check runs at contract build (DEV hard-error in
  `buildChatContract` or the adapter seam) — fail-safe, not render-time.
- **I4**: plugin suites keep their own positive/negative pins (nexus:
  thread stamps, session stays plain — existing tests in
  /home/user/Projects/egregore-lens/plugins/lens.nexus/ui/chatContract.test.ts).

## 4. Silent-violation mode this kills

A plugin (or future core feature) decorates 1:1 session lanes with
channel-style chrome; nothing fails; the operator's direct line to an agent
stops looking like a chat. Caught today only by human review.

## 5. Out of scope

New presentations (each future presentation declares its OWN allowed
decoration set when introduced); renderer fallback behavior (owned by
/home/user/Projects/egregore-lens/docs/contracts/chat-row-renderer-registry.md).
