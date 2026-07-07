# Pane Context Binding Contract - standard-contract spec

Status: SPEC IN PROGRESS (2026-07-07)
Tracker row: C16 in ./00-index.md
Origin: panes need a generic answer to "what is this pane about and where did it come from?" without treating every pane as chat, reading ambient globals, or baking plugin target shapes into core.
> Hub: [00-index.md](./00-index.md)

## 0. Decision - what owns this seam

`PaneContextBinding` is the generic workbench carrier for pane subject,
purpose, scope, provenance, and durable auxiliary references.

It is descriptive and structural. It is not chat identity, not routing, not
dedupe, not capability authority, not live provider state, and not an ambient
workspace snapshot.

Core owns the carrier shape, durability validation, open-input classification,
rehydration classification, generic requirement matching, and pass-through to
native and plugin panes. Providers own the meanings of their namespaced
reference kinds.

The existing seams stay authoritative:

- `chatBinding` owns chat execution identity, resolver routing, and chat-pane
  dedupe.
- `SurfaceAssociation` owns workbench relationships, lifetime coupling, and
  capability associations.
- Registered pane, picker, settings, and chat contracts own capabilities.
- `paneContextBinding` owns descriptive context for display, eligibility,
  diagnostics, restoration hints, and user-facing provenance.

Core may parse `paneContextBinding` shape. Core must not branch on
plugin-specific `kind`, `purpose`, `metadata`, or provider fields.

## 1. The derived record

```ts
type PaneContextBinding = Readonly<{
  subject: PaneContextRef;
  purpose?: string;
  scope?: PaneContextRef;
  origin?: PaneContextOrigin;
  refs?: readonly PaneContextRef[];
  metadata?: DurableMetadata;
}>;

type PaneContextRef = Readonly<{
  kind: string;
  id: string;
  role?: string;
  label?: string;
}>;

type PaneContextOrigin = Readonly<{
  source: PaneContextRef;
  via?: readonly PaneContextRef[];
  reason?: string;
}>;

type PaneContextRequirement = Readonly<{
  subjectKinds?: readonly string[];
  scopeKinds?: readonly string[];
  refKinds?: readonly string[];
  purposes?: readonly string[];
  disabledReason?: string;
}>;

type PaneContextOpenSpec =
  | Readonly<{ source: "none" }>
  | Readonly<{
      source: "active";
      purpose?: string;
      appendRefs?: readonly PaneContextRef[];
      metadata?: DurableMetadata;
    }>
  | Readonly<{
      source: "static";
      value: PaneContextBinding;
    }>;

type DurableMetadata = Readonly<Record<string, unknown>>;
```

### Field meanings

- `subject` is the durable thing the pane is about.
- `purpose` is the durable semantic role or mode of the pane, such as
  `lens.main`, `lens.auxiliary`, `lens.draft`, `lens.settings`,
  `lens.inspector`, `lens.preview`, or a namespaced plugin purpose. It is not
  the user gesture that opened the pane.
- `scope` is the durable containing context, such as a workspace, project,
  profile, runtime scope, or provider-owned namespace.
- `origin` records semantic provenance. `origin.source` is the durable source
  context. `origin.via` is an optional bounded ordered chain of durable refs
  that explains intermediate provenance. It must not contain raw pane ids,
  surface instance ids, DOM state, window state, hover state, drag payloads, or
  live focus.
- `refs` is a top-level multi-reference escape hatch for durable related
  objects that are useful for display, restore, picker/settings eligibility,
  contextual annotation, or diagnostics.
- `metadata` is durable advisory data. It must be JSON-compatible and must not
  become identity, capability, routing, or provider state without a future
  contract explicitly promoting a field.

### Ref law

`PaneContextRef.kind` values are namespaced strings. Core-owned kinds use
`lens.*`. Plugin-owned kinds use `lens.plugins.<plugin>.*`. Runtime-owned kinds
use their runtime namespace, such as `egregore.*`.

Examples:

```ts
const nexusThreadContext: PaneContextBinding = {
  subject: {
    kind: "lens.plugins.nexus.thread",
    id: "egregore-lens",
    label: "#egregore-lens",
  },
  purpose: "lens.auxiliary",
  origin: {
    source: {
      kind: "lens.plugins.nexus.agent",
      id: "harbor",
      label: "harbor",
    },
    reason: "opened-from-thread-author",
  },
  metadata: { mode: "thread" },
};

const settingsContext: PaneContextBinding = {
  subject: {
    kind: "lens.settings.section",
    id: "appearance",
    label: "Appearance",
  },
  purpose: "lens.settings",
  scope: {
    kind: "lens.profile",
    id: "default",
    label: "Default profile",
  },
};
```

Labels are fallback display only. They are never identity. If a resolver can
refresh the label from a durable ref, refreshed data wins.

Two `PaneContextRef` values are the same durable ref iff `kind` and `id` are
equal. `role` and `label` are descriptive and excluded from equality.
Comparisons that enforce compatibility, conflict detection, static-context
compatibility, and dedupe-exclusion use this same equality law.

## 2. Derivation rules

### 2.1 Carrier fields

`paneContextBinding` may be carried by:

- `SurfaceOpenInput`
- `SurfaceInstance`
- `WorkbenchPane`
- plugin `SurfaceRenderProps`
- native/floating pane payloads
- pane picker and settings open specifications

`SurfaceOpenInput.paneContextBinding` is C8 `per-open` state. The opener owns
the instance context it passes.

`SurfaceInstance.paneContextBinding` is C1 persisted optional state. It is
structural layout context, not feature payload.

`surfaceOpenInputFromInstance`, `surfaceToPane`, plugin lazy surface props,
floating/native pane serialization, split, duplicate, detach, and restore must
preserve valid `paneContextBinding`.

Invalid pane context fails loud at the carrier door that first observes it. It
must not be silently stripped because stripping would make context-dependent UI
look eligible and then open contextless panes.

### 2.2 Durability and validation

Every carried context must be durable JSON before persistence, dedupe-related
hashing, native serialization, or plugin render.

Valid values are strings, finite numbers, booleans, null, arrays, and plain
objects. Invalid values include functions, symbols, class instances, Dates,
Maps, Sets, cyclic graphs, `undefined`, non-enumerable data, DOM nodes, live
provider objects, and values that JSON serialization would drop or mutate.

Metadata is bounded durable JSON. It may contain provider-owned hints, but
provider-owned hints are advisory unless another contract names them.

### 2.3 Identity and dedupe law

`paneContextBinding` does not participate in workbench dedupe by default.

If a future contract promotes pane context into identity, that contract must
name the exact fields. The only fields eligible for such a future identity law
are durable surface or contribution identity plus `subject`, `scope`, and
`purpose`. `origin`, labels, metadata, gesture reasons, and transient refs are
never eligible for identity.

When both `chatBinding` and `paneContextBinding` exist, `chatBinding` wins for
chat execution, resolver routing, and chat-pane dedupe. Pane context may
describe provenance and generic subject, but it cannot retarget chat.

When `paneContextBinding` overlaps with `chatBinding.bindingRef` or
`SurfaceAssociation`, the records must be compatible. A same-role durable ref
that names a different `kind` or `id` is a contract violation and must fail
loud before render.

### 2.4 Requirement matching

Pane picker and settings contributions may declare `requiresContext`.

Core evaluates `PaneContextRequirement` against an explicit active-context
snapshot by generic exact matching only.

The active-context snapshot is produced by the workbench shell and passed into
the picker or settings shell as ordinary input:

```ts
type PaneContextSnapshot = Readonly<{
  sourcePaneId: string;
  paneContextBinding?: PaneContextBinding;
}>;
```

`sourcePaneId` is the id of the pane that launched or currently owns the picker
or settings shell. For tile chrome actions, this is the tile's pane. For a
command-palette or global launcher, this is the workbench active pane at the
moment the launcher opened. For a settings route opened from an existing
contextual pane, this is the initiating pane. If no initiating pane exists, the
snapshot has no `paneContextBinding`.

The picker/settings implementation must use the captured snapshot for both
eligibility and materialization. It must not re-read focus, main-region state,
last-interacted pane state, active chat state, or plugin globals after the
launcher opens.

- `subjectKinds` matches `snapshot.paneContextBinding.subject.kind`.
- `scopeKinds` matches `snapshot.paneContextBinding.scope.kind`.
- `refKinds` matches any of `subject.kind`, `scope.kind`, `origin.source.kind`,
  `origin.via[*].kind`, or `refs[*].kind` on the snapshot context.
- `purposes` matches `snapshot.paneContextBinding.purpose`.

If the active context is missing or does not match, the contribution is hidden
or disabled with `disabledReason`. The contribution must not read ambient
globals to discover context.

### 2.5 Context materialization

Context-dependent picker and settings entries use one explicit context input for
both eligibility and open materialization:

```ts
type PaneContextMaterializeInput = Readonly<{
  activeContextSnapshot: PaneContextSnapshot;
  requiresContext?: PaneContextRequirement;
  paneContext?: PaneContextOpenSpec;
}>;
```

The materialization law is deterministic:

1. The workbench captures `activeContextSnapshot` before evaluating a picker or
   settings contribution. The same snapshot is used for requirement matching
   and for the resulting `SurfaceOpenInput`.
2. If `requiresContext` is present and the active context is missing or does not
   match, the contribution is not selectable. A forced select fails loud before
   `openSurface`.
3. If `paneContext` is omitted and `requiresContext` matched, the implicit open
   spec is `{ source: "active" }`.
4. If `paneContext` is omitted and `requiresContext` is absent, no
   `paneContextBinding` is added to the `SurfaceOpenInput`.
5. `{ source: "none" }` always emits no pane context. It is illegal together
   with `requiresContext` because it would make eligibility context disappear at
   open time.
6. `{ source: "active" }` copies the active context into
   `SurfaceOpenInput.paneContextBinding`. It may replace `purpose`, append
   durable refs, and shallow-merge durable metadata. It may not replace
   `subject`, `scope`, or `origin`.
   Appended refs are de-duplicated by the `kind + id` equality law; the first
   occurrence wins for descriptive `role` and `label`.
7. `{ source: "static", value }` emits `value` exactly. If `requiresContext` is
   present, the static value must be compatible with the same active context:
   it must either also satisfy the requirement, or it must contain the active
   `subject` as an equal durable ref, using `kind + id` equality, in `scope`,
   `origin.source`, `origin.via[*]`, or `refs[*]`. Otherwise registration or
   forced open fails loud.
8. No materialization rule may branch on plugin-specific `kind` values.

This law prevents a contribution from using active context for eligibility and
then silently opening an unrelated or contextless pane.

Settings route selection remains owned by `SettingsContribution.route`.
`paneContextBinding` may qualify whether a contextual settings entry is
available and may annotate what the settings pane is about, but it is never
settings route authority.

## 3. Invariants

I1. `SurfaceOpenInput.paneContextBinding` is classified by the C8 open-input
policy as `per-open` before implementation ships.

I2. `SurfaceInstance.paneContextBinding` is classified by the C1 rehydration
schema as optional persisted structural state before implementation ships.

I3. The pane context validator rejects empty `kind`, empty `id`, invalid JSON,
non-plain objects, cycles, and metadata that cannot survive durable
serialization unchanged.

I4. `surfaceOpenInputFromInstance`, `surfaceToPane`, plugin render props,
native/floating payloads, split, duplicate, detach, and restore preserve valid
pane context.

I5. Workbench dedupe ignores `paneContextBinding` unless a future contract adds
a named identity law.

I6. Chat execution identity ignores `paneContextBinding`; when `chatBinding` is
present, `chatBinding.resolverId + chatBinding.target` remains the chat
identity.

I7. Context that duplicates `chatBinding.bindingRef` or `SurfaceAssociation`
refs cannot silently conflict.

I8. Pane picker and settings context requirements are evaluated through
`PaneContextRequirement`, not by plugin-specific branches in core.

I9. Pane picker and settings open materialization is deterministic: it uses the
same explicit `PaneContextSnapshot` input as eligibility, applies
`PaneContextOpenSpec`, and never reads ambient globals after selection.

I10. Plugin-owned ref kinds remain opaque to core. Core may validate namespace,
persist, compare, display fallback labels, and pass the refs through; it may not
switch on plugin-specific meanings.

I11. The validator-enforced denylist rejects values that are structurally
non-durable: DOM nodes, live provider objects, functions, symbols, class
instances, Dates, Maps, Sets, cycles, `undefined`, and non-plain objects.

I12. The semantic persistence review denies durable-looking transient payloads:
active/focus, DOM selection, hover source, drag payload, live provider
capabilities, raw pane ids, raw surface instance ids, window bounds, message
bodies, transcript fragments, stream text, file contents, and tool output. This
is enforced through contract review, targeted fixtures, and owner-specific
builders, not by the generic JSON validator alone.

## 4. Silent-violation mode this kills

Without a generic pane context carrier, side rails, split panes, detached panes,
settings pages, and plugin-launched panes either read ambient globals or smuggle
context through provider params. That creates the same bug class seen in the
chat side-rail work: a pane looks independent but is actually coupled to the
currently active main surface, or a restore/split path silently loses the thing
the pane was about.

This contract makes context explicit, durable, validated, and carried through
the same workbench seams as other structural pane fields.

## 5. Out of scope

- This contract does not define Nexus thread, DM, agent, or transcript target
  fields.
- This contract does not define Egregore session semantics.
- This contract does not make panes globally aware of the whole workspace.
- This contract does not replace `chatBinding`, `SurfaceAssociation`,
  `ChatContract`, pane picker contributions, settings contributions, or
  registered surface capabilities.
- This contract does not define the visual layout of breadcrumbs, picker cards,
  settings nav, rail panels, detached windows, or composer chrome.
