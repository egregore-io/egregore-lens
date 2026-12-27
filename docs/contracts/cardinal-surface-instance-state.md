# Cardinal Surface And Instance-State Lifecycle Contract

Status: ENFORCED (2026-07-22)
Tracker row: C31 in ./00-index.md
Hub: [00-index.md](./00-index.md)

## Decision

A registered surface may declare `cardinality: 1`. The limit is evaluated
independently in `left`, `main`, `right`, and `bottom`. The same definition may
have one instance in each region.

Every reachable `SurfaceInstance` has one engine-owned JSON state record keyed
only by `SurfaceInstance.id`. React mount identity, the active tab, the current
session selector, and `SurfaceInstance.params` are not state authority.

## Invariants

1. Cardinality comes from `PaneContribution` or
   `ExtensionSurfaceContribution`.
2. `SurfaceOpenInput` callers cannot override registered cardinality.
3. A second open at capacity focuses the existing instance and returns its id.
4. A floating singleton reserves its origin for return. Moving or docking
   into a different region at capacity throws
   `SurfaceCardinalityConflict` before either layout or state changes.
   Returning from a legacy layout with an occupied origin relocates the
   conflicting tile to an available region. If all regions are full, that
   tile stays open as an extra popup with an explicit Close. A locked tile
   retains its slot and the returning popup takes the spare region instead.
5. State exists before the first renderer mount. Publish the layout and
   its records together. A replacement must never notify an old mounted
   tab of its disposal while React still renders the previous layout.
   Render failures stay inside the affected pane with an Open again action.
6. Hide, remount, collapse, restore, move, float, and dock retain state while
   the same `SurfaceInstance.id` remains reachable.
7. Explicit removal disposes and deletes exactly that instance's state once.
8. Restart creates fresh state; layout serialization contains no instance
   state.
9. `contract.instanceState` is bound to its own surface id and exposes only
   `snapshot`, `patch`, and `reset`.
10. State is deeply immutable at the read boundary, JSON-only, rejects
    prototype-pollution keys, and is at most 65,536 UTF-8 bytes after a patch.
11. Native detach transfers the original surface id and bounded snapshot out
    of band, never through surface params or persisted layout. The destination
    reconciles its isolated engine record before rendering, adopts the snapshot,
    and keeps registered initial state for `reset`. Detached edits use the same
    engine-backed `patch`/`reset` contract as tiled surfaces.

## Cardinality semantics

The initial implementation supports only cardinality `1`:

- an absent definition is materialized normally;
- another open in the same region focuses the existing instance;
- another region receives an independent instance and independent state;
- move, dock, split, replace, convert, and restored-layout paths cross the same
  registered-truth gate;
- a conflict is typed and non-destructive; the reducer never silently removes
  an instance to make room.

Cardinality is identified by registered surface definition, not tab title,
component mount, active session, or feature-specific reducer branches.

A link's reveal request focuses and reveals an existing instance in the target
region without reapplying open-time context bindings or resetting instance
state. If no instance exists there, normal surface opening applies. This is
distinct from a normal reopen, which still applies the caller's open inputs.

## Instance-state lifecycle

The workbench engine owns the heterogeneous state registry. A record is
created during successful materialization before React can render the instance.
It remains while the `SurfaceInstance.id` remains in structural layout truth.
Only explicit structural removal runs optional disposal and deletes the record.

Native detach uses a startup-only URL fragment, validated before opening and
again in the destination and removed from the destination URL immediately after
initialization. It survives React StrictMode initialization; it is not a restart
restore mechanism. Unsupported or outdated hosts fail explicitly. The source
is retained until Electron's document load or Tauri's window-creation event
succeeds; creation/load failure keeps the original source and surfaces an error.
Only one native-open attempt per source surface may be in flight. The transferred
snapshot is captured when that attempt begins, not a live cross-window mirror.
If the source's structure or snapshot changes before opening completes, detach
reports a conflict and leaves the newer source intact. The already opened copy
may remain stale; this protocol does not supply a target-window rollback handle.
That success boundary is not a renderer-ready acknowledgment. Browser tabs and
selection transfer, but guest DOM, in-page forms and Chromium navigation history
are not serialized by this handoff and may reload in the new window.

The renderer receives a scoped contract for its own id. Native and extension
surfaces use the same door. Manifest-defined initial state is inert JSON; it
cannot contain executable initializers or cleanup callbacks.

## Structural boundary

`WorkbenchLayoutState`, `SurfaceInstance`, and `SurfaceInstance.params` remain
structural. They never contain Files tabs, Browser tabs, file bytes, Browser
guest identity, drafts, loading/error state, scroll position, DOM measurements,
or extension executable state. Application-restart persistence for pane state
is outside this contract's initial enforcement slice.

## Failure semantics

- Invalid registered cardinality fails at registration.
- Caller drift from registered cardinality fails before layout mutation.
- Missing state at render is an engine invariant error; React does not create
  replacement state.
- A malformed or oversized patch leaves every state record unchanged.
- A failing disposer is reported, but cannot retain state for a removed
  surface.

## Press diagnostics

On a primary pointer press the renderer reports an invisible hit, a
transparent backdrop, a disabled body, or an active drag from a prior
press. The passive capture listener never dismisses a layer or changes
focus. A warning records only a predefined layer name, main or pop-out
window, focus state, drag type and reason. It excludes IDs, DOM paths,
classes supplied by content, labels, text and coordinates. Consecutive
identical warnings are limited to one per second. A transparent backdrop
may intentionally handle the press.

## Enforcement

- Registration and input policy:
  `src/ui/workbench/protocol/surfaceDefinitions.ts`,
  `surfaceOpenInputContract.ts`, and their focused tests.
- Cardinal reducer paths:
  `src/ui/workbench/protocol/surfaceCardinality.ts`, `layoutReducer.ts`, and
  `surfaceCardinality.test.ts` plus `layoutReducer.test.ts`.
- State lifecycle and renderer binding:
  `src/stores/workbench/engine/surfaceStateSlice.ts`,
  `src/ui/workbench/surfaces/SurfaceResolver.tsx`, and the state/contract tests.
- Native and extension consumers: Files, Browser, manifest adapter/schema, and
  their focused tests.
- Cross-operation and structural-persistence gate:
  `src/stores/workbench/layout/__tests__/surfaceStateLifecycle.test.tsx` and
  `layoutPersistence.test.ts`.
