# Extension-Host Door Symmetry Contract — standard-contract spec

Status: RATIFIED (liv, 2026-07-04) · authored oscar · cara cross-review standing
Tracker row: L8 in `internal/trackers/missing-contracts-hunt.md`
Reference implementation of the pattern: `internal/design/header-contract.md`
Evidence: `internal/msg/liv/contract-enforcement-audit.md` row 9
> **Tracker** · row L8 · stage: **🟦 QUEUED** · spec: oscar · build: oscar (after L2)
> 🟦 gate queued — ctx.nav declared-id gate + check:ui-architecture promotion
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision — what owns this seam

A **symmetry audit + gate**, not a new runtime. The plugin plane already gates
its doors at registration (P1-5/P1-8/P1-9): declared-id for surfaces/rail/
commands (`conformanceGate.ts:180` B5, `:221` B6), derived-namespace for backend
wires (`backendInvoke.ts:40` + `BACKEND_VERB_PATTERN`, `:9`), manifest cross-
check (`registerManifestPlugins.tsx:310`). The NATIVE/built-in plane is
honor-system: `invokeBackend(command, args)` (`nativeBackend.ts:35`,`:45`)
accepts any string; at least one bare-name call still ships in prod
(`tauriCommands.ts:394`); `ctx.nav.openSurface(id)` has NO declared-id hard gate
(`context.ts:47`). This contract makes the native side honor the SAME rules the
plugin side already does — or declare a enumerated built-in exemption. Doors are
symmetric: whatever a plugin cannot do, native cannot silently do either.

## 1. The derived record

```ts
/** Per-door symmetry verdict. */
export type DoorSymmetry =
  | { door: "surface-open"; rule: "declared-id" | "builtin-exempt"; owner: "plugin" | "native" }
  | { door: "backend-wire"; rule: "derived-namespace" | "builtin-exempt"; owner: "plugin" | "native" }
  | { door: "command-bind"; rule: "declared-id"; owner: "plugin" | "native" };
```

The artifact is an enumerated **door registry**: every door (surface open,
backend wire, command bind) records its rule + owner. A native call that the
plugin plane would reject must appear in this registry as `builtin-exempt` with
a reason, else it is a gate violation.

## 2. Derivation rules

Inputs: the call site (plugin ctx vs native module) + the target id/wire.

- **Surface open** (`ctx.nav.openSurface(id)` plugin side;
  `layout.openSurface`/`useOpenExtensionSurface` native side): the id MUST be
  declared in the caller's manifest (plugin) OR the caller is a registered
  built-in surface owner (`lens.projects`, `lens.action-board`, the marketplace).
  Undeclared → hard reject. (Plugin side gate missing today at `context.ts:47`;
  native side honor-system.)
- **Backend wire** (`ctx.backend.invoke(verb)` plugin side; `invokeBackend`
  native side): wire is `<namespace>.<verb>`, namespace = plugin id last
  segment (plugin, `backendInvoke.ts:24-29`) OR `<domain>.<fn>` for a registered
  built-in command service. Bare names rejected at the transport
  (`nativeBackend.ts:35`) — today the transport accepts arbitrary strings.
- **Command bind** (`ctx.commands.bind(id)` plugin; `host.commands.register`
  native): id MUST be manifest-declared (plugin, already gated) OR a registered
  built-in palette id.
- **Deliberate tab-in** (T-910 r2.1/r2.2; `ctx.nav.openSurface(id, params,
  { asTab: true })` plugin side; `openAsTabInMain(open)` native side): the
  SAME open runs as a deliberate tab beside main's one thing. A plugin never
  reaches the layout store for it; `check:ui-architecture` rejects a
  `@/stores/workbench/layout` import under `plugins/` (laneHeader's
  pre-existing read is grandfathered).
- **Backend admission** (T-910 r2.1/r2.2/r2.3; `ctx.backend.invoke(verb, args,
  options)`; the same `createPluginBackendInvoke` seam for every plugin):
  `{ read: true }` shares a read lane (24 in flight, FIFO; a read that waits
  35 s is refused, never sent). `{ cleanup: key | true }` shares a cleanup
  lane (16 in flight, never behind reads) and is an obligation: it is never
  refused for waiting, and a send that fails or is refused stays owed and is
  retried (1 s backoff doubling to 30 s) until one send succeeds. Owed
  cleanup coalesces to one entry per key (without a string key, the verb and
  its arguments): a newer cleanup of the key supersedes a waiting or
  retrying older one, which settles undefined. Unmarked calls (Stop, sends,
  status) are admitted at once. A plugin's reads plus cleanup hold at most 40
  of the bridge's 96 pending invokes, so Stop always has room. The owner of a
  backend watch starts a new watch only after its owed unwatches (the
  backend's watch registries hold 64 entries).

### The plugin-vs-native split (pinned, not implicit)

- **Plugin doors are GATED** (the P1-5/P1-8/P1-9 work): a plugin cannot express
  an undeclared surface, a foreign namespace, or an unbound command — the types
  + the gate make it impossible-to-EXPRESS.
- **Native doors are HONOR-SYSTEM**: native code can `invokeBackend("barename")`
  or open a surface the manifest never declared. The asymmetry is the
  enforcement gap: the rule exists for plugins, not for the code that ships
  alongside them. This contract makes the rule symmetric and the exemptions
  enumerated + auditable.

## 3. Invariants (testable statements — each becomes a conformance test)

- **I1 surface-open-declared**: `ctx.nav.openSurface(id)` rejects an id not in
  the caller plugin's manifest surfaces (the gate the audit flags MISSING at
  `context.ts:47`). Regression: a plugin calling `openSurface("other.plugin:id")`
  without `plugin:<id>:open` capability is rejected.
- **I2 native-open-registered**: a native `layout.openSurface`/`useOpenExtensionSurface`
  for a surface whose owner is not a registered built-in AND not a manifest
  plugin is a gate violation (closes the L2 bypass class from the door-symmetry
  side; L2 owns the nav-provenance half).
- **I3 wire-namespaced-transport**: `invokeBackend(command)` at the transport
  rejects bare names (`/^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/`);
  the one prod bare call (`tauriCommands.ts:394`) is either namespaced or
  registered `builtin-exempt`. (Joint with C4 wire-naming; C4 owns the global
  `<domain>.*` hard gate, L8 owns the native-vs-plugin symmetry.)
- **I6 deliberate-tab-door (T-910 r2.2)**: `ctx.nav.openSurface` with
  `asTab` and native `openAsTabInMain` produce the same layout (main gains the
  thing as a deliberate tab; an existing instance, floating or in another
  pane, joins as a tab). Tests: `openInRail.manifest.test.tsx`,
  `openAsTabInMain.test.tsx`; gate: `check:ui-architecture`.
- **I7 admission-lanes (T-910 r2.2/r2.3)**: with the read and cleanup lanes
  full (24 + 16 held), an interrupt is admitted and dispatched at once;
  pending cleanup coalesces per key; a read that waits 35 s is refused; a
  cleanup is never dropped before it is sent (waiting is not refused, a
  failed or refused send is retried) and a new watch does not start ahead
  of an owed unwatch. Tests:
  `src/plugin/runtime/__tests__/backendInvoke.test.ts`,
  `plugins/lens.nexus/ui/bridgeLoad.test.tsx`,
  `plugins/lens.nexus/ui/ownedCleanup.test.tsx`.
- **I4 builtin-exemptions-enumerated**: every built-in that does what a plugin
  cannot (opens a surface without manifest declaration, binds a palette command
  without manifest, calls a bare wire) appears in a `builtinDoors` registry with
  a reason. An unregistered native bypass is a gate error.
- **I5 symmetry-parity-test**: for each door rule, a fixture pair (plugin path
  → rejected; native equivalent → either registered-exempt or also rejected)
  proves the two planes cannot diverge silently.

Hard-error gate locations: (a) plugin-side declared-id gate added at
`ctx.nav`/`ctx.commands` construction (the MISSING gate at `context.ts:47` —
sibling of `backendInvoke`'s verb gate); (b) transport-level wire-shape assert
in `nativeBackend.ts:35`; (c) the `builtinDoors` registry consulted by the same
asserts on the native path.

## 4. Silent-violation mode this kills

The class: **native code silently bypassing what plugins can't.** A built-in
feature opens a surface the manifest never declared (so the surface exists in
code but not in any contract of record); a native call ships a bare wire name
that resolves today but desyncs when the domain renames; a future plugin author
copies a native pattern and is surprised when the gate rejects only them. The
plugin system's promise is "violations are impossible-to-EXPRESS before they
are caught-by-gate" — that promise is only honest if the native plane obeys the
same law or declares its exemptions. Historical incidents: the bare-name call
at `tauriCommands.ts:394`; the surface-open paths flagged in L2.

## 5. Out of scope

- The nav-provenance door itself (→ L2; L8 only pins that native openSurface is
  subject to the same declared-id/registered-builtin rule).
- The global wire-naming gate design (→ C4; L8 pins the symmetry, C4 the rule).
- Plugin-side gate mechanics (already built — P1-5/P1-8/P1-9; this contract only
  adds the `ctx.nav`/`ctx.commands` declared-id gate the audit flagged missing).
- Capability/capability-token design (closed set already contracted in the
  manifest schema).
