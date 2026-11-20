# Footer / Status Contract — standard-contract spec

Status: RATIFIED (liv, 2026-07-04) · authored beatrice
Tracker row: L3 in `internal/trackers/missing-contracts-hunt.md`
Reference implementation of the pattern: `internal/design/header-contract.md`
> **Tracker** · row L3 · stage: **🟩 DONE** · spec: beatrice · build: beatrice
> 🟩 ENFORCED — merged 095f1b6; 10/10 L3 tests + 83 chat suite + tsc; pixel-identical wire boot (liv gate)
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision — new builder for the ChatPanel footer/status seam

`buildFooterStatusContract` is a NEW module in `src/ui/workbench/contracts/`.
It owns the bottom status strip's derived record: lifecycle pill, overseer
badge, pager chip, workspace summary, and token meter. It does not replace
`ChatContract`; it consumes `ChatContract` plus explicit view inputs such as
`stalled` and `tokenMode`.

Current evidence:
- `ChatPanel` exposes arbitrary `belowComposer` and `statusDock` slots
  (`src/ui/features/chat/ChatPanel.tsx:43-48`) and seats them directly
  (`src/ui/features/chat/ChatPanel.tsx:175-184`).
- `ChatSurface` decides placement ad hoc: normal sessions use `belowComposer`,
  while empty drafts use `statusDock` (`src/ui/features/chat/ChatSurface.tsx:152-158`).
- `BottomStatusBar` reads `useChatPort()` directly inside the render component
  (`src/ui/features/chat/ChatSurface.tsx:210-222`) and computes token/profile/
  auxiliary display locally (`src/ui/features/chat/ChatSurface.tsx:224-251`).
- The lifecycle status mapping is already pure but only covers the pill, not
  the full footer row (`src/ui/features/chat/ChatStatusPill.tsx:17-28`).

## 1. The derived record

```ts
export type FooterStatusPlacement = "below-composer" | "status-dock" | "hidden";

export type FooterLifecycleTone = "danger" | "warn" | "busy" | "ready" | "idle";

export type FooterStatusContract = {
  branch: "chat";
  placement: FooterStatusPlacement;
  lifecycle: {
    label: "Error" | "Stalled" | "Processing" | "Ready" | "Booting…";
    tone: FooterLifecycleTone;
    indicator: "spinner" | "dot";
    title: string;
  };
  overseer: null | {
    state: "error" | "active" | "idle";
    label: string;
    title: string;
  };
  pager: null | {
    state: "active" | "idle";
    label: "Pager";
    count: number | null;
    title: string;
    action: { kind: "activate-pane"; paneId: "aux_lane"; slot: "right" };
  };
  workspaceSummary: {
    text: string;
    title: string;
    profileName: string;
    provider: string;
    scaffoldNames: string[];
  };
  tokenMeter: {
    mode: "current" | "total";
    label: string;
    currentTokens: number | null;
    lifetimeTokens: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    scaffoldTokens: number;
    fallback: "none" | "current-uses-lifetime" | "unknown";
    title: string;
    nextMode: "current" | "total";
  };
};
```

`ChatPanel` renders the footer/status row from this record. Session-specific
data enters through `ChatContract` and explicit builder inputs; `ChatPanel` and
the footer view do not call `useChatPort()`.

## 2. Derivation rules

Inputs: `ChatContract`, `stalled`, `tokenMode`, and `emptyDraft`.

- `placement`:
  - `emptyDraft === true` ⇒ `"status-dock"` (current draft behavior);
  - otherwise ⇒ `"below-composer"`;
  - `"hidden"` is reserved for surfaces that explicitly opt out.
- A docked composer with no footer contract reserves the same status-row
  height as layout spacing, without rendering invented lifecycle/status data.
  Explicit `below-composer`, `status-dock`, or `hidden` placements do not gain
  this extra spacing. The measured bottom occlusion includes the reserved area.
- `lifecycle` follows the existing priority exactly:
  1. `bootError` ⇒ Error/danger/dot;
  2. `stalled` ⇒ Stalled/warn/dot;
  3. `inFlight` ⇒ Processing/busy/spinner;
  4. `ready` ⇒ Ready/ready/dot;
  5. otherwise Booting…/idle/dot.
  This preserves `computeChatStatus` (`src/ui/features/chat/ChatStatusPill.tsx:17-28`).
- `overseer`: present when the auxiliaries add-on reports an overseer status,
  or when profile settings enable overseer but no status has arrived yet.
  Today's fallback object is created inline
  (`src/ui/features/chat/ChatSurface.tsx:255-265`).
- `pager`: present when context pager is enabled by profile settings OR aux lane
  state is non-empty. State is active when any lane is queued/running
  (`src/ui/features/chat/ChatSurface.tsx:294-312`,
  `src/ui/features/chat/ChatSurface.tsx:362-395`).
- `workspaceSummary.text`: profile name + provider + up to four scaffold names,
  preserving today's summary shape (`src/ui/features/chat/ChatSurface.tsx:236-250`).
- `tokenMeter.currentTokens`: `snapshot.usage.loaded` first, then lifetime total
  fallback. When the fallback is used, `fallback` is `"current-uses-lifetime"`.
  This preserves the current token-footer hardening behavior
  (`src/ui/features/chat/ChatSurface.tsx:224-235`,
  `src/ui/features/chat/ChatSurface.test.tsx:127-149`).
- `tokenMeter.lifetimeTokens`: active session total, or input + output if total
  is absent. `inputTokens` and `outputTokens` come from `activeSessionMeta`.
- `tokenMeter.scaffoldTokens`: sum of scaffold `state.tokens`.
- `tokenMeter.mode`: explicit builder input; the view may toggle local state,
  but the renderer receives a new contract instead of recomputing token labels.

### The source split

- **Session/runtime truth comes from `ChatContract`.** `chatPortToContract`
  already maps lifecycle, snapshot, profile, auxiliaries, and tool data from the
  port into a contract (`src/ui/features/chat/lens-copilot/adapters/chatPortContract.ts:40-103`).
- **View-only state is explicit input.** `stalled`, `tokenMode`, and
  `emptyDraft` are not smuggled through the contract; they are builder inputs
  because they come from UI monitors or local display state.
- **Placement is contract state, not arbitrary slot choice.** The footer cannot
  be seated by whichever caller remembers to pass `belowComposer` or `statusDock`.

## 3. Invariants

- **I1 single footer owner:** `ChatPanel` receives a footer/status contract, not
  arbitrary `belowComposer` and `statusDock` nodes for the built-in status bar.
- **I2 no port reads in footer render:** the footer status component and
  `ChatPanel` do not call `useChatPort()`; data enters through
  `FooterStatusContract`.
- **I3 lifecycle priority:** Error > Stalled > Processing > Ready > Booting…
  stays unchanged. Existing status-pill tests are the seed
  (`src/ui/features/chat/ChatStatusPill.test.tsx:5-23`).
- **I4 placement is explicit:** empty draft status renders in `status-dock`;
  non-empty chat renders below the composer; no caller chooses by hand.
- **I5 token fallback is named:** when current-context tokens are missing but
  lifetime tokens exist, the contract reports `fallback:"current-uses-lifetime"`
  and the title says the current context is not loaded. Existing coverage proves
  the behavior (`src/ui/features/chat/ChatSurface.test.tsx:127-149`).
- **I6 pager action is declared:** the pager chip action is always
  `{kind:"activate-pane", paneId:"aux_lane", slot:"right"}`; render code never
  hardcodes `requestPaneActivation("aux_lane", {slot:"right"})`.
- **I7 fixed row order:** lifecycle cluster → overseer badge → pager chip →
  workspace summary → token meter. No feature inserts footer content outside
  this order.
- **I8 panel-wide consumer path:** any ChatPanel consumer that wants the standard
  status row must supply/build `FooterStatusContract`; it cannot bolt a parallel
  footer into the panel.

Hard-error gate: no registration-time gate is needed for the built-in session
footer because L3 introduces no contribution field. The enforcement gates are
contract-builder tests plus a ChatPanel prop-shape change that removes the
unowned status-bar slots for built-in footer content. Any future plugin footer
seat must be added as a separate registration-gated contribution field.

## 4. Silent-violation mode this kills

Today's footer is a hand-built row inside `ChatSurface`: token usage, Ready /
Processing / Stalled, model/provider summary, overseer, pager, and placement are
all local render decisions. That let features bolt into the footer without a
single owner and already produced token-footer ambiguity when current context
was not loaded. L3 makes the status strip a derived record with named fallback
modes, fixed seating, and one consumer.

## 5. Out of scope

- A visual redesign of the footer/status bar.
- New plugin footer binding API. If plugins need footer seats later, that gets a
  separate manifest/ctx contract and a registration hard gate.
- Changing `ChatContract` lifecycle semantics.
- Replacing `ChatStatusPill`; the mapping it owns is reused by the contract.
