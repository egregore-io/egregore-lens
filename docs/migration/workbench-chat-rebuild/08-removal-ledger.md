---
date: 2026-05-31
status: draft
topic: Removal ledger for each phase of the workbench and chat migration
---

# 08 - Removal Ledger

## Purpose

This document tracks what should be deleted after each migration phase.
It exists to prevent two bad outcomes:

- keeping old and new architectures alive forever,
- deleting working behavior before the replacement has passed parity.

Every removal must have a replacement owner and a validation gate.

## Removal Rule

Do not nuke code just because a new abstraction exists. Nuke it only
when all three are true:

1. the replacement path is implemented,
2. the replacement path has at least one real consumer,
3. the validation gate for that phase passes.

If a file still contains user-visible behavior that has not been moved,
it stays and is marked as a compatibility adapter.

## Phase 0 - Audit And Quarantine

### Remove Immediately

- undocumented chat simulator capture scripts:
  - `scripts/capture-chat-sim.mjs`,
  - `scripts/electron-chat-sim-capture.cjs`.

### Quarantine

- undocumented stream reconciliation paths,
- duplicate event paths,
- extension hard-coding in header/rail,
- chat render helpers that only exist for experiments,
- direct raw bridge usage from components.

### Compatibility Adapter Register

| Adapter | Action | Replacement owner | Delete phase |
| --- | --- | --- | --- |
| `src/stores/session/sessions/runtime/SessionRuntimeProvider.tsx` | keep as compatibility boundary while live session orchestration is split | `stores/session/sessions/runtime/*`, display-shape broker, and future per-session store | Phase 4, then final Phase 9 cleanup |
| `src/stores/session/sessions/chatPortAdapter.ts` | keep as the chat-only runtime-to-port mapper until focused session selectors replace the temporary runtime provider | `ports/chat` plus focused session store selectors | Phase 4 |
| `src/stores/session/sessions/runtime/chat.ts` reconciliation helpers | keep only for historical hydrate merge; do not use as live-display truth | visible row buffer plus committed PACT id attachment | Phase 4 |
| `src/stores/session/sessions/runtime/stream/liveResponseSegments.ts` text dedupe helpers | keep until stable chunk/node ids replace text matching | chat row ids from streamed/committed PACT nodes | Phase 5 |
| `src/stores/session/sessions/displayShape/*` broker code | keep shape/index cache; do not store transient stream text as truth | sqlite shape cache plus PACT viewport hydration | Phase 4 |
| `src/ui/workbench/routing/paneResolver.tsx` legacy slot adapter | keep while old pane render props still expect `rail/center/side/dock` | contribution protocol using `WorkbenchSlotId` directly | Phase 6 |
| `src/ui/workbench/chrome/AppHeader.tsx` legacy header slot adapter | keep while header controls still consume old slot names | pane metadata/header contribution protocol | Phase 6 |
| `src/lib/experimental.ts` and settings experimental store | keep as persisted feature-flag compatibility | typed settings contributions | Phase 9 |
| legacy semantic CSS aliases in foundation files | keep as theme compatibility, not shadcn compatibility | `--lens-*` foundation variables | Phase 1/9 |

### Tagged Paths

- Old stream reconciliation paths are **move/delete**: live buffering stays in
  runtime stream owners temporarily, but pact-head-driven display replacement
  and text-matching dedupe are deleted after Phase 4/5 stable ids land.
- Old UI compatibility wrappers are **delete**: `src/ui/components/ui` and
  shadcn/shadcdn import contracts are not target architecture and must not be
  reintroduced.
- Feature-owned chrome behavior is **move**: rail, header, inspector, bottom
  dock, and floating controls move to pane/window/slot contribution protocols,
  then old feature branches are deleted.
- Settings feature flags are **keep, then move**: current local storage flags
  are documented compatibility, not an undocumented experiment.

### Nuke Gate

- ownership ledger exists,
- token path and tool row path are documented,
- no runtime behavior changed.

## Phase 1 - Design Foundations

### Remove After Gate

- duplicated root token definitions in `src/styles.css`,
- hardcoded foundation values that now have `--lens-*` tokens,
- one-off color/radius/spacing variables that alias the same concept.
- `--lens-bg-elevated`; primitives now read `--lens-surface-raised` directly,
  and appearance no longer writes the duplicate alias.

### Removed On Migration Branch

- legacy semantic theme aliases:
  - `--background`,
  - `--foreground`,
  - `--card`,
  - `--border`,
  - `--radius`.

Tailwind semantic utility names may still exist in feature code, but their
`@theme` tokens now read Lens foundation variables directly. Appearance writes
only Lens variables, and the style audit rejects reintroducing the old alias
layer.

### Nuke Gate

- `src/design/foundations/*` exists,
- existing app still renders,
- build passes,
- visual diff is intentional,
- theme settings still write/read the expected variables.

## Phase 2 - Primitives And Patterns

### Remove After Gate

- duplicate local button/chip/pill helpers inside feature files,
- one-off toolbar wrappers,
- one-off popover shells,
- one-off modal/toast wrappers,
- redundant primitive wrappers in `src/ui/components/ui/*` once migrated.
- feature-local raw app-page controls in Marketplace, Settings, and Agents
  pages; these now route through Lens primitives.
- feature-local raw Context Explorer header/tab/copy controls; these now route
  through Lens primitives.
- feature-local raw Action Board rail/detail/view/assistant controls; these now
  route through Lens primitives.
- feature-local raw retained chat controls in CodexChatHistory rows, docks,
  composer, auxiliary bar, reasoning/tool rows, and chat status strip; these now
  route through Lens primitives.
- feature-local raw scaffold surface controls, workbench chrome controls, and
  extension chat helper controls; these now route through Lens primitives.
- Action Board's local `ViewButton` wrapper; header view selection now uses
  `IconButton` directly with feature state classes.

### Keep As Compatibility

- public design primitives that now own Radix behavior directly,
- feature-local controls that still have feature-specific behavior.
- feature-specific row containers that use non-native `role="button"` semantics
  because they contain nested action buttons.

### Nuke Gate

- replacement primitive or pattern exists,
- at least one real consumer uses the replacement,
- no design component imports runtime/store/feature code,
- chat composer chrome still works.

## Phase 3 - ChatPort Adapter

### Removed On Migration Branch

- raw `src/lib/ipc.ts` imports from ports and store adapters for agent,
  chat, explorer, profile, provider, session chrome, session archive, and
  layout operations; those now go through domain transport bridge facades.

### Remove After Gate

- direct raw bridge imports from chat components,
- chat component reads of workspace internals that are covered by
  `ChatPort`,
- duplicated prop shaping between workspace chat state and
  `CodexChatHistory`.

Additional removals on the migration branch:

- direct model catalog and subscription usage bridge calls from
  `features/chat/composer`; those now route through `ProviderPort`.
- direct header profile refresh/switch reads from profile selector UI; those
  now route through `ProfilePort`.
- direct header API/projection control reads from workspace actions; those now
  route through `ChatPort`.
- duplicated `profiles`, `scaffolds`, and session chrome field shaping from
  `ChatPort`; profile, scaffold, and session chrome ports now adapt from the
  session store directly instead of composing through chat.
- workspace-owned public chat/session UI type imports from feature and port
  code; `ChatPort` now owns public UI contracts and session runtime types are
  private to `stores/sessions/runtime`.
- direct workspace imports from legacy projects rail, context explorer, and dev
  inspector surfaces; those now read active runtime state through `ChatPort`.
- workspace-named chat port adapter and scaffold helper hooks from
  `WorkspaceProvider`; `stores/sessions/chatPortAdapter` now consumes the
  session store directly.
- direct app mounting of `WorkspaceProvider`; the app now mounts
  `SessionStoreProvider` from `stores/sessions`.
- `WorkspaceProvider` as the implementation owner; the implementation now lives
  in `stores/sessions/runtime/SessionRuntimeProvider`.
- the unused `workspace/WorkspaceProvider` compatibility re-export after all
  imports were removed.
- `workspace/*` runtime helper ownership; session helper code now lives under
  `stores/sessions/runtime`, and display-shape helper code now lives under
  `stores/sessions/displayShape`.
- raw `lib/ipc` imports from session runtime and workspace helper code; those
  now route through transport bridge facades.
- bridge-shaped `ChatPort` type imports from `src/lib/ipc.ts`; chat now owns
  public `ChatActiveProfile`, `ChatProfileMeta`, `ChatSessionMeta`, send mode,
  and rewind snapshot contracts directly.
- runtime-bound chat history rendering as the only verification path;
  `CodexChatHistoryView` can now render from a mocked `ChatPort` fixture
  without mounting the session runtime.

### Keep As Compatibility

- `SessionRuntimeProvider` as the temporary owner for unmoved session state,
- current chat rendering components until row components exist.
- `stores/session/sessions/chatPortAdapter.ts` as the temporary chat-only
  runtime-to-port mapper until Phase 4 replaces the monolithic runtime provider
  with focused session selectors.

### Nuke Gate

- mocked `ChatPort` renders chat,
- real workspace adapter renders current chat,
- validation prompt streams,
- model selection and cancellation still work.

## Phase 4 - Session Store

### Remove After Gate

- session/chat state ownership from `WorkspaceProvider`,
- live stream row ownership from `WorkspaceProvider`,
- tool/thought projection ownership from `WorkspaceProvider`,
- sqlite writes for transient stream display events,
- pact-head-driven deletion of visible live rows.

### Keep As Compatibility

- workspace exports that old consumers still call,
- bridge event types that still arrive from backend,
- display cache code that stores shape/indexes rather than content truth.
- `SessionRuntimeProvider` still coordinates the active runtime turn while
  extraction continues; live display buffers have moved to
  `runtime/stream/streamingBuffers`, live response segment row/dedupe logic
  has moved to `runtime/stream/liveResponseSegments`, and session event
  protocol parsing has moved to `runtime/stream/sessionEventHandlers`.
- repeated mounted-session init application is removed from inline provider
  branches; `runtime/lifecycle/applyInitResult` now owns the shared
  snapshot/session/profile/running-state application behavior.
- snapshot tool-call hydration is removed from inline provider logic;
  `runtime/tools` now owns projected-key matching, live row preservation,
  shell enrichment, and stale-running finalization.
- PACT stream row parsing/loading, session-event message fallback loading, and
  projected/event-backed tool-call merging were removed from the provider
  module and moved to display-shape, stream, and tool ownership respectively.
- agent-context file-manager queue mutation and drain/refresh loops were
  removed from inline provider logic; `runtime/scaffolds` now owns those
  scaffold-specific operations.
- repeated local session UI reset sequences were removed from inline provider
  branches; `runtime/lifecycle/localSessionReset` now owns the reset grammar
  for turn state, queues, viewport/session UI, pending messages, and hydration
  state.
- pact/display-shape refreshes no longer replace visible live chat rows during
  an active turn. `runtime/chat.shouldPreserveVisibleLiveRows` treats the
  rendered UI buffer as truth while optimistic messages, stream text, live
  response segments, or tool chips are on screen.
- transient stream content is no longer written to the sqlite display broker:
  `display_shape_store` persists only row ids, row kinds, PACT node ids, order
  keys, hierarchy, and layout measurements, while `SessionEventStore` rejects
  live projection events such as assistant deltas and response segments.
- committed hydration now preserves visible tool rows when the committed
  projection is incomplete, so a PACT/display-shape read cannot blank the tool
  chips that the live event stream has already rendered.
- live response segments now attach committed PACT ids by stream refs/content
  while staying visually owned by the live row buffer; this is validation
  metadata, not a pact-head-driven replacement of the visible row.
- background session events are now explicitly observed and counted without
  mutating active chat state; this verifies the event stream needed before the
  remaining singleton active-turn state is replaced by per-session stores.
- live token, reasoning, opaque-reasoning, and internal-thought buffers are now
  keyed by session id. Background deltas update their own session buffer, and
  switching sessions republishes that session's buffer instead of sharing one
  process-global stream string.
- live response segment rows are now keyed by session id as well, so pre-tool
  assistant rows stay attached to the selected session instead of surviving as
  one shared map across session switches.
- chat live-segment reconciliation no longer hides row identity bugs with
  normalized text matching. Coverage, dedupe, and committed PACT-id attachment
  now use message ids and stream refs only.
- live reasoning, opaque-reasoning, and internal-thought rows no longer use
  global fixed ids; they derive ids from the stable session/task streaming row
  id so they hydrate as scoped rows instead of singleton placeholders.
- archived chat previews no longer own a bespoke transcript renderer; archived
  messages are projected through a mock `ChatPort` into `CodexChatHistoryView`.
- no hidden tool/thought spacer rows remain in the chat feature. The remaining
  `visibleBottomSpacer` in `CodexChatHistory` is the virtualization layout
  spacer that preserves scroll geometry, not a mask for missing chips.
- token/reasoning/thought smoothing is centralized in the session streaming
  buffers. Chat feature `requestAnimationFrame` usage is limited to scroll
  measurement, layout anchoring, copy feedback, and disclosure animation.

### Nuke Gate

- one `SessionStore` per session,
- background sessions can stream,
- session switch preserves order,
- tool rows do not disappear,
- hard cancel clears only uncommitted live rows.

## Phase 5 - Chat Feature

### Removed On Migration Branch

- duplicate `ChatHistory` / `CodexChatHistory` surface split,
- `CanvasChatHistory`,
- `chatSimulation`,
- chat renderer setting.
- frontend step simulator bar and conversation menu toggle.
- JS bridge wrappers for step simulator mode and choice resolution.
- retained chat implementation moved from `src/surfaces/chat` to
  `src/features/chat`.
- flat retained chat files split into composer, rows, dock, and rendering
  shards.

### Remove After Gate

- legacy chat rendering registry entries that row components replace,
- local tool row grouping helpers replaced by `ToolGroupRow`,
- local thought rendering helpers replaced by `ThoughtRow`,
- obsolete `surfaces/chat/rendering/*` files that no longer have
  consumers.

### Keep As Compatibility

- markdown/pretext rendering primitives if row components still use them,
- shared composer internals needed by extension assistant wrappers.

### Nuke Gate

- `features/chat` owns the chat UI,
- `CodexChatHistory` is the only default chat transcript renderer,
- `ChatPort` owns the data contract,
- validation prompt passes,
- reload preserves row order,
- no duplicate text or user messages.

## Phase 6 - Docked Workbench

### Removed On Migration Branch

- current Lens `ReactExplorerSurface`,
- current Lens explorer `EditorTabs`,
- old explorer-local file tree/viewer implementation.
- copied Parallax public class names in migrated Lens source.
- retained explorer implementation moved from `src/surfaces/explorer` to
  `src/features/explorer`.
- retained context explorer implementation moved from `src/surfaces/context` to
  `src/features/context-explorer`.
- retained projects rail implementation moved from `src/surfaces/projects` to
  `src/features/projects`.
- active shell renderer moved from `LayoutTree` to `WorkbenchRoot`.
- old `registerSurface`/`getSurface` registry replaced by pane
  contributions.
- `surfacePaneResolver` renamed to the generic pane resolver.
- `lens:activate-surface`/`lens:hide-surface` callers replaced by
  `requestPaneActivation`.
- layout visibility/maximize persistence moved behind `LayoutStatePort`.
- `LayoutStatePort` direct workspace read moved to `SessionChromePort` plus
  session bridge UI-state hydration.
- shell title/profile metadata reads moved behind `AppChromePort`.
- `AppChromePort` broad workspace read moved to composition over
  `ProfilePort` and `SessionChromePort`.
- app-pane navigation moved from `shell/AppPageContext` to feature-owned
  `src/ui/features/app-pages/appPageNavigation.ts`, backed by generic
  workbench pane navigation.
- app-page rendering moved from the chat surface overlay branch to main-slot
  workbench pane contributions for `extensions`, `agents`, `profiles`, and
  `scaffolds`.
- settings rendering moved from the shell-level full-screen swap to a main-slot
  workbench pane contribution.
- settings state ownership moved from `shell/SettingsContext` to
  `stores/appChrome/settingsStore`.
- layout maximize/slot visibility ownership moved from
  `shell/LayoutMaxContext` to `stores/layout/layoutMaxStore`.
- shell chrome implementation moved from `src/shell/*` to
  `src/workbench/chrome/*`.
- Action Board detail pane registration moved out of the core scaffold pane
  registry and into the bundled Action Board extension registration path.
- header session metadata/details and continue/load commands moved behind
  `SessionChromePort`.
- `SessionChromePort` direct workspace read moved to composition over
  `ChatPort`.
- `ExplorerPort` active session id read moved behind `SessionChromePort`.
- `AgentsPage` direct workspace session loads and raw agent/profile bridge calls
  moved behind `SessionChromePort` and `AgentPort`.
- `MarketplacePage` direct workspace profile reads and refresh/switch commands
  moved behind `ProfilePort`.
- `MarketplacePage` raw profile-manager bridge calls for profile, overseer,
  scaffold, template variable, and provider catalog editing moved behind
  `ProfileManagerPort`.
- `MarketplaceScaffoldViews` raw profile/scaffold editor type imports moved
  behind `ProfileManagerPort`.
- `SettingsPage` direct workspace session id read moved behind
  `SessionChromePort`.
- Archived-chat list, transcript preview, restore, and delete bridge calls in
  `SettingsPage` moved behind `SessionArchivePort`.
- `SettingsPage` profile-manager snapshot, load, save, list, and delete calls
  moved behind `ProfileManagerPort`.
- extension-specific pane rendering branches were removed from
  `workbench/routing/paneResolver`; extension panes now resolve through the
  same pane contribution resolver registry as native panes.
- extension-specific header-control rendering branches were removed from
  `AppHeader`; pane header controls now resolve from the active pane
  contribution.
- startup workbench pane defaults moved from hardcoded `defaultPanes` literals
  into `PaneContribution.defaultPane` metadata.
- pane activation moved from id-specific slot/kind switch statements to
  contribution metadata plus generic fallback placement.
- app-page, settings, and chat fallback pane creation moved from manual
  `pane-*` ids/title/slot construction to pane contribution helpers.
- `WorkbenchShell` and `TitleBar` no longer depend on app-page store state for
  generic shell behavior; they inspect active pane state instead.
- AppHeader navigation, model/profile controls, side controls, and session
  details state moved into focused `chrome/header/*` owners.
- ProjectsRail section rendering for running, pinned, project, and session
  groups moved into `features/projects/rail/ProjectsRailSections.tsx`.
- ProjectsRail session/project loading, optimistic session handling, project
  mutations, pinning, and navigation actions moved into
  `features/projects/rail/useProjectsRailModel.ts`.
- Rail archive loading and optimistic session subscriptions split further into
  `features/projects/rail/useProjectRailData.ts`.
- Projects rail active state and shell/settings pane checks now derive from
  active pane contribution ids instead of app-page state or component-id
  string checks.
- Repeated active-pane flatten/find logic was removed from workbench shell,
  title bar, settings close, app-page close/fallback, rail state, and pane
  resolution. Active pane lookup now lives in the public workbench protocol
  helper so chrome does not reimplement window-store shape knowledge.
- AppHeader no longer asks an app-page store which page is active; it derives
  marketplace/header mode from the active pane contribution id.
- The `app-page` pane kind, `AppPageProvider` context, and `useAppPage`
  compatibility hook were removed. Native marketplace/settings-adjacent panes
  now use typed contribution ids (`extensions`, `agents`, `profiles`,
  `scaffolds`) as their pane identity, and feature screens use
  `useAppPageNavigation` only to carry typed marketplace intent params.
- Header and projects rail callers open and close workbench panes through the
  generic `usePaneNavigation` wrapper over `WindowPort`.
- Pane activation no longer searches only docked slots or checks extension
  `surfaceId` directly. It uses the shared workbench pane lookup helpers, so
  activation can resolve both docked and floating panes by pane id or
  contribution id.
- Projects rail chrome now consumes generic rail surface entries and generic
  rail-slot render props. Extension surface/rail adaptation is contained in
  the rail slot host boundary instead of leaking `extensionId`/`surfaceId`
  naming through the rail shell.
- Extension pane contribution resolution moved out of `ui/workbench/routing`
  into `stores/extensions`. Workbench pane resolution no longer imports or
  registers extension-specific adapters; bundled extensions register their pane
  resolver through the extension host side effect.
- Direct floating placement moved into the shared `OpenPaneInput` and
  `WindowPort.openPane` path. Extension surfaces now target floating chrome
  through the same pane protocol as left/main/right/bottom docked panes instead
  of opening docked first and relying on feature-owned float behavior.
- Context Explorer detached-window behavior was removed from the app shell,
  Electron preload/main process, and window port. Context Explorer now detaches
  by floating its existing workbench pane and reattaches through
  `WindowPort.dockFloatingWindow`.
- Extension host capabilities now use one typed registry shape for panes,
  commands, modals, toasts, chips, dock items, rail entries, and surfaces.
  Extension unload is centralized through `unregisterExtension`, which removes
  extension panes from `WindowPort` before clearing registered capabilities.
- Projects rail no longer owns an extension-specific nav component or
  extension-shaped active-state branch. It renders generic contributed
  surfaces while the extension host supplies the current bundled contributions.

### Remove After Gate

- page-centric shell routing replaced by pane routing,
- hard-coded "projects rail" assumptions,
- hard-coded "context side panel" assumptions,
- hard-coded "shell bottom dock" assumptions,
- direct feature imports in workbench chrome that should go through pane
  registry.

### Keep As Compatibility

- current shell components that are still rendering active UI,
- route adapters that translate old pages into panes.

### Nuke Gate

- four slots are generic:
  - left,
  - main,
  - right,
  - bottom,
- every slot supports multiple panes,
- pane focus works,
- layout persists,
- explorer pane uses the Parallax implementation through `ExplorerPort`,
- native and extension panes use the same slot protocol.

## Phase 7 - Floating Windows

### Removed On Migration Branch

- one-off floating-window placeholder state without controls,
- docked-pane-only workbench affordances for active panes.

### Remove After Gate

- one-off detached context explorer window code,
- special popout handlers in individual surfaces,
- feature-owned floating bounds,
- feature-owned z-index/focus handling.

### Keep As Compatibility

- existing detached-window fallback until `WindowPort.floatPane` works,
- platform window commands for actual desktop window controls.

### Nuke Gate

- any pane can float,
- floating panes can redock,
- focus stack works,
- bounds restore after reload,
- extension surfaces can float without special cases.

## Phase 8 - Extensions

### Remove After Gate

- direct imports from `src/extensions/action-board/*` inside shell or
  workbench chrome,
- extension command/tool/scaffold routing that bypasses the future
  `ExtensionHost`.

### Keep As Compatibility

- bundled extension implementation code until it fully registers through
  `ExtensionHost`,
- current extension docs while API is not final.

### Removed On Migration Branch

- `src/extensions/registry.ts` moved to `src/stores/extensions`.
- `extension-surface` was removed from `AppPageContext`.
- Extension surfaces now mount through `WindowPort` panes.
- Action Board reads/writes route state through pane params.
- Extension assistant no longer imports `features/chat/composer`.
- Public extension contracts moved to `src/ports/ExtensionPort.ts`.
- Action Board surface registration moved behind an `ExtensionHost`
  installer.
- `stores/extensions` no longer imports the Action Board implementation
  directly.
- Action Board rail UI moved out of `ProjectsRail` and into an
  `ExtensionHost.rail` contribution.
- Action Board detail is no longer predeclared in default workbench slots; it
  opens on demand through the extension-registered pane contribution.
- Dead Action Board-specific header control branching was removed from
  `AppHeader`.
- Bundled extension raw bridge imports moved behind
  `transport/bridge/extensionBridge.ts`.
- Action Board runtime bridge imports moved behind
  `stores/extensions/extensionRuntime.ts`; extension UI no longer imports the
  extension transport bridge directly.
- extension surface rendering was removed from `stores/extensions`; extension
  surfaces now register through `workbench/routing/extensionPaneContributions`
  as pane contributions.
- bundled extension UI imports of private `stores/extensions`; extension code
  now imports extension-facing runtime and registration APIs through
  `ui/extensions/host`.
- Action Board direct `localStorage` ownership; persisted extension state now
  goes through `ui/extensions/host` storage.
- hand-run final forbidden-import checks; `npm run check:ui-architecture` now
  enforces the feature, extension, design, and workbench chrome boundaries.

### Nuke Gate

- `ExtensionHost` exists,
- Action Board registers as a bundled extension,
- extension surface can open in left/main/right/bottom,
- extension surface can float,
- extension assistant uses normal chat/session runtime,
- extension code does not import private app internals.

## Phase 9 - Final Legacy Deletion

### Remove

- `WorkspaceProvider` as a state owner,
- old page router paths that are now panes,
- obsolete `src/shell/*` files replaced by `src/workbench/*`,
- obsolete `src/surfaces/*` paths moved to `src/features/*`,
- obsolete direct bridge calls from renderer feature components,
- direct native desktop bridge calls from workbench or feature code,
- unused compatibility aliases in docs and tests,
- dead migration adapters.

### Removed On Migration Branch

- direct `actions.invokeScaffold` calls from scaffold surfaces,
- direct scaffold reads from chat auxiliary composer UI.
- obsolete `src/surfaces/*` source paths; retained implementations now live in
  `src/features/*`.
- chat-surface app-page overlay branch; app pages now mount as workbench panes.
- shell-level settings page swap; settings now mounts as a workbench pane.
- obsolete `src/shell/*` source paths; retained chrome now lives in
  `src/workbench/chrome/*`.
- direct core pane-registry import of Action Board implementation.
- native desktop operations for window controls, detached Context Explorer
  windows, Context Explorer dock state, and folder picking now route through
  `WindowPort`/`stores/windows`.
- direct raw session bridge imports from `ProjectsRail`; the rail now uses
  `SessionArchivePort` for session/project archive operations.
- project/session section rendering from `ProjectsRail`; reusable rail chrome,
  project/profile group renderers, and session tree rows now live under
  `features/projects/rail`.
- direct raw profile/session bridge imports from `ContextExplorerSurface`; the
  surface now uses `ContextExplorerPort`.
- PACT XML formatting, message comparison, node coloring, and PACT display
  ordering from `ContextExplorerSurface.helpers`; these now live under
  `features/context-explorer/analysis`.
- request token accounting, outbound request metrics, and token timeline
  formatting from `ContextExplorerSurface.helpers`; these now live in
  `features/context-explorer/analysis/tokenAccounting.ts`.
- the remaining `ContextExplorerSurface.helpers.tsx` catch-all file; dashboard,
  debug, overseer, payload, token-stat, trace, type, and value helpers now live
  under `features/context-explorer/helpers`.
- Context Explorer header controls and tab chrome from the monolithic surface
  file; `features/context-explorer/ContextExplorerSurface` now owns the surface
  shell as a directory with focused chrome modules.
- Agent profile module cache and repeated snapshot cache writes from
  `AgentProfilePage`; `settings/profile/cache.ts` now owns that state boundary.
- inline Agent profile state, subscriptions, persistence actions, import/export
  actions, profile switching, scaffold changes, and auxiliary toggles from
  `AgentProfilePage`; the page now renders sections from
  `settings/profile/*` while `settings/agent-profile/useAgentProfilePageModel.ts`
  owns page behavior.
- store-to-feature dependency on `features/chat/rendering/chatRowCache`; the
  cache now lives with session display-shape state.
- inline broker shape to chat-row conversion in `SessionRuntimeProvider`; the
  conversion now lives in `stores/session/sessions/displayShape/brokerRows`.
- direct live stream display buffer ownership from `SessionRuntimeProvider`;
  content, provider reasoning, opaque reasoning, and internal-thought stream
  buffers now live behind `useSessionStreamingBuffers`.
- inline live response segment row construction, dedupe, and committed-row
  coverage checks in `SessionRuntimeProvider`; those now live in
  `runtime/stream/liveResponseSegments`.
- inline canonical session-event parser in `SessionRuntimeProvider`; runtime
  state, assistant delta, response segment, committed message, and tool-event
  dispatch now lives in `runtime/stream/sessionEventHandlers`.
- duplicated active-turn arm/clear/sync mechanics across send, continue,
  session table change, and stale-turn reconciliation paths; common mechanics
  now live in `runtime/lifecycle/turnState`.
- inline boot/current-session selection rules in `SessionRuntimeProvider`;
  those now live in `runtime/lifecycle/sessionSelection`.
- duplicated cold-session and existing-session load-or-init logic in dispatch;
  that backend mounting fallback now lives in `runtime/lifecycle/mountSession`.
- transport bridge imports from public `src/ports/*` contracts; ports now
  depend only on shared wire types.
- flat oversized `src/ports` layout; contracts now live in grouped port
  directories behind the root barrel.
- flat oversized `src/stores` layout; stores now live under grouped `ai`,
  `session`, `workbench`, and `extensions` domains.
- flat oversized `src/data/providers` logo layout; provider marks now live in
  `api`, `cli`, and `oauth` groups behind the recursive provider logo loader.
- flat oversized `src` root layout; app boot, UI code, and ambient types now
  live under `src/app`, `src/ui`, and `src/types`.
- direct feature/extension/workbench imports of `components/ui` shadcn/Radix
  wrappers; those consumers now use the design primitive barrel.
- the `src/ui/components/ui` compatibility directory after controls,
  overlays, scroll areas, and separators moved into design primitives.
- feature-local Action Board dark surface hex utilities; those now reference
  Lens foundation surface tokens.
- inline active extension pane and rail contribution matching from
  `ProjectsRail`; `projects/projectRailSlots.tsx` now owns the generic active
  rail-slot boundary and adapts extension rail contributions behind it.
- raw buttons from shared project rail chrome for project actions, section
  labels, session sort, and create-project affordances; those now compose Lens
  design primitives directly.
- raw buttons from static project rail navigation groups; top-level, nested,
  and disabled nav items now compose Lens design primitives directly.
- raw project-group disclosure, new-chat, and show-more buttons; project-group
  rail controls now compose Lens design primitives directly.
- raw session-row pin, branch, auxiliary, open, archive, and delete buttons;
  project/session row-local controls now compose Lens design primitives
  directly.
- raw create-project modal form controls; the modal now composes Lens
  `Button`, `IconButton`, `Input`, and `Textarea` primitives.
- hardcoded create-project modal color values; that modal CSS now reads from
  Lens foundation tokens.
- hardcoded project theme swatch color values from project rail data; swatches
  now use `--lens-project-*` foundation variables.
- hardcoded literal color/shadow values from `src/app/styles.css` for chrome,
  modal, composer, markdown, tool-row, and pretext surfaces; app/global styles
  now read from Lens foundation variables or token-relative `color-mix()`.
- hardcoded radius declarations from migrated app/global surfaces; audited
  radius values now read from `--lens-radius-*` foundation variables.
- appearance writes that only updated legacy semantic aliases; appearance now
  updates `--lens-bg-*`, `--lens-surface-*`, `--lens-text-*`,
  `--lens-border-*`, and accent foundation variables directly.
- hardcoded preview-surface colors from `AppearancePage`; preview chrome now
  reads semantic/foundation variables while user-selected colors remain the
  serialized appearance payload.
- undocumented chat simulator capture scripts after the simulator surface was
  removed:
  - `scripts/capture-chat-sim.mjs`,
  - `scripts/electron-chat-sim-capture.cjs`.
- hand-run migrated-surface style checks; `npm run check:ui-architecture` now
  also runs `scripts/check-ui-styles.mjs` across `src/app`, `src/ui/design`,
  Action Board, and Projects, including literal colors, arbitrary spacing, and
  raw radius declarations.
- manual shadcn wrapper regression checks; `npm run check:ui-architecture` now
  fails if `src/ui/components/ui` or imports from it return.
- raw interactive controls from Settings shared rows and Appearance controls;
  those now compose Lens `Button`, `Input`, and `Select` primitives.
- raw Marketplace catalog widget buttons; catalog actions now compose Lens
  `Button` and `IconButton` primitives.
- raw Settings route, profile preset, and agent instructions controls; Settings
  now composes Lens `Button`, `Select`, and `Textarea` primitives for those
  remaining shell/profile controls.
- raw Marketplace scaffold catalog/detail controls; scaffold rows, detail
  breadcrumb, operation chips, select inputs, JSON editor, and switches now
  compose Lens design primitives.
- inline Context Explorer session/history/window state and actions from the
  surface component; `ContextExplorerSurface/state.ts` now owns that behavior
  while the surface composes derived panels.
- the app-page navigation compatibility export from
  `stores/workbench/appChrome`; app pages now own app-intent navigation while
  workbench chrome uses pane contribution protocol types directly.
- legacy pane/header slot-name compatibility adapters; pane contributions now
  receive `WorkbenchSlotId` directly instead of translated `rail/center/side/dock`
  names, and layout maximization keeps its own local slot vocabulary.
- flat Marketplace model files at `features/app-pages/marketplace/*`; catalog
  constants, navigation, selectors, types, and profile helpers now live under
  `marketplace/model/*` so page-shell behavior has a focused owner namespace.
- inline Marketplace refresh, subscription, navigation-intent, and derived
  selector state; `marketplace/model/useMarketplacePageModel.ts` now owns that
  page model while action callbacks continue moving out in the next slice.
- inline Marketplace create-draft callbacks for agent, scaffold, and overseer
  profiles; those draft factories now live with the Marketplace page model.
- inline Marketplace page-shell save, delete, open, profile switching, and
  scaffold mutation callbacks; `marketplace/model/actions.ts` now only
  orchestrates delete confirmation while `agentActions.ts`,
  `overseerActions.ts`, and `scaffoldActions.ts` own domain behavior.

### Keep

- documented public compatibility APIs,
- bridge protocol types still emitted by backend,
- stable design aliases used by themes/extensions.

### Final Gate

- build passes,
- focused Python bridge tests pass,
- chat validation prompt passes,
- docked/floating pane validation passes,
- extension validation passes,
- `rg` checks show no forbidden imports:

```text
features -> raw bridge
extensions -> private app internals
design -> stores/features/transport
workbench chrome -> concrete extension implementation
```
