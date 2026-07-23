# Lens Contracts — the registry

**This document is the basis for all of Lens's contracts** (Owner's mandate,
egregore-lens-contgracts, 2026-07-05). The operator and every lead OPERATE on
the assumption that main behaves according to the contracts listed here.

**THE PRIME LAW (Owner, 2026-07-05):** extensions NEVER touch core code and
must operate independently. An extension may manipulate core behavior ONLY
through its own declared contracts (manifest contributions + the ctx door +
registered renderers/seats). The inverse binds core equally: core code never
names a specific extension — it exposes contract seats extensions fill.
Both directions are enforced, not conventional:
- extension→core: the plugin gate (declared↔bound, capability-gated ctx,
  auto-namespaced backend) + `npm run check:ui-architecture` import-boundary
  audit (currently failing = open violations; fixing + promoting it to a
  hard gate is row E3/L8 work).
- core→extension: no extension id, render kind, or behavior branch in
  `src/` outside registries (the #33 `channel_message` precedent: found in
  core, evicted to `plugins/lens.nexus/`).
- failure isolation: an extension failure is ISOLATED and LOUD — it can
  never take the kernel or a sibling down (per-plugin failure isolation,
  plugin-system plan).
- door symmetry: core honors the same doors it imposes on extensions —
  `docs/contracts/door-symmetry.md` (L8, ratified).
Every contract row below is subordinate to this law.

**Operating rules:**
1. Any observed behavior that violates a listed contract is a BUG, filed
   against the contract row — never "just how it works".
2. Any commit that lands, changes, or implements a contract **updates this
   index in the SAME commit**. A stale index is itself a contract violation.
3. New load-bearing seams get a contract BEFORE they ship (definition first;
   gate per the plugin-system plan's enforcement law: at registration,
   fail-safe, never at render).
4. Curators: liv (surface plane + gate) and cara (backend/sidecar/manifest
   planes + port line). Cross-review: cara ratifies L-rows, liv ratifies
   C-rows. Parent plan: `internal/plans/lens-plugin-system.md` (kernel bet,
   six gate invariants, waves). Evidence tracker:
   `internal/trackers/missing-contracts-hunt.md`.


**Prod-readiness burn-down:** `PROD-READINESS.md` (same dir) — the
distance-to-all-🟩 view, same maintenance law.

**Shared workbench language:** [workbench-glossary.md](./workbench-glossary.md)
defines pane, surface, main pane, rails, header, and related terms used by these
contracts.

**Status legend:**
🟩 ENFORCED on main (definition + gate/tests live) ·
🟦 DEFINED (spec ratified; gate pending — the definition is still binding:
violations are bugs) · 🟠 IN BUILD · 🔴 SPEC IN PROGRESS · ⚪ DRAFT/PLANNED

Reference implementation of the pattern: the **header contract**
(spec → cross-review → ratify → build → conformance tests + pixel gate).

## Enforced on main 🟩

| Contract | Definition | Enforcement (code + tests) |
|---|---|---|
| Header seating/title/side-strip | `internal/design/header-contract.md` (I1–I8) | `buildHeaderContract.ts` + tests; both-door gate `assertHeaderRightControlsMainSurface` |
| Chrome geometry (insets/widths) | code-as-spec | `buildChromeContract.ts` |
| Rail region/nesting/placement | superpowers specs 2026-06-23 | `buildRailContract` / `buildRailNestingContract` / `buildRailPlacementContract` + tests |
| Region claims (exclusive/shared) | tiling protocol | `SurfaceRegionClaim` + conformance gates |
| Region exits | plan §escapability | `assertWorkbenchViewHasExit` (registration hard-error) |
| headerInset resolve-from-source | superpowers 2026-06-22 | `assertSurfaceDeclaresHeaderInset` |
| Window placement/composition | superpowers 2026-06-23 | `buildWindowPlacementContract` / `buildWindowCompositionContract` + tests |
| Takeover rail + Back-to-chat suppression | presentation:chat | invariant tests (instance + contribution paths) |
| Detachable surfaces | contribution flag | gate-checked |
| View slot locks | views protocol | `viewSlotPolicies` + header I4 |
| ViewRef address space + restorableParams | `viewRef.ts` (typed, fail-closed) | type-level + `restorableParams.ts` tests |
| Nav head invariant | record-at-navigation | `navHeadInvariant` (DEV assert, test-mode throw) |
| ChatContract | `buildChatContract` | contract type + adapter tests; shared live-catalog model picker supports generic provider priority |
| Titlebar chip | `docs/contracts/titlebar-chip.md` (I1–I7) | `buildTitlebarContract.ts` + tests; `TitleBar` consumes `TitlebarContract` only |
| Footer/status-bar seating | `docs/contracts/footer-seating.md` (I1–I8) | `buildFooterStatusContract.ts` + tests; `ChatPanel` consumes `FooterStatusContract`, no arbitrary footer slots |
| Session lifecycle (reserve/rewind/fork) | `docs/contracts/session-lifecycle.md` (I1–I9) | `session_admin.py` lifecycle records + `test_sessions.py`; FE in-flight guard preservation tests |
| Rail composition/order | `docs/contracts/rail-composition.md` (I1–I5) | `buildRailComposition.ts` + tests; `ProjectsRail` renders standard bands from the composition record |
| Presentation (conversation/thread) | workbench contracts types | typed + invariant tests |
| Row-renderer registration | #33 registry | `registerChatRowRenderer` + declared↔bound gate |
| Plugin manifest schema | `internal/design/plugin-contracts-v1.md` | generated shared schema, extra=forbid BOTH sides (P1-6/P1-9) |
| Plugin activation cross-check | plugin gate | per-plugin fail-loud, declared↔bound both directions |
| Sidecar lifecycle state machine | contract §4 | `sidecar.py` supervisor (single-instance adoption: 🟠 see below) |
| Projection/stream schema | `pact.projection.v1` / `pact.stream.v1` | versioned + engine-pinned (pylon's lane) |
| PACT viewport stream | `docs/contracts/pact-viewport-stream.md` | indexed strict-cursor pages + bounded per-lane Lens cache; engine/backend/frontend fixtures and real-Electron ocular |
| Nexus agent context actions | `docs/contracts/nexus-agent-context-actions.md` (I1-I13) | shared context menu/confirmation + stable-id Rename/Kill/Delete gates |
| Tiling / slot locks / regionClaim (was L4) | tiling protocol + views | FLIPPED 🟢 by liv's enforcement audit 2026-07-05 (`/home/developer/Projects/egregore-lens/internal/msg/liv/contract-enforcement-audit.md` row 7): typed source `src/ui/workbench/protocol/tiling.ts` + registry/resolver + gates `conformanceGate.ts:84`, `layoutReducer.ts:397`, `viewSlotLocks.ts:65` + tests |

## The pipeline — every contract, owner, stage (interlinked)

| Row | Contract | Spec (click) | Spec author | Build owner | Stage | Detail |
|---|---|---|---|---|---|---|
| H0 | Header seating/title/side-strip | [header-seating.md](./header-seating.md) | cara | beatrice | 🟩 DONE | 🟩 ENFORCED — `buildHeaderContract` + both-door gate + I-tests; pixel-identical live gate. The reference implementation. |
| C1 | SurfaceInstance rehydration/backfill | [surface-rehydration.md](./surface-rehydration.md) | percy | percy | 🟩 DONE | 🟩 ENFORCED — mutation-probed: unpoliced field fails tsc naming itself |
| C2 | Silent-failure surfacing | [failure-surfacing.md](./failure-surfacing.md) | ellie | percy gate | 🟩 ENFORCED | `/home/developer/Projects/egregore-lens/src/stores/userActions/failureSurfacingContract.ts` + catch-site audit |
| C3 | Chat row-renderer registry / height boundary | [chat-row-renderer-registry.md](./chat-row-renderer-registry.md) | cara | percy gate | 🟩 ENFORCED | `/home/developer/Projects/egregore-lens/src/ui/features/chat/rendering/chatRenderRegistry.ts` + plugin fallback/height/prime-law gate |
| C4 | Wire command naming `<domain>.*` | [wire-naming.md](./wire-naming.md) | liv (cara countersign) | liv | 🟩 ENFORCED | registration door (command.py KERNEL_DOMAINS + register_wire_domain) · plugin-namespace door (host.py assert_plugin_namespace) · ts transport `WireCommandId` template type + runtime guard · 2 bare calls canonicalized |
| C5 | Design-token binding | [design-token-binding.md](./design-token-binding.md) | ellie | percy gate | 🟩 ENFORCED | `/home/developer/Projects/egregore-lens/src/ui/design/tokens/designTokenRegistry.ts` + style audit in CI |
| C6 | Gateway/sidecar resolution | [gateway-resolution.md](./gateway-resolution.md) | cara | cara | 🟩 DONE | 🟩 ENFORCED — merged + liv kill-test (real SIGKILL, dead-pid skip, zero-restart re-resolution). Reference pattern for discovered services. |
| C8 | SurfaceOpenInput smuggling audit | [surface-open-input.md](./surface-open-input.md) | cara | percy gate | 🟩 ENFORCED | `/home/developer/Projects/egregore-lens/src/ui/workbench/protocol/surfaceOpenInputContract.ts` + openSurface door |
| C9 | Extension→pane adapter completeness | [extension-pane-adapter.md](./extension-pane-adapter.md) | percy | percy | 🟩 DONE | 🟩 ENFORCED — exhaustive key policy live |
| C10 | Session lanes = plain 1:1 chat | [session-lane-purity.md](./session-lane-purity.md) | cara | cara | 🟩 ENFORCED | DEV hard-error in `buildChatContract` via `src/ui/workbench/contracts/chatLanePurity.ts` (exhaustive built-in-kind record); gates `chatLanePurity.test.ts` I1–I3 |
| C11 | Composer attachment core | [composer-attachments.md](./composer-attachments.md) | ellie | percy gate | 🟩 ENFORCED | `/home/developer/Projects/egregore-lens/src/ui/features/chat/composer/composerAttachmentContract.ts` + composer surface audit |
| C12 | Wire snapshot fixture schema | [wire-snapshot-fixture.md](./wire-snapshot-fixture.md) | percy | percy | 🟩 DONE | 🟩 ENFORCED — identity hard-required, fixture validated at boot |
| C13 | Chat pane binding / resolver-owned identity | [chat-pane-binding.md](./chat-pane-binding.md) | felix | felix | 🔴 SPEC IN PROGRESS | Defines `ChatPaneBinding` as resolver-owned pane identity plus a generic `bindingRef` for inspection/display; closes side-chat/current-session mirroring without baking plugin targets into core. |
| C14 | Pane picker contributions | [pane-picker.md](./pane-picker.md) | Indigo | Indigo | 🟠 IN BUILD | Declares openable pane entries independently from the picker UI; native and plugin panes flow through the same contribution door. |
| C15 | Settings contributions and left rail | [settings.md](./settings.md) | Indigo | Indigo | 🟠 IN BUILD | Declares settings pages as registered contributions with navigation in `settings_nav` left rail and content in the main `settings` surface. |
| C16 | Pane context binding / provenance | [pane-context-binding.md](./pane-context-binding.md) | Indigo | Indigo | 🟩 ENFORCED | 🟩 ENFORCED — `isPaneContextBinding` durability validator (I11) + `materializePaneContext` law + `assertPaneContextCompatible` fail-loud carrier doors (materialize + rehydrate); C8 per-open policy + C1 rehydration schema classify the field; I12 semantic review in [pane-context-persistence-review.md](./pane-context-persistence-review.md). Generic pane subject/purpose/scope/origin for picker/settings/split/detach/plugin panes; never chat identity, routing, dedupe, or capability. |
| C17 | ContextScopeBinding / execution context scope | [context-scope-binding.md](./context-scope-binding.md) | Indigo | Indigo | 🟩 ENFORCED | 🟩 ENFORCED — opaque fixed/scope context refs, C8 per-open + C1 persisted carrier, five fail-loud compatibility doors (materialize, rehydrate, render, morph, refresh), picker materialization, scaffold/explorer resolution with no ambient session fallback, and split/float/dock/plugin pass-through. Distinct from C16 `PaneContextBinding`; can resolve scaffold/terminal targets but never chat routing, tab identity, navigation identity, or workbench dedupe. |
| C18 | TerminalBinding / terminal pane endpoint | [terminal-binding.md](./terminal-binding.md) | Indigo | Indigo | 🟠 IN BUILD | Terminal pane endpoint binding is provider-backed: `libghostty-vt` engine adapter, opaque provider endpoint ref, C8/C1 carrier, provider registry, navigable main-pane terminal surface, local Electron `node-pty` host provider, and Nexus daemon provider via `events:terminal`. No gateway dependency; polish and release smoke remain. |
| C19 | Tabbed surface container | [tabbed-surface.md](./tabbed-surface.md) | Indigo | Indigo | 🟩 ENFORCED | Shipped tab-shell slice: `TabStrip.tsx`/`TabStrip.test.tsx` plus Files `FileViewer.tsx`/`FileViewer.test.tsx` enforce the in-shell action and trailing-action seats. Tabs own no context, routing, or pane state. |
| C20 | Browser content tab | [browser-content-tab.md](./browser-content-tab.md) | enzo | Indigo | 🟦 DEFINED | Browser is web-only: url/live tabs inside the web main tab; all path/artifact sources belong to Files by source ownership. Router-only URL typing; rides C19. |
| C21 | Browser guest binding | [browser-guest-binding.md](./browser-guest-binding.md) | enzo | Indigo | 🟦 DEFINED | Durable opaque binding for embedded Chromium guests with a single main-owned `resolveGuest`/`dispose` door; identity is host-canonicalized from source, partition is host-issued, no `file:`. Mirrors C18 lifetime. |
| C22 | Pane promotion (open-in-new-pane) | [pane-promotion.md](./pane-promotion.md) | enzo | Indigo | ⚪ DRAFT | Every browser tab's new-pane affordance = a C8 open through existing split/float doors; main only via L2 nav door; bindings pass through; stateful guests reattach, never recreate. |
| C23 | Plugin folder space (dataSpaces) | [plugin-folder-space.md](./plugin-folder-space.md) | enzo | enzo | 🟠 IN BUILD | Manifest-declared named data folders; kernel provisions `<data>/plugins/<id>/spaces/<slug>` behind `BackendHost.space()` (gate: declared slug + storage capability). Replaces the nexus recorder's kernel-root reach-in; python backend API contract recorded as tracked debt. |
| C24 | Plugin database (naming + lanes) | [plugin-database.md](./plugin-database.md) | enzo | unassigned | ⚪ DRAFT | DB names ride the id-as-namespace law: `lens.plugins.<plugin-id>.<slug>` (files in C23 spaces; mandatory on flat server namespaces); lanes: local file (single-writer + migrations), kernel DBs (never opened by plugins), upstream service DBs (command-API writes, the nexus/sqld pattern written down). |
| C25 | Kernel internals doors (`kernel:*`) | [kernel-internals-doors.md](./kernel-internals-doors.md) | enzo | enzo | 🟠 IN BUILD | Lens internals reachable ONLY via declared `kernel:*` capabilities backed by typed `host.kernel` doors (KernelReads pattern); adds `kernel:pact:read`; forbidden list recorded (no `lens.*`/`egregore.*` imports in shipped plugin code). |
| C26 | Durable harness queue | [durable-harness-queue.md](./durable-harness-queue.md) | Owner | lenskeeper | 🟦 DEFINED | Harness-neutral runtime queue plus Lens WebSocket delivery gate: idle prompts, active/tool-loop steers through the advertised adapter, unsupported active lanes queue; no submit-time polling, pre-send chooser, or client-only executable queue. |
| C27 | Nexus agent context actions | [nexus-agent-context-actions.md](./nexus-agent-context-actions.md) | Owner | lenskeeper | 🟩 ENFORCED | Shared keyboard-accessible context menu; stable-id Rename/Kill/Delete; destructive confirmation, observer/cache cleanup, and bounded daemon-roster reconciliation are gated. |
| C28 | PACT viewport stream | [pact-viewport-stream.md](./pact-viewport-stream.md) | Owner | lenskeeper | 🟩 ENFORCED | PACT-owned indexed before/after windows plus a bounded disposable Lens cache per session/agent/mode; warm lanes fetch only unseen rows and durable children use their own branch. |
| C29 | File version recovery | [file-version-recovery.md](./file-version-recovery.md) | Owner | Unbob | 🟩 ENFORCED | Per-file, session/agent-scoped Pactree-FS recovery in Files: same-tab bounded preview/compare, explicit path-only restore, and confirmed session-backed edits; Git remains visually authoritative. |
| C30 | User action facts | [user-action-facts.md](./user-action-facts.md) | Owner | Unbob | 🟩 ENFORCED | Bounded `lens.user_action.v1` lifecycle facts plus framework-neutral subscription and React hook; consumers may project facts into Egregore context without UI-owned prompt injection. |
| C31 | Cardinal surface and instance-state lifecycle | [cardinal-surface-instance-state.md](./cardinal-surface-instance-state.md) | Owner | Bravo | 🟩 ENFORCED | Registered-truth gates: `surfaceDefinitions.ts`, `surfaceOpenInputContract.ts`, `surfaceCardinality.ts`; lifecycle/render doors: `surfaceStateSlice.ts`, `SurfaceResolver.tsx`; integration: `surfaceStateLifecycle.test.tsx`, `layoutPersistence.test.ts`; Files, Browser, and extension-schema tests. |
| C32 | Nexus Python client boundary | [nexus-python-client-boundary.md](./nexus-python-client-boundary.md) | Owner | Bravo | 🟩 ENFORCED | `lens_nexus_plugin -> lens_nexus -> Gateway`; AST boundary, standalone client, parity, exact plugin-host registration, Python/UI/schema/build gates. |
| C33 | Nexus session model selection | [session-model-selection.md](./session-model-selection.md) | Owner | Bravo | 🟦 DEFINED | Automated exact Gateway+agent+session, picker, submit/retry, receipt, and package-boundary gates are present; headed four-harness visible acceptance remains pending before ENFORCED. |
| L1 | Titlebar chip identity | [titlebar-chip.md](./titlebar-chip.md) | beatrice | beatrice | 🟩 DONE | 🟩 ENFORCED — `buildTitlebarContract` + prop-shape gate; pixel-identical (fa68367) |
| L2 | Navigation door (main-view provenance) | [navigation-door.md](./navigation-door.md) | oscar | percy | 🟩 ENFORCED | 🟩 ENFORCED — branded `NavProvenance` in `/home/developer/Projects/egregore-lens/src/ui/workbench/contracts/conformanceGate.ts`; main-region `layout.openSurface` door + bypass/roundtrip tests |
| L3 | Footer/status seating | [footer-seating.md](./footer-seating.md) | beatrice | beatrice | 🟩 DONE | 🟩 ENFORCED — buildFooterStatusContract + FooterStatusBar; ChatPanel raw slots removed (I1/I8); no port reads in footer render (I2); pixel-identical live gate |
| L5 | Session lifecycle (reserve/rewind/fork) | [session-lifecycle.md](./session-lifecycle.md) | warden | beatrice | 🟩 DONE | 🟩 ENFORCED — I4/I5 target resolver live; lifecycle door gates I1-I3/I6-I9 enforced in session admin + FE guard preservation tests |
| L6 | Rail composition/order | [rail-composition.md](./rail-composition.md) | cara | beatrice | 🟩 DONE | 🟩 ENFORCED — `buildRailComposition` + ProjectsRail standard/takeover band-order gates |
| L7 | Overlay/toast host authority | [overlay-host.md](./overlay-host.md) | oscar | oscar | 🟠 IN BUILD | 🟠 gate in build (oscar, active WIP) — single-mount authority, hard reject |
| L8 | Native↔plugin door symmetry | [door-symmetry.md](./door-symmetry.md) | oscar | oscar (after L7) | 🟦 QUEUED | 🟦 gate queued behind L7 — ctx.nav declared-id gate + check:ui-architecture promotion |

| — | Tiling/claims (L4) | code-as-spec — `src/ui/workbench/protocol/tiling.ts` + `conformanceGate.ts` | — | — | 🟩 DONE | flipped on audit evidence |

Supporting gates: CI-ization of the conformance suite — ✅ DONE (liv; `test:ci` runs the full compound, see PROD-READINESS.md) · prime-law ratchet burn-down — ✅ EMPTY (percy, 5 gated batches 2026-07-05: 17 ui-arch + 6 runtime-boundary entries and ledger baseline 8 → all zero; new violations hard-fail) · RB3 detector-gap widening — ✅ DONE (percy: `@/runtime/transports/*` imports now hard-fail outside the runtime layer, `nativeListen` in the raw-helper set, all 3 blind-spot occupants rerouted through runtime facades) · style-audit→CI (rides C5).

## Update log

- 2026-07-23 — C33 automated Lens gates complete while status remains DEFINED.
  Exact restored-pane authority, duplicate-name and multi-session isolation,
  Gateway invalidation, frozen submit/retry, native-proof-only active state,
  global-picker compatibility, and portable-package boundaries are gated;
  headed four-harness visible acceptance is still required for ENFORCED.
- 2026-07-23 — C33 Nexus session model selection DEFINED. Chat contracts may
  contribute a generic session-scoped model catalog to the existing picker;
  exact-session adapters own target discovery and atomic apply+ack+prompt,
  with no hardcoded catalogs or process-global fallback.
- 2026-07-22 — C32 Nexus Python client boundary ENFORCED. The manifest loads
  `lens_nexus_plugin.backend`; `lens_nexus` owns only portable Gateway
  client/resources/transports, while PACTBIN2, terminal, projections, and
  harness policy are integration-owned with no compatibility shims.
- 2026-07-22 — C32 Nexus Python client boundary DEFINED. The bundled plugin
  gains a portable `lens_nexus` SDK incubator and a separate
  `lens_nexus_plugin` Lens integration with an enforced one-way dependency;
  the extraction itself remains behavior-preserving.
- 2026-07-22 — C31 and the shipped C19 tab-shell slice ENFORCED. Files and
  Browser use engine-owned state keyed by surface id; cardinality is generic
  per region; close disposes explicit instances without stale-tree
  resurrection; layout persistence remains feature-free. The shared TabStrip
  owns in-shell actions and the trailing-action seat.
- 2026-07-22 — C31 cardinal surface and instance-state lifecycle DEFINED from
  `docs/superpowers/specs/2026-07-22-cardinal-surfaces-pane-state-design.md`;
  C19 gains the composite tab shell and trailing-action seat; C8/C1 classify
  cardinality and keep feature state outside structural layout persistence.
- 2026-07-22 — C6 Gateway resolution now shares Nexus lifecycle's
  `$NEXUS_HOME/gateway.json` authority (default `~/.nexus/gateway.json`). A
  healthy explicit manual selection still wins, while a dead selection or a
  dead-PID discovery record falls through without blocking upgrade-time
  auto-detection.
- 2026-07-14 — C29/C30 file recovery and user-action facts are enforced. Files exposes bounded same-tab PACTBIN2 history, compare, path-only confirmed restore, and an explicitly enabled CodeMirror editor whose confirmed save is one compare-and-set `edit`. The stable `lens.user_action.v1` lifecycle is available through a private subscription door and React hook without exposing file contents or injecting prompts. Cross-repo focused gates, production build, and the real Electron Obsidian Prism ocular passed; the edit advanced the filesystem checkpoint while preserving the developer host file.
- 2026-07-13 — C26 session-bound queue projection is enforced: observers bind
  to stable agent/runtime-session/gateway identity, mount-time daemon snapshots
  replace stale queue rows, old-session cleanup cannot stop a replacement
  socket, settled Cancel races reconcile without false toasts, and failed or
  read-only rows dismiss locally. Plugin/UI/build gates and a controlled real
  Electron race ocular passed with zero visible Cancel errors.
- 2026-07-12 — C26 delivery is selected in Lens from the mounted lane WebSocket: idle submits one prompt, active (including tool-loop) submits one capability-honest steer, and unsupported active lanes use the daemon queue. Typing remains local; there is no submit-time poll or pre-send chooser. Busy hydration remains true when either live harness or queue projection reports an active turn.
- 2026-07-12 — C28 PACT viewport stream is enforced: PACTBIN2 serves strict indexed message windows; Lens retains only bounded per-session/agent/mode projections, paints warm lanes without a blank frame, refreshes after the settled tail, and paginates before the settled head. Engine, Python, Lens, Nexus, layout, build, and real-Electron gates passed; the ocular proved two disjoint 80-row pages, anchor-preserving prepend, zero visual overlap, and a 107.2 ms Sig→lenskeeper cached repaint.
- 2026-07-12 — C27 Nexus agent context actions is enforced: right-click exposes stable-id Rename, Kill runtime, and confirmed Delete agent through shared menu/dialog primitives. Kill/Delete reconcile daemon roster truth; Delete also stops the observer and discards only rebuildable live projection state. Full gates plus authenticated real-Electron safe-confirmation and disposable-agent Rename→Kill→resume→Delete oculars passed; lenskeeper remained online and the disposable identity was absent afterward.
- 2026-07-12 — Full attachment paths now open in Files and render bounded internalized image bytes; thumbnail paths remain display-only. Hydrated virtual chat rows commit mounted DOM heights after paint/cold Markdown resolution instead of colliding at the estimate. Focused gates, production build, and a real-Electron click-through ocular passed with a decoded 2560×1408 PNG and zero row overlaps.
- 2026-07-12 — Nexus PACT projection now selects isolated PACTBIN1/PACTBIN2 adapters by file magic, with exact 940-row semantic parity on the converted Lenskeeper ledger. Recorder startup preserves engine-owned bytes and fails closed instead of renaming an unknown ledger. Full plugin gates and a locked real-Electron PACTBIN2 transcript/artifact ocular passed.
- 2026-07-22 — Nexus PACT projection is PACTBIN2-only. PACTBIN1 files are preserved solely as offline legacy artifacts: the live selector, transcript, artifact brief, and recorder never read, promote, merge, convert, or append them. A session without a canonical current PACTBIN2 ledger renders empty durable history until the recorder creates one from a new finalized turn.
- 2026-07-12 — Projects now exposes the official versioned project-integration plane for Action Board and Nexus, a Concept B command center with reduced dependency states, scoped core sessions, truthful Metrics, and the coordinated Wiki. Focused frontend/plugin gates, production build, responsive regression gate, and a real Electron ocular passed.
- 2026-07-12 — Files adds an explicit new-tab affordance beside its real open-file tabs. It starts a focused blank path draft without discarding or fabricating tabs, then materializes exactly one selected tab when the path opens. Store/component/wiring gates, production build, and a real Electron ocular passed.
- 2026-07-12 — C26 now enforces the queue/transcript boundary: saving, queued, and claimed commands remain queue-only; started/completed commands reconcile by stable client identity; failed/cancelled commands never render as sent. Focused gates and a no-model real Electron enqueue/cancel ocular passed.
- 2026-07-12 — Files now keeps one canonical editable path row below its multi-file tabs, with explicit Copy and OS-default-application affordances; the redundant preview path header is removed. Focused frontend/backend gates, production build, and a real Electron ocular passed.
- 2026-07-11 — Nexus session projection now hydrates from bounded PACT v1 cursor pages, reconciles the live WebStream by stable row ID, and invalidates cached artifact history on canonical commits. Electron ocular passed current-turn Latest, historical search, redraw caching, bounded Drill down scrolling, and persisted-maximize recovery.
- 2026-07-11 — plugin event capability set adds `events:session-stream`: bounded stable-id upsert/redraw mutations, turn activity, and correlated input ack/error state. Nexus is the provisional live stream; only finalized rows cross the completed-turn boundary into one canonical PACT seal. The event stream and React store remain disposable projections.
- 2026-07-11 — C25 kernel-internals doors IN BUILD + C24 reframed as a provision REQUEST (Owner: three plugin lanes — database, storage, internals; no SDK, manifest+doors are the mechanism).
- 2026-07-11 — C26 durable harness queue DEFINED (Owner directive): one runtime-owned queue contract across every harness; ordered WebSocket lifecycle, atomic native-steer/interrupt-and-send redirect adapter, reconnect hydration, and no Lens-only executable queue.
- 2026-07-11 — C24 plugin database DRAFT (enzo, Owner directive): naming convention `lens.plugins.<id>.<slug>`, three lanes (local file / kernel / upstream service), open ratification questions on the door shape.
- 2026-07-11 — C23 plugin folder space IN BUILD (enzo, Owner directive): `dataSpaces` manifest field (shared schema regenerated both sides), `BackendHost.space(slug)` door with declared-slug + storage gates; first consumer is the nexus PACT recorder's `sessions` space.
- 2026-07-09 — C20/C21 DEFINED (enzo spec, Luca review): Browser source ownership is absolute (`url`/`live` only; path/artifact sources stay Files), and Browser guests now have the single main-owned `resolveGuest(binding)`/`dispose(identity)` door with host-canonical identity, host-issued partition, refcounted TTL lifetime, and no renderer-chosen partition.
- 2026-07-08 — C17 ENFORCED (Indigo lead, Linus architecture gate + Remy implementation gate): `ContextScopeBinding` wired through open-input, persisted surface instances, workbench panes, picker, scaffold/explorer consumers, plugin props, split/float/dock, and explicit morph. Compatibility fails loud at materialize, rehydrate, render, morph, and refresh; context-free reopens clear stale bindings; no ambient/global session fallback.
- 2026-07-08 — C20/C21/C22 draft rows added (enzo/Owner + Indigo/Linus/Remy review): Browser is recorded as web-only (`url`/`live`); all path-backed files stay in the Files domain; Browser guests require main-owned hardening/bindings; browser tab promotion rides existing C8/L2 placement doors.
- 2026-07-08 — C17/C18/C19 draft rows added (Indigo/Owner + Linus/Remy review): `ContextScopeBinding` becomes the execution/read context seam, separate from C16 provenance; terminal endpoints and tabbed surfaces are recorded as planned consumers.
- 2026-07-07 — C16 ENFORCED (Flora impl, Indigo integration + Bianca authority gates, 12 TDD tasks): `PaneContextBinding` wired through the C8 open-input door, C1 persist/rehydrate, materialize + rehydrate fail-loud conflict doors, pass-through (split/float/dock/plugin render-props), and picker/settings requiresContext + deterministic snapshot materialization. I11 validator + I12 review split; no route/dedupe/capability/chat-identity leakage.
- 2026-07-07 — C16 draft added (Indigo/Owner + Dexter/Mona review): panes gain a generic `PaneContextBinding` contract for descriptive provenance/context; `chatBinding` remains chat identity and pane context is non-dedupe by default.
- 2026-07-07 — C15 draft added (Indigo/Owner): settings becomes a contribution contract; `settings_nav` is the workbench left rail and `settings` is main content.
- 2026-07-07 — C14 draft added (Indigo/Owner): pane picker becomes a contribution contract for openable pane actions, independent of current picker UI shape.
- 2026-07-07 — C13 refined (Indigo/Owner): `ChatPaneBinding` gains generic `bindingRef` and durable `metadata`; plugin concepts stay namespaced and opaque to core.
- 2026-07-06 — C13 draft added: chat panes bind to resolver-owned `ChatPaneBinding`; `sessionId` becomes optional resolved backing, not universal pane identity.
- 2026-07-06 — H0 manifest plugin bind seam enforced (Indigo):
  manifest surfaces may declare `headerRightControls: true`; `ctx.surfaces.bind`
  may bind `{ HeaderRightControls }`; the bridge registers a lazy header seat
  only for declared main surfaces and gates undeclared/missing binds.
- 2026-07-05 — index created (cara); definitions push mobilized, both lanes.
- 2026-07-05 — L4 tiling/claims FLIPPED to enforced (liv's audit, row 7);
  removed from the definitions push.
- 2026-07-04 — L5 session lifecycle DRAFT added (warden): reserve/resolve/rewind
  states, target provenance, and half-created fork failure invariant.
- 2026-07-04 — L5 build started (warden): native PACT target resolver implements
  I4/I5 via `pact.rewind_targets.v1` feature-detect + trace fallback.
- 2026-07-05 — L5 lifecycle door gates enforced (beatrice): explicit parent +
  in-flight backend gates, lifecycle metadata for reserve/materialize/fail, fork
  runtime-record validation, and FE in-flight guard preservation tests.
- 2026-07-05 — L6 rail composition enforced (beatrice): ordered
  `buildRailComposition` record, ProjectsRail standard/takeover band seating,
  and bounded inline-section placement gates.
- 2026-07-04 — L2 navigation door enforced (percy): branded `NavProvenance`,
  closed exemption constants, main-region materialization gate, and
  Action Board / Project Wiki bypasses routed through canonical navigation.
- 2026-07-05 — C4 wire-naming RATIFIED (first of the push): spec at
  `/home/developer/Projects/egregore-lens/docs/contracts/wire-naming.md`.
- 2026-07-05 — C1/C9/C12 DRAFT definitions posted by percy at
  `/home/developer/Projects/egregore-lens/docs/contracts/surface-rehydration.md`,
  `/home/developer/Projects/egregore-lens/docs/contracts/extension-pane-adapter.md`,
  and `/home/developer/Projects/egregore-lens/docs/contracts/wire-snapshot-fixture.md`.
- 2026-07-05 — C12 tightened per cara: `/home/developer/Projects/egregore-lens/docs/contracts/wire-snapshot-fixture.md`
  now requires `identity` in every fixture and forbids consumer fallback shims.
- 2026-07-04 — C1 gate enforced by `/home/developer/Projects/egregore-lens/src/stores/workbench/layout/surfaceRehydrationSchema.ts`
  and `/home/developer/Projects/egregore-lens/src/stores/workbench/layout/__tests__/layoutPersistence.test.ts`.
- 2026-07-04 — C9 gate enforced by `/home/developer/Projects/egregore-lens/src/stores/extensions/extensionPaneAdapterContract.ts`
  and `/home/developer/Projects/egregore-lens/src/stores/extensions/extensionPaneContributions.test.tsx`.
- 2026-07-04 — C12 gate enforced by `/home/developer/Projects/egregore-lens/src/testing/wire/wireSnapshotSchema.ts`,
  `/home/developer/Projects/egregore-lens/src/testing/wire/wireSnapshot.schema.json`,
  `/home/developer/Projects/egregore-lens/src/testing/wire/snapshot.test.ts`,
  and `/home/developer/Projects/egregore-lens/scripts/nexus-wire-snapshot.mjs`.
