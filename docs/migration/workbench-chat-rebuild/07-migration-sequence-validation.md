---
date: 2026-05-31
status: draft
topic: Migration sequence, task list, and validation gates
---

# 07 - Migration Sequence And Validation

## Sequence

Use [Removal Ledger](08-removal-ledger.md) alongside this document.
Each phase has a paired deletion list and a gate that must pass before
old code is removed.

```text
Phase 0 - Audit and quarantine
Phase 1 - Design foundations
Phase 2 - Design primitives and patterns
Phase 3 - ChatPort compatibility adapter
Phase 4 - Session store extraction
Phase 5 - Chat feature migration
Phase 6 - Docked workbench protocol
Phase 7 - Floating window protocol
Phase 8 - Extension host migration
Phase 9 - Delete legacy paths
```

## Phase 0 - Audit And Quarantine

Tasks:

- Map current chat data flow.
- Map current workspace state ownership.
- Map current extension surface ownership.
- Identify duplicate event paths.
- Identify experimental stream/hydration paths.
- Create a ledger:

```text
current thing -> current owner -> target owner -> delete/move/keep
```

Validation:

- no behavior changes,
- build passes,
- chat token path is documented,
- tool row path is documented.

## Phase 1 - Design Foundations

Tasks:

- Add `src/design/foundations`.
- Move token definitions out of `src/styles.css`.
- Keep compatibility aliases.
- Add motion tokens with restrained defaults.

Validation:

- build passes,
- existing UI still renders,
- no React files move,
- visual diff is intentional.

## Phase 2 - Primitives And Patterns

Tasks:

- Add `src/design/primitives`.
- Add `src/design/patterns`.
- Adapt Parallax base components.
- Add Lens-specific `Chip`, `Pill`, `PillGroup`, `WindowFrame`,
  `ModalFrame`, `Toast`, and `PopoverFrame`.

Validation:

- design components have no runtime imports,
- at least one safe surface uses the new primitives,
- old `components/ui` is deleted once replacements have consumers.

## Phase 3 - ChatPort Adapter

Tasks:

- Define `ports/ChatPort.ts`.
- Implement adapter over current workspace state.
- Make chat render from port-shaped props.
- Move adjacent chat model catalog and quota lookup behind
  `ProviderPort` so composer UI does not call the raw bridge directly.

Migration branch progress:

- Raw bridge imports used by ports and store adapters now flow through
  domain transport bridge facades under `src/transport/bridge`.
- Chat transcript, composer, dock, and floating overlay consume
  `ChatPort`.
- Header API mode and projection toggles consume `ChatPort`.
- Composer model catalog and subscription usage now consume
  `ProviderPort`.
- Header profile selectors consume `ProfilePort`.
- `ProfilePort`, `ScaffoldPort`, and `SessionChromePort` now adapt from the
  session store directly instead of forcing `ChatPort` to carry profile,
  scaffold, and chrome-only props.
- Public chat/session UI types now live on `ChatPort`; session-store runtime
  types are private to `stores/sessions/runtime`.
- Legacy `ProjectsRail`, `ContextExplorerSurface`, and `DevInspector` now read
  active session/runtime data through `ChatPort` and transport bridge facades
  instead of importing `WorkspaceProvider`.
- The core session adapter is now exported as `useChatPort`; consumers no
  longer import `WorkspaceProvider`.
- `App` now mounts `SessionStoreProvider` from `stores/sessions`; that provider
  wraps `SessionRuntimeProvider` while session ownership is being extracted.
- The runtime provider implementation moved to
  `stores/sessions/runtime/SessionRuntimeProvider`; the old
  `workspace/WorkspaceProvider` compatibility file was deleted after all
  imports were removed.
- Session runtime helpers moved out of `workspace/*` and into
  `stores/sessions/runtime`; broker-backed display-shape helpers moved into
  `stores/sessions/displayShape`.
- Runtime and display-shape IPC calls now route through
  `transport/bridge/sessionRuntimeBridge` and
  `transport/bridge/displayShapeBridge`, leaving raw `lib/ipc` imports inside
  transport bridge facades.
- Frontend step simulator bar, toggle, local state store, and JS bridge
  wrappers were removed so the docked composer keeps one runtime path.

Validation:

- mocked `ChatPort` renders,
- real chat still works,
- validation prompt streams.
- chat composer has no runtime import from `src/lib/ipc.ts`.

## Phase 4 - Session Store

Tasks:

- Add `stores/sessions`.
- Move stream buffer logic.
- Move tool/thought projection.
- Add session registry.
- Attach pact validation metadata after commit.

Migration branch progress:

- The runtime helper cluster now lives under `stores/sessions/runtime`.
- Live content/reasoning/thought stream display buffers now live in
  `stores/sessions/runtime/stream/streamingBuffers` instead of being owned
  directly by `SessionRuntimeProvider`.
- Live response segment construction, dedupe, merge, and committed-row
  coverage checks now live in
  `stores/sessions/runtime/stream/liveResponseSegments`.
- Display-shape broker code now lives under `stores/sessions/displayShape`.
- Broker display-shape row conversion now lives in
  `stores/sessions/displayShape/brokerRows`; session runtime no longer carries
  SQLite-shape-to-chat-row conversion inline.
- Mounted-session init application now lives in
  `stores/sessions/runtime/lifecycle/applyInitResult`; boot, send, continue,
  scaffold, rewind, load, and profile-switch paths no longer hand-roll the
  same snapshot/session/profile state updates.
- Snapshot-backed tool-call hydration now lives in
  `stores/sessions/runtime/tools`; the provider applies the result but no
  longer owns projected-key matching, live running-row preservation, shell
  enrichment, or stale-running finalization inline.
- PACT stream row loading now lives in
  `stores/sessions/displayShape/pactStreamRows`, session-event message
  fallback loading lives in `runtime/stream/sessionEventHandlers`, and
  projected/event-backed tool merge rules live in `runtime/tools`; the runtime
  provider no longer carries those hydration helpers above the component.
- Agent-context file-manager queue transitions, queue reconciliation,
  refresh-from-disk, and queued add/remove drain loops now live in
  `stores/sessions/runtime/scaffolds`; the provider only wires the current
  refs, scaffold invoke bridge, and snapshot application callback.
- Local session UI reset rules now live in
  `stores/sessions/runtime/lifecycle/localSessionReset`; delete, new-chat,
  load-session, profile-switch, branch, and rewind flows no longer each
  hand-clear the same turn, queue, viewport, pending, and hydration state.
- The old `workspace/*` source layer has no remaining files.

Validation:

- two sessions can stream independently,
- switching sessions preserves order,
- tool rows do not disappear,
- cancelled streams clean up correctly.

## Phase 5 - Chat Feature

Tasks:

- Move chat into `features/chat`.
- Split rows and controls.
- Delete duplicate chat render path only after parity.

Validation:

- no duplicate user rows,
- no duplicate assistant text,
- thought rows separate,
- tool rows stable,
- reload hydrates correctly.

## Phase 6 - Docked Workbench

Tasks:

- Add `stores/windows`.
- Add `WindowPort`.
- Implement four slots:
  - left,
  - main,
  - right,
  - bottom.
- Convert current app pages/surfaces into panes.

Migration branch progress:

- `WorkbenchRoot` is the active shell renderer.
- `WindowPort` seeds default left/main/right/bottom panes.
- Native panes use the workbench pane contribution registry.
- Extension surfaces now resolve through `stores/extensions`; native panes
  resolve through the pane contribution registry.
- `LayoutMaxContext` now restores/persists session layout through
  `LayoutStatePort` instead of directly importing workspace state or the raw
  bridge.
- `LayoutStatePort` now reads the active session id through
  `SessionChromePort` and hydrates persisted layout through the session bridge,
  removing its direct workspace import.
- `Shell` now reads title/profile metadata through `AppChromePort` instead of
  importing workspace state directly.
- `AppChromePort` now composes `ProfilePort` and `SessionChromePort` instead
  of importing workspace state directly.
- App-pane navigation moved from `shell/AppPageContext` to feature-owned
  `src/ui/features/app-pages/appPageNavigation.ts`, backed by generic
  workbench pane navigation.
- App-page navigation now opens `extensions`, `agents`, `profiles`, and
  `scaffolds` as main-slot workbench panes instead of rendering them through
  `ChatSurface`.
- Settings navigation now opens a `settings` main-slot workbench pane instead
  of replacing the entire shell.
- Settings state moved from `shell/SettingsContext` to
  `stores/appChrome/settingsStore`.
- `ChatSurface` now always renders only the chat transcript, composer, and chat
  status chrome.
- Shell chrome moved from `src/shell/*` to `src/workbench/chrome/*`; the old
  shell source directory has been removed.
- Action Board detail pane contribution is registered by the bundled extension
  module instead of the core scaffold pane registry importing Action Board
  implementation code.
- Action Board rail UI is registered by the bundled extension through
  `ExtensionHost.rail`; `ProjectsRail` now only resolves active rail
  contributions generically.
- The default right-pane layout no longer predeclares Action Board detail
  panes; extension-owned detail panes open through registered pane
  contributions when requested.
- Layout maximize/slot visibility state moved from `shell/LayoutMaxContext` to
  `stores/layout/layoutMaxStore`.
- `AppHeader` now reads active session metadata/details and continue/load
  commands through `SessionChromePort` instead of importing workspace state or
  raw session details calls directly.
- `SessionChromePort` now composes the active `ChatPort` state instead of
  importing workspace state directly.
- `AgentsPage` now opens sessions through `SessionChromePort` and reads/writes
  agent catalog/builder/test-run data through `AgentPort`, removing its direct
  workspace and raw bridge imports.
- `ExplorerPort` now reads the active session id through `SessionChromePort`
  instead of importing workspace state directly.
- Native host operations for title-bar window controls, detached Context
  Explorer windows, Context Explorer dock state, and folder picking now flow
  through `WindowPort`/`stores/workbench/windows` instead of feature or
  workbench code touching `window.lensElectron` or Tauri APIs directly.
- `ProjectsRail` now reads and mutates sessions/projects through
  `SessionArchivePort` instead of importing the raw session bridge directly.
- `ContextExplorerSurface` now reads profiles, snapshots, snapshot history,
  session lists, and runtime event subscriptions through `ContextExplorerPort`
  instead of importing raw profile/session bridges directly.
- Chat row cache and display-shape hydration moved under
  `stores/session/sessions/displayShape`; session runtime no longer imports
  `features/chat/rendering` internals.
- Broker display-shape row conversion moved under
  `stores/session/sessions/displayShape/brokerRows`, keeping the PACT-content
  plus SQLite-shape join with display-shape state instead of the runtime
  provider.
- Live stream buffer state and flush/reset behavior moved behind the
  `useSessionStreamingBuffers` runtime hook; the provider still coordinates
  session event echo suppression and live response segment reconciliation.
- Live response segment row construction and replay dedupe are isolated in
  `runtime/stream/liveResponseSegments`; the provider now calls the utility
  instead of carrying chunk-message identity rules inline.
- Canonical session event parsing for runtime state, assistant deltas,
  response segments, committed message events, and tool-event refresh signals
  now lives in `runtime/stream/sessionEventHandlers`.
- Shared active-turn arm/clear/sync mechanics now live in
  `stores/sessions/runtime/turnState`; sends, continues, session table
  changes, and stale-turn reconciliation call the same coordinator helpers.
- Runtime lifecycle helpers are grouped under `stores/sessions/runtime/lifecycle`;
  boot/current-session selection rules now live in
  `runtime/lifecycle/sessionSelection` instead of being embedded in
  `SessionRuntimeProvider`.
- Send-turn session mount fallback logic now lives in
  `runtime/lifecycle/mountSession`; dispatch no longer duplicates cold-session
  and existing-session load-or-init behavior.
- Public frontend port contracts now import shared wire types from `src/lib/ipc`
  instead of importing from transport bridge modules.
- Flat `src/ports/*Port.ts` files were split into domain directories with a
  root `src/ports/index.ts` barrel, bringing the direct child count back within
  the architecture limit.
- Store implementations were grouped under `src/stores/ai`,
  `src/stores/session`, and `src/stores/workbench`, keeping
  `src/stores/extensions` as the extension host boundary and bringing the
  store root back within the architecture limit.
- Provider logo assets were grouped under `src/data/providers/api`,
  `src/data/providers/cli`, and `src/data/providers/oauth`; the provider logo
  loader now discovers marks recursively.
- Source root was consolidated into architectural roots: app boot in
  `src/app`, UI surfaces/components/chrome in `src/ui`, ambient declarations in
  `src/types`, and runtime boundaries in `src/lib`, `src/ports`, `src/stores`,
  and `src/transport`.
- Feature, extension, and workbench consumers now import through
  `src/ui/design/primitives`; the old `components/ui` compatibility wrappers
  have been removed after the primitives took direct ownership of controls,
  overlays, scroll areas, and separators.
- `MarketplacePage` now reads active profile state and profile refresh/switch
  commands through `ProfilePort`, removing its direct workspace import.
- `MarketplacePage` now routes profile, overseer profile, scaffold profile,
  template variable, and provider catalog editing calls through
  `ProfileManagerPort`, removing its direct raw profile-manager bridge imports.
- `MarketplaceScaffoldViews` now consumes profile/scaffold editor types from
  `ProfileManagerPort` instead of importing raw bridge types directly.
- `SettingsPage` now reads session id through `SessionChromePort`, and archived
  chat list/preview/archive/delete actions through `SessionArchivePort`,
  removing its direct workspace import and archived-chat bridge calls.
- `SettingsPage` agent profile editing now routes profile-manager snapshot,
  load, save, list, and delete calls through `ProfileManagerPort`.

Validation:

- multiple panes per slot,
- pane focus works,
- pane close does not delete sessions,
- layout persists on reload.

## Phase 7 - Floating Windows

Tasks:

- Add floating window state.
- Add float/redock/minimize/maximize operations.
- Add focus stack.
- Add persisted bounds.

Migration branch progress:

- Floating pane/window state is part of `stores/windows`.
- `WindowPort` includes float, redock, focus, move, minimize, maximize,
  and close operations.
- `WorkbenchSlot` can float the active pane through generic slot chrome.
- `FloatingWindowLayer` renders the same `WorkbenchPane` through the pane
  resolver, with drag, minimize/restore, maximize, redock, and close
  controls.

Validation:

- chat can float while streaming,
- extension surface can float,
- bounds restore after reload,
- redock works.

## Phase 8 - Extensions

Tasks:

- Define `ExtensionHost`.
- Move extension registry into `stores/extensions`.
- Mount extension surfaces through `WindowPort`.
- Move assistant wrapper onto `ChatPort`.
- Move bundled extension UI imports onto the public extension host boundary.

Migration branch progress:

- Bundled extension registry moved into `src/stores/extensions`.
- Extension surfaces open as `WorkbenchPane` records through `WindowPort`.
- Action Board route state now lives on `pane.params`, not `AppPageContext`.
- The fake `extension-surface` app-page route has been removed.
- Extension assistant no longer imports private chat composer internals.
- `ExtensionPort` defines the public extension host, meta, surface, and
  registry contracts.
- Bundled Action Board registration now goes through an `ExtensionHost`
  installer rather than direct surface declarations in the store.
- Bundled extension bridge calls now flow through `transport/bridge` instead
  of importing the raw bridge directly.
- Action Board runtime calls and assistant history types now flow through the
  extension store/port boundary instead of importing the extension transport
  bridge from extension UI code.
- Command, modal, toast, chip, and dock item contribution contracts exist on
  the public host type for bundled extensions. Dynamic command palette
  execution, external extension loading, and model-visible tool/scaffold
  contribution routing are deferred to the runtime-extension track.

Validation:

- Action Board works as bundled extension,
- extension pane can dock and float,
- extension registered capabilities dispose through the host,
- no private imports from extension code.

## Phase 9 - Delete Legacy Paths

Tasks:

- Keep the old `workspace/WorkspaceProvider` compatibility path deleted.
- Keep duplicate chat history paths deleted.
- Delete remaining temporary stream reconciliation code after bridge-backed
  stream validation passes.
- Keep extension hard-coding out of header/rail.
- Keep `src/ui/components/ui` deleted; new behavior belongs in
  `src/ui/design/*`.

Migration branch progress:

- Scaffold UI operations now go through `ScaffoldPort` instead of calling
  `WorkspaceProvider.actions.invokeScaffold` directly from scaffold
  surfaces.
- The retained scaffold compatibility adapter lives in `stores/scaffolds`.
- `workspace/WorkspaceProvider` has been removed; the remaining live runtime
  owner is `stores/sessions/runtime/SessionRuntimeProvider`.

Validation:

- `workspace/WorkspaceProvider` is no longer a state owner,
- features use ports,
- workbench uses windows store,
- extensions use host API,
- build and tests pass.

## Standard Validation Prompt

Every chat/session/window migration PR should run:

```text
can you go to egregore v2 and let me know what you think
```

Required behavior:

- model receives scaffolds,
- tool calls execute,
- tool rows render,
- thought rows render,
- text streams incrementally,
- no duplicated text,
- rows persist after reload,
- pact ids attach after commit.

## Done Criteria

The migration is done when:

- chat is a `features/chat` surface over `ChatPort`,
- sessions are stored in `stores/sessions`,
- windows are controlled by `WindowPort`,
- four docked slots can multiplex panes,
- panes can float and redock,
- extensions mount as panes,
- Action Board uses the extension host,
- reusable UI lives in `design`,
- old experimental paths are deleted.
