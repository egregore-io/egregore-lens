# Session-Lane Purity Contract — standard-contract spec

Status: RATIFIED (liv, 2026-07-04) · authored cara
Tracker row: C10 in /home/developer/Projects/egregore-lens/internal/trackers/missing-contracts-hunt.md
Origin: "liv's blessed shape" comment + Owner's ruling (session lanes are
regular chats), previously enforced only by comment + one test.
> **Tracker** · row C10 · stage: **🟩 ENFORCED** · spec: cara · build: cara
> 🟩 enforced at `src/ui/workbench/contracts/chatLanePurity.ts` (DEV hard-error in `buildChatContract`); gates `src/ui/workbench/contracts/chatLanePurity.test.ts`
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0.a Amendment — D5 signal tiles (Owner, 2026-07-05)

Owner's D5 ruling post-dates ratification: session-lane turns that carry
`<nexus ...>` bus blocks render as D5 signal tiles — a per-ROW plugin
renderKind inside a `presentation: "conversation"` lane. The LAW is amended:

```ts
// LAW (amended): presentation === "conversation" => customAddOns = []
// pluginRowKinds are PERMITTED in any presentation — row decoration is
// registry-gated (C3 fallback), lane chrome (composer add-ons) is not.
```

I1 below is superseded accordingly; I2 stands. Ratifier (liv) notified.

## 0. Decision — what owns this seam

The chat contract derivation owns lane purity. A conversation surface whose
`presentation` is `"conversation"` is a PLAIN 1:1 chat: core rendering, core
composer, no plugin chrome. Only `presentation: "thread"` (and future
declared presentations) may carry plugin render kinds or composer add-ons.

Prime-law note: this invariant is expressed GENERICALLY — core never names a
plugin kind. "Plugin render kind" means: any `renderKind` that is not in the
built-in set of /home/developer/Projects/egregore-lens/src/ui/features/chat/rendering/chatRenderRegistry.ts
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
  compliant shape: /home/developer/Projects/egregore-lens/plugins/lens.nexus/ui/chatContract.ts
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
  /home/developer/Projects/egregore-lens/plugins/lens.nexus/ui/chatContract.test.ts).

## 4. Silent-violation mode this kills

A plugin (or future core feature) decorates 1:1 session lanes with
channel-style chrome; nothing fails; the operator's direct line to an agent
stops looking like a chat. Caught today only by human review.

## 5. Out of scope

New presentations (each future presentation declares its OWN allowed
decoration set when introduced); renderer fallback behavior (owned by
/home/developer/Projects/egregore-lens/docs/contracts/chat-row-renderer-registry.md).
