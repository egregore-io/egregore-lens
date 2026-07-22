# SurfaceInstance rehydration Contract - standard-contract spec

Status: RATIFIED (liv, 2026-07-04) - authored percy - countersigned cara
Tracker row: C1 in /home/developer/Projects/egregore-lens/internal/trackers/missing-contracts-hunt.md
Reference implementation of the pattern: /home/developer/Projects/egregore-lens/internal/design/header-contract.md
> **Tracker** · row C1 · stage: **🟩 DONE** · spec: percy · build: percy
> 🟩 ENFORCED — merged; liv mutation probe: unpoliced SurfaceInstance field fails tsc at schema:76 naming the field; gate cannot rot
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision - what owns this seam

The layout persistence layer owns rehydration of tiled workbench structure.
The seam starts at /home/developer/Projects/egregore-lens/src/stores/workbench/layout/persistence.ts and ends at a valid
`WorkbenchLayoutState` from /home/developer/Projects/egregore-lens/src/ui/workbench/protocol/tiling.ts.

This contract does not create a second layout model. It defines the single
rehydration schema for the existing `SurfaceInstance` and `WorkbenchLayoutState`
records: which fields are persisted, which fields are backfilled from registered
sources, which fields are rejected, and how drift becomes red before a reload
can silently drop a new field.

The current implementation already proves the bug class:
/home/developer/Projects/egregore-lens/src/stores/workbench/layout/persistence.ts:107 backfills
`detachable`; /home/developer/Projects/egregore-lens/src/stores/workbench/layout/__tests__/layoutPersistence.test.ts:167
pins the live "Detach vanished after reload" incident.

## 1. The derived record

The contract record is `SurfaceRehydrationSchema`. It is keyed by every
`SurfaceInstance` field from /home/developer/Projects/egregore-lens/src/ui/workbench/protocol/tiling.ts:75.

```ts
type RehydrationSource =
  | "persisted"
  | "derived-from-surface-kind"
  | "derived-from-registered-contribution"
  | "runtime-only"
  | "forbidden";

type RehydrationPolicy =
  | {
      source: "persisted";
      required: boolean;
      validate(value: unknown): boolean;
    }
  | {
      source:
        | "derived-from-surface-kind"
        | "derived-from-registered-contribution";
      required: false;
      fillWhen: "missing-only";
      validate(value: unknown): boolean;
    }
  | {
      source: "runtime-only" | "forbidden";
      required: false;
      validate(value: unknown): false;
    };

type SurfaceRehydrationSchema = {
  schemaVersion: 2;
  fields: { [K in keyof SurfaceInstance]: RehydrationPolicy };
  structuralOnlyDenylist: readonly [
    "contents",
    "messages",
    "streamText",
    "toolOutput",
    "scrollHeight",
  ];
};
```

Required initial field classification:

| `SurfaceInstance` field | Policy |
|---|---|
| `id`, `kind`, `title`, `closePolicy`, `regionAffinity` | persisted, required |
| `regionClaim`, `companionOf`, `sessionId`, `associations`, `extensionId`, `extensionSurfaceId`, `params`, `exit`, `headerInset`, `ownsHeader`, `presentation` | persisted, optional |
| `cardinality` | derived-from-registered-contribution when missing; persisted only as structural registered truth |
| `detachable` | derived-from-surface-kind when missing; persisted when explicit |

The schema itself must be expressed so TypeScript fails when
`SurfaceInstance` gains a field and no policy row is added. The intended gate
shape is:

```ts
const surfaceRehydrationFields = {
  // one key for every SurfaceInstance key
} satisfies Record<keyof SurfaceInstance, RehydrationPolicy>;
```

## 2. Derivation rules

Inputs:

1. The raw JSON string read from `TILING_LAYOUT_STORAGE_KEY` in /home/developer/Projects/egregore-lens/src/stores/workbench/layout/layoutStore.tsx:83.
2. The persisted layout parser in /home/developer/Projects/egregore-lens/src/stores/workbench/layout/persistence.ts:70.
3. The `SurfaceInstance` field list in /home/developer/Projects/egregore-lens/src/ui/workbench/protocol/tiling.ts:75.
4. Registered defaults such as `defaultDetachableForKind` in /home/developer/Projects/egregore-lens/src/stores/workbench/layout/persistence.ts:9.

Rules:

1. `deserializeLayout` rejects anything that is not `schemaVersion: 2`, has
   invalid region structure, lacks a main tree, or references missing surfaces.
   Current evidence: /home/developer/Projects/egregore-lens/src/stores/workbench/layout/persistence.ts:80 and
   /home/developer/Projects/egregore-lens/src/stores/workbench/layout/persistence.ts:92.
2. The persisted record is structural only. It may contain layout topology and
   surface identity/config fields. It must never contain stream text, message
   bodies, tool output, DOM measurements, provider state, or feature-private
   caches.
3. Backfills are missing-only. A backfill may fill an absent field from a
   registered source; it must never overwrite an explicit persisted value.
   Current evidence: /home/developer/Projects/egregore-lens/src/stores/workbench/layout/persistence.ts:165 and
   /home/developer/Projects/egregore-lens/src/stores/workbench/layout/__tests__/layoutPersistence.test.ts:167.
4. Legacy shape normalization is explicit and named. Current legacy normalizers
   are right-region split compaction at /home/developer/Projects/egregore-lens/src/stores/workbench/layout/persistence.ts:181
   and shell-only bottom dock closure at /home/developer/Projects/egregore-lens/src/stores/workbench/layout/persistence.ts:211.
5. A new `SurfaceInstance` field is illegal until its persistence policy is
   added to `SurfaceRehydrationSchema` and the drift test is updated in the same
   commit.
6. Surface instance UI state is forbidden from `WorkbenchLayoutState`,
   `SurfaceInstance.params`, and serialized layout JSON. Rehydration creates
   fresh engine state after structural validation; it never restores a feature
   state snapshot from the layout record.

## 3. Invariants (testable statements - each becomes a conformance test)

I1. `SurfaceRehydrationSchema.fields` is exhaustive over
`keyof SurfaceInstance`. A newly added `SurfaceInstance` key without a policy
row fails TypeScript.

I2. `serializeLayout` followed by `deserializeLayout` preserves all
`source: "persisted"` fields on every reachable surface instance.

I3. `source: "derived-*"` fields are filled only when absent. Explicit
persisted values survive unchanged.

I4. Invalid structural references fail closed. If any tile tree references a
missing surface id, `deserializeLayout` returns `null`.

I5. The persisted JSON never contains the structural denylist fields:
`contents`, `messages`, `streamText`, `toolOutput`, or `scrollHeight`.

I6. Every legacy normalizer is named in the schema and covered by a fixture
that demonstrates before-shape -> after-shape behavior.

I7. Gate location: the drift gate lives beside layout persistence tests, under
/home/developer/Projects/egregore-lens/src/stores/workbench/layout/__tests__/. It runs before render; no
renderer is allowed to discover a missing field by showing degraded chrome.

## 4. Silent-violation mode this kills

The live failure was a restored surface whose `detachable` field had never been
persisted. On cold launch the field was `undefined`, so detach wiring never
appeared and the Detach affordance silently vanished. Current evidence is
documented in /home/developer/Projects/egregore-lens/src/stores/workbench/layout/__tests__/layoutPersistence.test.ts:167.

The broader killed class: a field is added to `SurfaceInstance`, live creation
sets it, persistence silently drops it, and reloads render a degraded or unsafe
surface with no failing test.

## 5. Out of scope

- This contract does not define workbench navigation history. That is owned by
  /home/developer/Projects/egregore-lens/docs/contracts/navigation-door.md.
- This contract does not define extension contribution truth. That is owned by
  /home/developer/Projects/egregore-lens/docs/contracts/extension-pane-adapter.md and
  /home/developer/Projects/egregore-lens/docs/contracts/surface-open-input.md.
- This contract does not persist feature payloads, chat transcripts, scaffold
  output, provider state, or DOM measurement state.
