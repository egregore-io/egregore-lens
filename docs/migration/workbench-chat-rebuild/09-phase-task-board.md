---
date: 2026-05-31
status: active
topic: Monitorable task board for the workbench and chat migration
---

# 09 - Phase Task Board

This board is the live checklist for the migration. Target architecture wins
over legacy behavior. If the target path is cleaner and has a validation gate,
the old path gets removed instead of preserved as another mode.
The Lens design primitives are the UI authority now; do not reintroduce
shadcn/shadcdn compatibility wrappers while migrating.

## Tracking Rules

- Every phase must have an implementation task list, a deletion task list, and
  validation gates before implementation work in that phase is treated as
  monitorable.
- Target architecture wins. If Parallax-style ownership makes old behavior or
  shadcn/shadcdn-style compatibility unnecessary, remove the compatibility path
  after the replacement gate passes.
- shadcn/shadcdn is not a target architecture. Do not rebuild compatibility
  wrappers, import contracts, CSS class expectations, or adapter layers for it;
  migrated code must use Lens primitives, feature shards, or explicit host
  protocols.
- CSS stays sharded by feature and design concern, but visual authority stays in
  foundation tokens and design primitives.
- Behavior should not be preserved just because it exists. If behavior belongs
  to the target owner, move it there and delete the legacy owner.
- Each phase must update `08-removal-ledger.md` with the exact code to nuke
  after that phase, including compatibility wrappers, behavior adapters, and
  stale CSS/import contracts.
- Do not mark a phase complete while large compatibility files still own hidden
  behavior for that phase.
- Progress is tracked by checking off concrete phase tasks. If a phase needs new
  work, add the task to the phase first, then implement it.

## Phase 0 - Audit And Quarantine

Implementation tasks:

- [x] Map chat token, reasoning, tool-call, and hydration paths.
- [x] Create removal ledger with replacement owners.
- [x] Identify duplicate/experimental stream reconciliation paths.
- [x] Mark every remaining compatibility adapter with a removal phase.
- [x] Add a single owner index for large pre-migration UI islands.

Deletion tasks:

- [x] Tag old stream reconciliation paths as delete, move, or keep.
- [x] Tag old UI compatibility wrappers as delete, move, or keep.
- [x] Tag feature-owned chrome behavior as delete, move, or keep.
- [x] Remove any undocumented experiment after its replacement owner is named.

Validation:

- [x] Build passes with no intentional behavior change.
- [x] Tool row and token row paths are documented.
- [x] Compatibility adapters have explicit owners and delete gates.

## Phase 1 - Design Foundations

Implementation tasks:

- [x] Add centralized Lens foundation tokens.
- [x] Split foundation CSS by responsibility.
- [x] Preserve temporary compatibility aliases while old UI is still mounted.
- [x] Remove duplicated or hardcoded color/spacing/radius values from large UI
      surfaces.
- [x] Move Action Board dark surface colors to foundation tokens instead of
      hardcoded feature-local hex utilities.
- [x] Move create-project modal local surface colors to foundation tokens
      instead of hardcoded feature-local hex/rgb values.
- [x] Move project rail theme swatches to foundation tokens instead of
      hardcoded feature-local hex values.
- [x] Move app/global chrome, modal, composer, markdown, tool-row, and pretext
      literal color/shadow values to foundation-token-relative styles.
- [x] Add a recurring hardcoded-style audit gate.

Deletion tasks:

- [x] Delete one-off color aliases once mapped to `--lens-*` tokens.
- [x] Delete hardcoded spacing/radius values from migrated surfaces.
- [x] Delete legacy semantic aliases after no migrated surface imports them.
- [x] Reject any new shadcn/shadcdn compatibility wrapper or class contract.

Validation:

- [x] App renders through Lens foundation CSS.
- [x] No new hardcoded visual values outside foundation files unless documented
      as a localized override.
- [x] Theme/appearance controls round-trip through foundation variables.
- [x] Style audit rejects legacy semantic alias reintroduction.

## Phase 2 - Primitives And Patterns

Implementation tasks:

- [x] Add reusable controls, overlays, layout primitives, and composed patterns.
- [x] Add reusable chips, pills, frames, toasts, rows, and tab strips.
- [x] Start replacing raw explorer controls with design primitives.
- [x] Remove unused shadcn button/input/tabs/resizable wrappers.
- [x] Remove the remaining `src/ui/components/ui/*` compatibility wrappers.
- [x] Move overlay, scroll, and separator behavior directly into
      `src/ui/design/primitives`.
- [x] Add a Lens `Select` primitive and migrate Settings/Appearance controls
      off feature-local raw controls.
- [x] Migrate Marketplace catalog widget action buttons to Lens design
      primitives.
- [x] Migrate Settings shell/profile controls to Lens design primitives.
- [x] Migrate Marketplace scaffold catalog/detail controls to Lens design
      primitives.
- [x] Migrate Marketplace editor controls to Lens design primitives.
- [x] Migrate Agents page controls to Lens design primitives.
- [x] Migrate Context Explorer header, tab, and copy controls to Lens design
      primitives.
- [x] Migrate Action Board controls, rail actions, detail fields, and assistant
      chooser to Lens design primitives.
- [x] Migrate retained CodexChatHistory rows, docks, composer, auxiliary bar,
      and chat status controls to Lens design primitives.
- [x] Migrate scaffold surfaces, workbench chrome, and extension chat helpers
      to Lens design primitives.
- [x] Replace feature-local buttons, pill groups, popovers, and toolbar shells
      with design primitives or patterns.
- [x] Split any primitive or pattern file before it exceeds reviewable size.

Deletion tasks:

- [x] Delete `src/ui/components/ui`.
- [x] Delete feature-local button, tab, popover, menu, and toolbar wrappers
      after design primitive replacement.
- [x] Delete CSS rules that style primitives from feature files.
- [x] Delete obsolete imports that only existed for shadcn compatibility.

Validation:

- [x] Design controls do not import feature/store/runtime code.
- [x] `src/ui/components/ui` is empty or deleted.
- [x] No shadcn compatibility wrapper tree remains.
- [x] Raw interactive HTML appears only inside design primitives or documented
      unavoidable host elements.
- [x] Typecheck and build pass.

## Phase 3 - ChatPort Adapter

Implementation tasks:

- [x] Route chat, provider, profile, scaffold, session chrome, and layout reads
      through ports.
- [x] Remove raw bridge imports from chat feature code.
- [x] Delete the old workspace provider compatibility layer.
- [x] Tighten the public `ChatPort` contract so feature components cannot reach
      session-runtime internals.
- [x] Add a small mocked `ChatPort` fixture for UI-only verification.

Deletion tasks:

- [x] Delete direct `src/lib/ipc.ts` imports from feature components.
- [x] Delete chat feature reads of runtime-private session state.
- [x] Delete duplicated adapter props once `ChatPort` owns the contract.
- [x] Delete bridge-shaped types leaking into renderer feature code.

Validation:

- [x] Real chat renders through `ChatPort`.
- [x] Model selection and cancellation are still wired.
- [x] Mocked chat can render without starting the runtime.
- [x] No feature component imports `src/lib/ipc.ts`.

## Phase 4 - Session Store

Implementation tasks:

- [x] Move stream buffers, live response segment logic, tool hydration,
      PACT stream rows, scaffold queues, and reset logic out of the provider file.
- [x] Remove old `workspace/*` source layer.
- [x] Keep visible live rows as UI truth until historical validation is needed.
- [x] Attach committed PACT ids to completed rows without using PACT head as
      live display truth.
- [x] Stop transient stream content from being written into sqlite display
      cache.
- [x] Add background-session stream verification.
- [x] Make hot token/reasoning/thought stream buffers session-keyed instead of
      process-global.
- [x] Make live response segment rows session-keyed instead of process-global.
- [x] Make live tool rows session-keyed for canonical and raw tool event paths.

Deletion tasks:

- [x] Delete pact-head-driven live row replacement from the active display path.
- [x] Delete sqlite writes for transient token text.
- [x] Delete session-global stream state that prevents background streaming.
- [x] Delete store code that mutates visible rows during historical validation.

Validation:

- [x] Two sessions stream independently.
- [x] Switching sessions preserves row order.
- [x] Tool rows do not disappear during or after hydration.
- [x] Hard cancel clears only uncommitted live rows.

Validation note:

- 2026-06-01: Vite-only browser validation loads the shell and dev session
  lists, but it does not provide the Electron bridge needed to hydrate or run
  historical sessions. Keep these boxes open until validated against a
  bridge-backed runtime.
- 2026-06-01: Electron bridge validation with the prompt `can you go to
  egregore v2 and let me know what you think` confirmed streamed tool rows
  remain visible while running and rehydrate after reload from persisted session
  events. The frontend now remembers the active session id, so reload no longer
  falls back to an older backend-current session when the UI has a newer active
  chat.
- 2026-06-01: Per-session live response/tool caches are wired for foreground
  and background event paths. Static gates pass; the remaining independent
  two-session streaming boxes still require bridge-backed runtime validation.
- 2026-06-01: Electron bridge validation opened session
  `1779a4367dea415384a8d4b9d16010d7`, streamed an `A-STREAM` turn, then
  opened session `87884d27f91e49be9455c9f520808904`, streamed a `B-STREAM`
  turn, switched back to A, and switched back to B. Each session showed only
  its own transcript, and each prompt appeared before its assistant response.
- 2026-06-01: Hard-cancel validation remains open. A shell cancel probe
  returned `stopped: true`, but the event log still resolved the turn as
  `turn_complete`, so this gate needs a backend/runtime cancellation fix or a
  stronger discard-path validation before it can be checked off.
- 2026-06-01: Fixed bridge current-session synchronization across loaded
  shards. `_bind_current_runtime()` now updates each shard's copied
  `_current_session_id`, so `new_session`, `send_message`, `stop_send`, and
  `list_sessions` agree on the visible session. Electron validation minted
  `548e452d95d8442db3f0106d2bbeb7eb` and confirmed it matched
  `list_sessions.current_session_id` plus the row marked `is_current`.
- 2026-06-01: Re-ran hard-cancel on the synchronized path. The gate remains
  open because the probe still emitted `runtime_state.reason=turn_complete`
  with an empty assistant message, while `stop_send` reported a different
  active task id than the started task. Next fix should target cancellation
  lane ownership and empty terminal assistant rows.
- 2026-06-01: Fixed cancellation lane ownership. Lens now keeps the UI wrapper
  task id separate from the Egregore runner's inner active task id and cancels
  both layers while reporting the Lens turn id to the frontend. Electron
  validation minted session `42f8a986a7ab4b2193380b43df43052e`, started task
  `3646e02ebf4645f88d04009b2f62999c`, stopped the same task id, and persisted
  only `user_message -> runtime_state(send_started) -> runtime_state(stopped)`
  for the cancelled turn. No empty assistant row was committed.

## Phase 5 - Chat Feature

Implementation tasks:

- [x] Keep `CodexChatHistory` as the single retained chat surface.
- [x] Remove duplicate chat render modes and simulator UI.
- [x] Split `CodexChatHistory` into row virtualization, row components,
      transcript chrome, and scroll management modules.
- [x] Keep tool groups virtualized and collapsed by default until complete.
- [x] Render streaming rows by stable chunk/node ids instead of text matching.
- [x] Remove pre-architecture UI hacks for hidden/disappearing tool/thought
      rows.

Deletion tasks:

- [x] Delete any alternate transcript renderer not backed by `CodexChatHistory`.
- [x] Delete text-matching dedupe paths after stable row ids are active.
- [x] Delete hidden spacer rows used to mask missing tool/thought chips.
- [x] Delete feature-local streaming smoothers once row buffering is centralized.

Validation:

- [x] No duplicate user rows.
- [x] No duplicate assistant text.
- [x] Tool chips remain stable across streaming, reload, and hydration.
- [x] Reasoning rows stream and hydrate as separate rows.

Validation note:

- 2026-06-01: Static gates and Vite shell smoke pass, but duplicate-row,
  tool-chip, and reasoning hydration checks require bridge-backed chat data.
  Do not mark these complete from the Vite-only shell.
- 2026-06-01: Electron bridge validation kept the validation prompt at a single
  visible user row before and after reload. The final assistant response stayed
  a single assistant row, and the tool summary rehydrated as its own grouped
  row. The validation profile did not emit a separate reasoning channel.
- 2026-06-01: Reasoning stream rows now keep live `response-segment:*` ids and
  commit one durable assistant reasoning row at turn completion, so sqlite event
  hydration can restore the same row without writing every token. Focused Python
  coverage validates displayable reasoning, opaque reasoning, and provider-id
  fallback refs.

## Phase 6 - Docked Workbench

Implementation tasks:

- [x] Add generic left/main/right/bottom workbench slots.
- [x] Route native and extension panes through pane contributions.
- [x] Move app pages/settings into main-slot panes.
- [x] Make left rail, right inspector, bottom dock, and main window fully
      contribution-driven.
- [x] Remove hardcoded extension pane/header rendering branches from workbench
      chrome and pane resolution.
- [x] Split giant chrome files into rail, header controls, profile controls,
      layout controls, and pane controls.
- [x] Centralize active-pane lookup in the workbench protocol so shell, rail,
      app-page, settings, and resolver code do not each inspect slot internals.
- [x] Derive AppHeader marketplace mode from active pane contribution metadata
      instead of the app-page compatibility store.
- [x] Delete the `app-page` pane kind and `AppPageProvider`; app-pane chrome
      now keys off typed pane contribution ids.
- [x] Move header and rail navigation off the app-page compatibility hook and
      onto generic `WindowPort` pane navigation.
- [x] Route pane activation lookup through shared pane-state helpers instead
      of docked-slot and extension-field checks.
- [x] Hide extension-specific rail surface data behind generic rail slot
      entries before it reaches the rail shell.
- [x] Move extension pane resolver registration out of workbench routing and
      into the extension host layer.

Deletion tasks:

- [x] Delete hardcoded pane registrations once contribution registration owns
      them.
- [x] Delete header/rail feature branching once pane metadata drives chrome.
- [x] Delete old route-only app page assumptions for panes.
- [x] Delete workbench code that knows extension-specific component names.

Validation:

- [x] Workbench root is the active shell renderer.
- [x] Any extension can contribute to left, main, right, bottom, or floating
      targets through one protocol.
- [x] Pane activation, close, float, and restore all route through `WindowPort`.

## Phase 7 - Floating Window Protocol

Implementation tasks:

- [x] Add floating window layer and frame primitives.
- [x] Define stable floating-window contribution protocol.
- [x] Add persistence for floating layout state.
- [x] Remove feature-owned floating window behavior.

Deletion tasks:

- [x] Delete feature-owned floating modals that should be panes.
- [x] Delete one-off focus and z-index state once the floating manager owns it.
- [x] Delete dock/float restore logic outside `WindowPort`.
- [x] Delete duplicated frame chrome from floating feature surfaces.

Validation:

- [x] Floating panes can open, focus, close, dock, and restore.
- [x] Floating windows survive session switch when configured to persist.
- [x] Extension floating panes use the same protocol as native panes.

## Phase 8 - Extension Host Migration

Implementation tasks:

- [x] Register bundled Action Board rail/detail panes through extension
      contribution paths.
- [x] Make all extension surfaces use the same contribution registry.
- [x] Remove extension-specific branching from workbench chrome.
- [x] Add typed extension UI capabilities for panes, commands, modals, toasts,
      chips, and dock items.
- [x] Move bundled extension UI imports off private extension stores and onto
      `ui/extensions/host`.

Deletion tasks:

- [x] Delete native-only extension branching in rail/header/right pane chrome.
- [x] Delete extension imports of private feature/store/runtime internals.
- [x] Delete duplicated extension registries after one host registry owns them.
- [x] Delete extension-local modal/toast/chip protocols after host capabilities
      exist.

Validation:

- [x] Native and extension panes resolve through the same registry.
- [x] Extension code cannot import private feature/store/runtime internals.
- [x] Extension unload removes its panes and commands cleanly.

## Phase 9 - Delete Legacy Paths

Implementation tasks:

- [x] Delete `src/ui/components/ui`.
- [x] Delete compatibility exports that only exist for old imports.
- [x] Delete stale docs that describe removed UI paths.
- [x] Split or delete giant UI islands:
  - [x] `MarketplacePage.tsx`
    - [x] Extract marketplace constants, navigation state, profile helpers,
          shared catalog widgets, overseer template helpers, and auxiliary form
          rows into `features/app-pages/marketplace/*`.
    - [x] Split agent/profile catalog and scaffolds marketplace list into
          focused modules.
    - [x] Split overseer runtime/profile editor and scaffold profile editor
          into focused modules.
    - [x] Replace remaining feature-local interactive controls with design
          primitives or documented host elements.
    - [x] Extract marketplace navigation/history dispatch into
          `marketplace/navigation.ts`.
    - [x] Extract scaffold/profile filter selectors into
          `marketplace/selectors.ts`.
    - [x] Extract remaining page-shell state/actions into
          focused marketplace owner modules before marking the island complete.
  - [x] `SettingsPage.tsx`
    - [x] Extract the route shell so `SettingsPage.tsx` only owns settings
          navigation and panel selection.
    - [x] Extract appearance, archived chats, context explorer, and
          experimental panels into `features/app-pages/settings/*`.
    - [x] Extract reusable setting rows and icon actions into
          `settings/controls.tsx`.
    - [x] Extract agent profile constants, utilities, provider/model rows,
          profile preset select, and delete dialog into `settings/profile/*`.
    - [x] Extract agent runtime and used-by-agents sections into
          `settings/profile/*`.
    - [x] Extract profile basics and auxiliary sections into
          `settings/profile/*`.
    - [x] Extract agent profile cache ownership and snapshot writes into
          `settings/profile/cache.ts`.
    - [x] Split `settings/AgentProfilePage.tsx` into state/actions,
          profile form sections, auxiliary sections, and profile utility modules.
    - [x] Replace remaining settings-local raw interactive controls with design
          primitives or documented host elements.
  - [x] `ContextExplorerSurface.tsx`
    - [x] Extract runtime variable and bus-message rows/renderers into
          `context-explorer/runtimeViews.tsx`.
    - [x] Extract debug panes, token timelines, and provider/overseer request
          cards into `context-explorer/debugViews.tsx`.
    - [x] Extract dashboard panels, transaction traces, and projection tables
          into `context-explorer/dashboardViews.tsx`.
    - [x] Convert the surface into a directory owner and extract header chrome
          plus tab chrome into `context-explorer/ContextExplorerSurface/*`.
    - [x] Split remaining surface state/actions into focused modules.
  - [x] `ContextExplorerSurface.helpers.tsx`
    - [x] Extract JSON tree renderer into `context-explorer/jsonTree.tsx`.
    - [x] Extract PACT XML tree renderer into `context-explorer/pactTree.tsx`.
    - [x] Extract Overseer lifecycle rendering, event keys, request
          collection, phase styling, and lifecycle text formatting into
          `context-explorer/overseerViews.tsx`.
    - [x] Extract request/PACT comparison message extraction and debug text
          formatting into `context-explorer/contextComparison.ts`.
    - [x] Extract PACT XML formatting, node summaries, and display ordering
          into `context-explorer/analysis/pactFormatting.ts`.
    - [x] Split request token accounting into
          `context-explorer/analysis/tokenAccounting.ts`.
  - [x] `ProjectsRail.tsx`
    - [x] Extract rail constants, icon/color metadata, folder picking, pinned
          sessions, session/project tree helpers, and relative time formatting
          into focused project rail modules.
    - [x] Extract create-project modal and static top navigation groups out of
          the rail shell.
    - [x] Extract project/session section renderers so the rail shell only
          orchestrates data, contribution routing, and actions.
    - [x] Move shared project rail chrome and static nav controls to design
          primitives.
    - [x] Move project-group disclosure and project action controls to design
          primitives.
    - [x] Replace remaining project/session row-local controls with design
          primitives or documented host elements.
    - [x] Replace create-project modal form controls with design primitives or
          documented host elements.
    - [x] Extract active rail contribution resolution into
          `projects/projectRailSlots.tsx`.
    - [x] Move the extracted extension rail state behind a fully generic
          rail-slot protocol.
    - [x] Extract rail state/data/actions into
          `projects/rail/useProjectsRailModel.ts` so the rail shell only
          composes chrome and contribution surfaces.
    - [x] Split rail session/project loading and optimistic session updates
          into `projects/rail/useProjectRailData.ts`.
  - [x] `AppHeader.tsx`
  - [x] `CodexChatHistory.tsx`
  - [x] `ToolCallRow.tsx`
  - [x] `ActionBoardSurface.tsx`
    - [x] Extract action item types, labels, draft defaults,
          normalization, filtering, grouping, route parsing, and capture parsing
          into `action-board/actionBoardModel.ts`.
    - [x] Extract local persistence, selected-action routing, assistant
          session storage, and detail reveal/hide routing into
          `action-board/actionBoardStore.ts`.
    - [x] Extract Action Board assistant profile setup, turn waiting,
          fallback capture, JSON parsing, and history display helpers into
          `action-board/actionBoardAssistant.ts`.
    - [x] Extract list, kanban, calendar, assistant bar, and detail editor UI
          into focused modules.
    - [x] Move persisted Action Board state behind a real extension host store
          before treating it as model-visible or workflow-driving.
- [x] Add a final architecture gate for obsolete imports and raw bridge leakage
      via `npm run check:ui-architecture`.

Deletion tasks:

- [x] Remove shadcn compatibility wrapper tree.
- [x] Remove remaining compatibility exports after imports are migrated.
- [x] Remove stale docs that tell future work to use deleted paths.
- [x] Remove legacy feature-owned behavior after each large island is split.
- [x] Remove obsolete CSS classes that are not token-driven or feature-scoped.

Validation:

- [x] `src/ui/components/ui` does not exist.
- [x] Directory direct-child gate passes.
- [x] Typecheck passes.
- [x] Production build passes.
- [x] Validation prompt streams with stable chat/tool/reasoning rows.

Validation note:

- 2026-06-01: Real Electron bridge validation with profile `DS Pro Streaming`
  and prompt `can you go to egregore v2 and let me know what you think` minted
  session `91e77d05d14f42559dd921727df182b9` and task
  `9d53bee470f1467daf20c789b10801ad`. The turn produced one user event and
  36 persisted tool events, but no `turn_complete`, assistant row, or reasoning
  row within the 180 second probe window. The task was stopped cleanly. Keep
  this gate open until that prompt completes or a bounded validation profile
  proves stable chat/tool/reasoning rows end to end.
- 2026-06-01: Added DirectAgent stream idle and turn timeouts so an active
  provider stream cannot keep the UI in a non-terminal state forever. Re-ran the
  same prompt through Electron with profile `DS Pro Streaming` and session
  `71abd509da954fcfac45af12b447c9da`; task
  `38938709c29548d6aed918fd8e923adc` persisted one user row, 14 tool events,
  six durable reasoning rows, one final assistant row, and
  `runtime_state.reason=turn_complete`.
