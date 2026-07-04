# Failure Surfacing Contract - standard-contract spec

Status: RATIFIED (liv, 2026-07-04) - authored ellie - countersigned cara
Tracker row: C2 in /home/developer/Projects/egregore-lens/internal/trackers/missing-contracts-hunt.md
Reference implementation of the pattern: /home/developer/Projects/egregore-lens/internal/design/header-contract.md
> **Tracker** · row C2 · stage: **🟦 QUEUED** · spec: ellie · build: ⏸ paused (ellie on loan; percy overflow next)
> 🟦 gate queued — catch-site audit per I7/I8
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision - what owns this seam

Failure surfacing is owned by the user-action failure helper in
/home/developer/Projects/egregore-lens/src/stores/userActions/userActionErrors.ts.
Plugin `ctx.fail`, plugin backend failure reporters, and visible surface-load
catches are adapters into that helper; they do not invent parallel toast,
logging, or swallow paths.

The seam covers any catch site that is downstream of a user action, plugin
invoke, visible surface load, visible session load, composer submit, or
activation path. A visible failure may render fallback data only after it has
derived a failure record and surfaced the failure through the required channels.

This contract does not make every background probe fatal. It requires every
non-surfaced catch to be explicitly classified as an exemption so the gate can
distinguish an intentional optional probe from another blank UI.

## 1. The derived record

```ts
type FailureSurfaceKind =
  | "interaction-log"
  | "toast"
  | "inline-alert"
  | "activation-state"
  | "rethrow";

type FailureOwner =
  | "core"
  | "workbench"
  | "session"
  | "composer"
  | `plugin:${string}`;

type FailureSurfaceRecord = {
  kind: "surfaced";
  owner: FailureOwner;
  area: string;
  action: string;
  userMessage: string;
  detail: string | null;
  surfaces: readonly FailureSurfaceKind[];
  inlineTarget?: {
    role: "alert";
    container: string;
  };
  toast: boolean;
  logInteraction: true;
  rethrow: boolean;
};

type FailureExemptionReason =
  | "background-probe"
  | "capability-detection"
  | "optional-cache"
  | "best-effort-prefetch";

type FailureExemptionRecord = {
  kind: "exempt";
  owner: FailureOwner;
  action: string;
  reason: FailureExemptionReason;
  userVisible: false;
  fallback: string;
};

type FailureCatchSiteRecord = FailureSurfaceRecord | FailureExemptionRecord;
```

Current record producers:

- /home/developer/Projects/egregore-lens/src/stores/userActions/userActionErrors.ts:14
  produces the canonical interaction-log plus optional toast/setError record.
- /home/developer/Projects/egregore-lens/src/stores/userActions/userActionErrors.ts:30
  wraps async user actions and returns `undefined` only after surfacing.
- /home/developer/Projects/egregore-lens/src/plugin/registerManifestPlugins.tsx:229
  adapts plugin backend failures into the same helper.
- /home/developer/Projects/egregore-lens/src/plugin/registerManifestPlugins.tsx:314
  exposes the plugin `ctx.fail` door.

## 2. Derivation rules

Inputs:

1. The catch site and the user-visible action or load it protects.
2. The failure helper options at
   /home/developer/Projects/egregore-lens/src/stores/userActions/userActionErrors.ts:4.
3. Plugin context doors at
   /home/developer/Projects/egregore-lens/src/plugin/registerManifestPlugins.tsx:227.
4. Surface-local inline state when the failed operation owns visible content.

Rules:

1. A user-action catch derives `FailureSurfaceRecord` by calling
   `surfaceUserActionError`, `runUserAction`, `fireUserAction`, or the plugin
   `ctx.fail` adapter. Direct `console.warn`, empty `catch`, or fallback-only
   state updates are not a surfaced record.
2. A plugin backend failure derives through the plugin backend failure reporter
   at /home/developer/Projects/egregore-lens/src/plugin/registerManifestPlugins.tsx:229.
   Backend wrappers may suppress duplicate toasts with `toast: false`, but they
   still must log the failure and return the formatted message.
3. A visible surface-load failure must surface both globally and locally:
   the global route is `ctx.fail` or `surfaceUserActionError`; the local route
   is an inline `role="alert"` or activation-state error in the surface body
   before any empty fallback renders.
4. The accepted Nexus thread-history shape is the precedent:
   /home/developer/Projects/egregore-lens/plugins/lens.nexus/ui/components/Conversation.tsx:34
   calls `ctx.fail`, stores `loadError`, renders `role="alert"` at
   /home/developer/Projects/egregore-lens/plugins/lens.nexus/ui/components/Conversation.tsx:88,
   and only then renders zero channel rows.
5. A non-surfaced catch is legal only when it derives a
   `FailureExemptionRecord` with `userVisible: false` and one of the enumerated
   reasons. Capability probes such as
   /home/developer/Projects/egregore-lens/src/ui/features/chat/attachments/useImageAttachment.ts:194
   may qualify; visible content loads such as
   /home/developer/Projects/egregore-lens/src/ui/extensions/action-board/ActionBoardSurface.tsx:479
   do not.
6. A catch site may rethrow after surfacing, but it may not rethrow instead of
   surfacing unless the caller immediately derives the record.

## 3. Invariants (testable statements - each becomes a conformance test)

I1. Every catch site in app, workbench, session, plugin UI, and plugin runtime
paths derives exactly one `FailureCatchSiteRecord`.

I2. A catch that protects a visible user action must include
`"interaction-log"` in `surfaces`. Current canonical evidence is
/home/developer/Projects/egregore-lens/src/stores/userActions/userActionErrors.ts:19.

I3. A catch that protects visible surface content must include either
`"inline-alert"` or `"activation-state"` in `surfaces`. A toast/log alone is
not sufficient for visible content that would otherwise render blank.

I4. Plugin code never imports the toast store directly for canonical failure
surfacing. It calls `ctx.fail` or a backend invoke path that already routes
through /home/developer/Projects/egregore-lens/src/plugin/registerManifestPlugins.tsx:314.

I5. `catch {}` and `catch (() => fallback)` patterns are illegal unless they
are paired with an explicit `FailureExemptionRecord` and the operation is
not user-visible.

I6. A fallback empty list, empty transcript, disabled composer, or blank
surface is illegal unless the same code path renders the surfaced failure
record in the affected surface.

I7. Gate location: the catch-site audit runs before render as part of the
workbench/plugin conformance suite. It rejects new unclassified catches and
fixture-proves the accepted `ctx.fail + inline alert` surface-load pattern.

I8. CI gate location: when the gate lands, the catch-site audit is included in
the command that protects plugin/workbench contracts, not left as an optional
manual script.

## 4. Silent-violation mode this kills

The motivating failure is the Nexus thread transcript incident: a failing
`ui.conversationRows("thread", target)` path caught the error, called a
context failure hook, set rows to `[]`, and the live app looked like an empty
thread. The current patched shape in
/home/developer/Projects/egregore-lens/plugins/lens.nexus/ui/components/Conversation.tsx:34
keeps the global failure route and adds an inline alert so the blank transcript
cannot be mistaken for an empty channel.

The broader killed class is visible work vanishing behind `catch` blocks:
project loads falling back to `[]` at
/home/developer/Projects/egregore-lens/src/ui/extensions/action-board/ActionBoardSurface.tsx:105
and /home/developer/Projects/egregore-lens/src/ui/extensions/action-board/ActionBoardSurface.tsx:485
are the shape the gate must make impossible without a surfaced record or an
explicit non-visible exemption.

## 5. Out of scope

- This contract does not define the visual styling of inline error panels.
- This contract does not define retry-button UX beyond requiring the failure
  to be visible and attributed.
- This contract does not replace domain-specific recovery contracts such as
  /home/developer/Projects/egregore-lens/docs/contracts/gateway-resolution.md.
- This contract does not make optional background probes fatal; it makes their
  exemption explicit and auditable.
