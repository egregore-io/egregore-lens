# Extension to pane adapter Contract - standard-contract spec

Status: RATIFIED (liv, 2026-07-04) - authored percy - countersigned cara
Tracker row: C9 in /home/developer/Projects/egregore-lens/internal/trackers/missing-contracts-hunt.md
Reference implementation of the pattern: /home/developer/Projects/egregore-lens/internal/design/header-contract.md
> **Tracker** · row C9 · stage: **🟩 DONE** · spec: percy · build: percy
> 🟩 ENFORCED — merged; exhaustive key policy verified in source (cara) + liv suite green
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision - what owns this seam

The extension host owns translation from a registered
`ExtensionSurfaceContribution` to the workbench's `PaneContribution` and
fallback `SurfaceInstance` records.

The seam is currently implemented in
/home/developer/Projects/egregore-lens/src/stores/extensions/extensionPaneContributions.tsx. The source of
truth is the registered extension surface from
/home/developer/Projects/egregore-lens/src/ports/extensions/ExtensionPort.ts:85. The workbench consumes the
synthesized pane contribution through
/home/developer/Projects/egregore-lens/src/ui/workbench/protocol/panes.ts:76.

This contract does not make extension surfaces special core behavior. It
defines the adapter record core must use so extension-owned declarations reach
the pane/render/chrome contracts completely or fail at the adapter gate.

## 1. The derived record

The contract record is `ExtensionPaneAdapterContract`.

```ts
type ExtensionSurfaceFieldPolicy =
  | {
      destination:
        | "pane-contribution"
        | "surface-instance"
        | "render-prop"
        | "open-input-only"
        | "launcher-only"
        | "not-pane-relevant";
      required: boolean;
    };

type ExtensionPaneAdapterContract = {
  contributionId: string;
  source: {
    extensionId: RegisteredExtension["id"];
    surfaceId: ExtensionSurfaceContribution["id"];
    surface: ExtensionSurfaceContribution;
  };
  paneContribution: PaneContribution;
  fallbackSurface: SurfaceInstance;
  fieldPolicy: {
    [K in keyof ExtensionSurfaceContribution]: ExtensionSurfaceFieldPolicy;
  };
};
```

Initial field policy:

| `ExtensionSurfaceContribution` field | Destination |
|---|---|
| `id`, `label`, `preferredChrome`, `preferredSlot` | pane-contribution and/or fallback surface identity |
| `description`, `listed`, `restorableParams` | launcher/nav metadata; not directly rendered by pane adapter |
| `HeaderControls`, `HeaderRightControls` | pane-contribution |
| `header`, `headerFactory` (C36 descriptor declaration and factory) | pane-contribution (fill the synthesized `HeaderControls` title seat; see [surface-header-descriptor.md](./surface-header-descriptor.md)) |
| `headerInset`, `presentation`, `regionClaim`, `companionOf` | open-input / surface-instance contract fields; adapter must not invent values |
| `Render` | render-prop |

The policy table must be written as an exhaustive TypeScript object:

```ts
const extensionPaneAdapterFieldPolicy = {
  // one key for every ExtensionSurfaceContribution key
} satisfies Record<keyof ExtensionSurfaceContribution, ExtensionSurfaceFieldPolicy>;
```

## 2. Derivation rules

Inputs:

1. Registered extension surfaces from
   /home/developer/Projects/egregore-lens/src/stores/extensions/extensionHost.ts.
2. Surface contribution shape from
   /home/developer/Projects/egregore-lens/src/ports/extensions/ExtensionPort.ts:85.
3. Active pane shape from
   /home/developer/Projects/egregore-lens/src/ui/workbench/protocol/panes.ts:76.
4. Surface contract builder from
   /home/developer/Projects/egregore-lens/src/ui/workbench/contracts/buildSurfaceContract.ts.

Rules:

1. `resolveExtensionPaneContribution` returns a pane contribution only for
   extension panes with a registered extension surface. Current evidence:
   /home/developer/Projects/egregore-lens/src/stores/extensions/extensionPaneContributions.tsx:35.
2. The contribution id is always the stable extension/surface id produced by
   `extensionPaneContributionId`. Current evidence:
   /home/developer/Projects/egregore-lens/src/stores/extensions/extensionPaneContributions.tsx:62.
3. Header controls are declaration-driven. `HeaderControls` and
   `HeaderRightControls` may only render when the registered surface declares
   those components. Current evidence:
   /home/developer/Projects/egregore-lens/src/stores/extensions/extensionPaneContributions.tsx:55 and
   /home/developer/Projects/egregore-lens/src/stores/extensions/extensionPaneContributions.tsx:75.
4. Standard header props are always forwarded: `active`, `contract`, `pane`,
   `paneId`, `slot`, and `updateParams`. Current evidence:
   /home/developer/Projects/egregore-lens/src/stores/extensions/extensionPaneContributions.tsx:77 and
   /home/developer/Projects/egregore-lens/src/stores/extensions/extensionPaneContributions.test.tsx:232.
5. Render receives the complete extension render prop bundle:
   `chat`, `contract`, `extension`, `pane`, `surface`, and `updateParams`.
   Current evidence:
   /home/developer/Projects/egregore-lens/src/stores/extensions/extensionPaneContributions.tsx:133 and
   /home/developer/Projects/egregore-lens/src/stores/extensions/extensionPaneContributions.test.tsx:26.
6. The fallback `SurfaceInstance` built for compatibility render paths may not
   silently drop surface identity fields. Current evidence:
   /home/developer/Projects/egregore-lens/src/stores/extensions/extensionPaneContributions.tsx:171.
7. A new `ExtensionSurfaceContribution` key is illegal until the adapter field
   policy classifies it and either forwards it, explicitly marks it as
   out-of-band, or points to the contract that owns it.

## 3. Invariants (testable statements - each becomes a conformance test)

I1. `ExtensionPaneAdapterContract.fieldPolicy` is exhaustive over
`keyof ExtensionSurfaceContribution`. Adding a contribution field without a
policy row fails TypeScript.

I2. If a registered extension surface declares `HeaderRightControls`, the
synthesized `PaneContribution` exposes `HeaderRightControls` with standard
header props.

I3. If a registered extension surface does not declare `HeaderRightControls`,
the synthesized `PaneContribution` does not expose right-zone controls.

I4. `Render` is invoked with the registered extension object and registered
surface object, not with copied or partial shadows.

I5. `updateParams` always scopes updates to the active pane id.

I6. Fallback `SurfaceInstance` identity is complete: `kind: "extension"`,
`extensionId`, `extensionSurfaceId`, title, close policy, region affinity,
params, session id, and associations are preserved where present.

I7. Gate location: adapter drift is tested in
/home/developer/Projects/egregore-lens/src/stores/extensions/extensionPaneContributions.test.tsx and enforced
before render through the resolver path. Rendering may never be the first place
a missing field is noticed.

## 4. Silent-violation mode this kills

The historical incident was `HeaderRightControls`: the registered extension
surface could declare the right header seat, but the adapter did not forward it,
so the control was silently unrenderable until a specific test was added. The
current regression test is
/home/developer/Projects/egregore-lens/src/stores/extensions/extensionPaneContributions.test.tsx:232.

The broader killed class: an extension contribution field is added, the manifest
and extension code use it, but the extension-to-pane adapter never forwards it.
The UI then fails open or silently omits the feature.

## 5. Out of scope

- This contract does not define manifest schema validation. That belongs to
  /home/developer/Projects/egregore-lens/src/plugin/schema/.
- This contract does not define row rendering or height estimation. That belongs
  to /home/developer/Projects/egregore-lens/docs/contracts/chat-row-renderer-registry.md.
- This contract does not define which per-open fields may be supplied by callers
  instead of registered contribution truth. That belongs to
  /home/developer/Projects/egregore-lens/docs/contracts/surface-open-input.md.
