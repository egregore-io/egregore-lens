# Chat Row-Renderer Registry Contract — standard-contract spec

Status: RATIFIED (liv, 2026-07-04) · authored cara
Tracker row: C3 in /home/developer/Projects/egregore-lens/internal/trackers/missing-contracts-hunt.md
Origin: the #33 extension point (channel renderer evicted from core) + the
height-estimation boundary flagged in percy's #33 report and never pinned.
> **Tracker** · row C3 · stage: **🟦 QUEUED** · spec: cara · build: cara
> 🟦 gate queued
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision — what owns this seam

The registry at
/home/developer/Projects/egregore-lens/src/ui/features/chat/rendering/chatRenderRegistry.ts
is the ONLY router from a row's `renderKind` to a special renderer. Core keeps
a closed built-in switch; registered (plugin) kinds resolve by fallthrough.
`ChatRenderKind = BuiltInChatRenderKind | (string & {})` — core never
enumerates a plugin kind (prime law).

## 1. The derived record

```ts
registerChatRowRenderer(kind: string, Component: SpecialChatRowRenderer): () => void
// returns the unregister; registration is idempotent-safe for HMR/tests
getSpecialChatRowRenderer(route): Component | null   // built-ins first, then registered
isSpecialChatRenderKind(kind): boolean               // built-ins ∪ registered
estimateSpecialChatRenderHeight(route): number | null // BUILT-INS ONLY (see §2)
```

## 2. Derivation rules — the height-estimation boundary (pinned)

- The estimator answers ONLY for built-in kinds. For registered kinds it
  returns `null`, and the virtualized transcript MUST measure those rows live
  (`virtualizer.measureElement`) — plugin rows are never given a guessed
  height and never overlap/jitter from a stale estimate.
- A plugin wanting estimated heights is a FUTURE versioned extension of the
  registration signature (kind, Component, estimator?) — not an ad-hoc side
  table. Until then, measured-live is the contract, not an accident.
- Unknown `renderKind` (plugin unloaded, stale persisted rows): the row falls
  back to DEFAULT message rendering — visible content, never a blank row,
  never a crash.

## 3. Invariants (conformance tests)

- **I1**: registration returns a working unregister; double-registration of
  the same kind replaces (idempotent), never duplicates.
- **I2**: built-in resolution is untouched by registrations (core switch
  first); a registered kind never shadows a built-in name — registering a
  built-in kind is a registration-time hard error.
- **I3**: unknown renderKind renders the default message path (fixture test:
  row with `renderKind: "not-registered"` shows its content).
- **I4**: `estimateSpecialChatRenderHeight` returns `null` for every
  registered kind; the virtual path measures live (test at the LensMessageView
  virtualization seam).
- **I5**: prime-law grep gate — no registered kind literal appears under
  `src/` (the generalized `rg channel_message src = 0` gate from #33).
- **I6**: declared↔bound stays covered by the plugin activation gate
  (existing).

## 4. Silent-violation mode this kills

Long plugin transcripts jitter/overlap under virtualization because plugin
rows silently rode a built-in height guess (or none) — invisible in short
tests. And: a stale persisted row with an unloaded plugin's kind renders
blank. Both become tested behavior.

## 5. Shared tool outcome presentation

`ToolCallChip.status = unknown` means observation ended without an authoritative
tool result, not execution success or failure. Row, group and shell renderers
show neutral “Result unavailable”, leave retained partial output inspectable,
and do not count unknown calls as successful reads/edits. Explicit later
same-occurrence done/error may replace that presentation. Empty explicit done
remains done; absence of output alone never implies unknown. Shell output
selection preserves exact command/current-slot/history precedence even when
the available structured output is truncated.

## 6. Consumer: Nexus harness notice rows

The Nexus plugin registers the row kind `nexus_harness_notice` through
this registry (register on activation, dispose on deactivation; no core
kind, no height estimate, no manifest change). Its session projection
(`plugins/lens.nexus/ui/chatContract.ts`) stamps it, after the bus-tile
check, only on an input-lane row whose WHOLE trimmed body parses
completely with the plugin's harness grammar
(`plugins/lens.nexus/ui/harnessNoticeParser.ts`): one
`<task-notification>`, task notifications in one `<system-reminder>`,
or one agent message in one of the two observed harness framings. The
agent envelope `<agent-message …>` must carry exactly one non-blank
`from` attribute (attributes are read at token boundaries, never by
searching raw text). Standalone turn: the exact line "Another Claude
session sent a message:", the envelope, then the harness paragraph.
Mid-turn: inside `<system-reminder …>` (whose close may repeat its
opener's attributes exactly), the exact line "Another Claude session sent
a message while you were working:", the envelope, then the harness
paragraph followed by the after-sentence. The text after the envelope must
equal the complete observed boilerplate (the paragraph; for mid-turn, the
paragraph, a space and the after-sentence, verbatim in
`plugins/lens.nexus/ui/harnessNoticeParser.ts`), with only two
equivalences: typographic quotes and apostrophes read as straight, and
whitespace runs (line wraps included) read as one space; em dashes and
every other character must match. Only the sender and the message body
vary. Unknown wording, a bare envelope, other surrounding prose, an
invented lead-in, extra text, any leftover markup, an unclosed or second
block, input over 262,144 characters, or more than 4,194,304 parse steps
keeps the ordinary row. No transport metadata distinguishes
harness-injected input at the projection today. Presentation only: the
agent's `from` is reported text, never a verified sender.

The renderer (`plugins/lens.nexus/ui/harnessNotice.tsx`) draws each
notice with the same `SignalTileShell` as bus tiles, collapsed by
default, and keeps the complete original row once, verbatim, in a
`source` row. Per §2 the kind is measured live, and per I3 an unloaded
plugin leaves the row on the default message path (readable plain text).

## 7. Out of scope

The estimator-extension design (versioned kernel-API change when a plugin
needs it); lane decoration rules (owned by
/home/developer/Projects/egregore-lens/docs/contracts/session-lane-purity.md).
