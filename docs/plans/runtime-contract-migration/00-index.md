# Lens Runtime Contract Migration Plan

Date: 2026-06-09
Status: implemented
Scope: frontend runtime boundary restructure; no Python or Rust command behavior changes required for the first pass.

Related guardrail plan:
[Lens Window Composition Contracts](../../../internal/plans/lens-window-composition-contracts/00-index.md)
extends this runtime boundary into workbench surfaces, rails, scaffold
associations, and feature render contracts. Its Phase 10 checks now prevent
feature surfaces from importing runtime implementations or calling the global
runtime getter directly.

## Goal

Move Lens from a scattered frontend backend API to one explicit runtime contract.

Current shape:

```text
stores/features
  -> src/transport/bridge/*.ts
    -> src/lib/ipc.ts
    -> src/lib/ipc/domain.ts
      -> invokeBackend(command, args)
      -> tauriListen(event, handler)
        -> Tauri pyInvoke / Electron bridge
```

Target shape:

```text
stores/features
  -> src/runtime/LensRuntimeContract.ts
    -> src/runtime/implementations/tauriPythonRuntime.ts
      -> src/runtime/transports/nativeBackend.ts
      -> src/runtime/transports/nativeEvents.ts
        -> Tauri pyInvoke / Electron bridge
```

The frontend should talk in product/runtime terms:

```ts
runtime.chat.sendMessage(...)
runtime.sessions.list(...)
runtime.scaffolds.invoke(...)
runtime.workspace.readFile(...)
runtime.events.onTurnComplete(...)
runtime.capabilities.supportsFloatingWindows
```

Raw command strings such as `send_message`, `list_sessions`, and `get_pact_stream`
should live only inside runtime implementation files.

## Why This Migration Exists

`src/lib/ipc.ts` is currently both low-level transport and high-level product API.
It owns backend detection, Tauri/Electron invoke, event listeners, domain command
wrappers, and many wire types.

`src/lib/ipc/domain.ts` adds another high-level command wrapper layer and more
domain types.

`src/transport/bridge/*.ts` looks like a bridge layer, but most files are just
re-export barrels over `@/lib/ipc`.

Several `src/ports/*` files import types from `src/transport/bridge/*`, so the
ports are still coupled to bridge implementation instead of stable domain types.

The runtime contract makes the boundary explicit:

- stores consume a runtime object,
- ports consume domain types,
- runtime implementations know command names,
- transport files know Tauri/Electron details,
- feature code asks capabilities instead of checking environment details.

## New Folder Structure

Create:

```text
src/runtime/
  LensRuntimeContract.ts
  LensRuntimeProvider.tsx
  index.ts
  implementations/
    tauriPythonRuntime.ts
    testRuntime.ts
  transports/
    nativeBackend.ts
    nativeEvents.ts
    nativeDesktop.ts
    devFallback.ts
  types/
    agents.ts
    chat.ts
    display.ts
    events.ts
    profiles.ts
    projects.ts
    providers.ts
    scaffolds.ts
    sessions.ts
    workspace.ts
    windows.ts
```

## Contract Shape

`src/runtime/LensRuntimeContract.ts`:

```ts
export type LensRuntimeKind =
  | "tauri-python"
  | "electron-python"
  | "remote"
  | "headless"
  | "replay"
  | "test";

export interface LensRuntimeInfo {
  kind: LensRuntimeKind;
  appVersion?: string;
  backendVersion?: string;
  egregoreVersion?: string;
}

export interface LensRuntimeCapabilities {
  supportsBackendBridge: boolean;
  supportsAgentExecution: boolean;
  supportsSessionPersistence: boolean;
  supportsScaffoldInvocation: boolean;
  supportsShellScaffold: boolean;
  supportsWorkspaceFiles: boolean;
  supportsExternalEditor: boolean;
  supportsFloatingWindows: boolean;
  supportsNativePaneWindows: boolean;
  supportsNativeWindowControls: boolean;
  supportsFolderPicker: boolean;
  supportsDisplayShapeIndex: boolean;
  supportsMcpServer: boolean;
  supportsRuntimeLogs: boolean;
}

export interface LensRuntimeContract {
  info: LensRuntimeInfo;
  capabilities: LensRuntimeCapabilities;
  agents: LensAgentsRuntime;
  chat: LensChatRuntime;
  sessions: LensSessionsRuntime;
  projects: LensProjectsRuntime;
  profiles: LensProfilesRuntime;
  providers: LensProvidersRuntime;
  scaffolds: LensScaffoldsRuntime;
  workspace: LensWorkspaceRuntime;
  display: LensDisplayRuntime;
  windows: LensWindowsRuntime;
  events: LensEventsRuntime;
}
```

Keep one top-level contract, but keep it domain-shaped inside. Do not create a
single flat interface with every method on it.

## Files To Move Or Split

Split transport-only pieces from `src/lib/ipc.ts`:

```text
src/lib/ipc.ts
  devJsonFallback                 -> src/runtime/transports/devFallback.ts
  withTimeout                     -> src/runtime/transports/nativeBackend.ts
  PROFILE_COMMAND_TIMEOUT_MS      -> src/runtime/transports/nativeBackend.ts
  hasBackendBridge                -> src/runtime/transports/nativeBackend.ts
  invokeBackend                   -> src/runtime/transports/nativeBackend.ts
  tauriListen                     -> src/runtime/transports/nativeEvents.ts
```

Move desktop runtime behavior from:

```text
src/stores/workbench/windows/nativeDesktop.ts
```

to:

```text
src/runtime/transports/nativeDesktop.ts
```

That file currently reaches directly into `window.lensElectron`, Tauri
`getCurrentWindow`, and Tauri `WebviewWindow`. Those are runtime implementation
details, not workbench store details.

Move wire/domain types from `src/lib/ipc.ts` and `src/lib/ipc/domain.ts` into
`src/runtime/types/*`.

Suggested type split:

```text
src/runtime/types/chat.ts
  SendMode
  StoredCallMode
  SendStartResult
  StopSendResult
  InjectPriority
  InjectMessageResult
  RestoredMessage
  TurnCompletePayload

src/runtime/types/events.ts
  RuntimeEventMeta
  LensChannel
  ToolEvent
  OverseerEvent
  ScaffoldStateChangedPayload

src/runtime/types/sessions.ts
  InitResult
  SessionMeta
  SessionListResult
  SessionDetailsResult
  SaveSessionResult
  RewindSnapshotMeta
  RewindSnapshotsResult
  ResolveRewindTargetResult
  RewindSessionOptions
  RewindSessionResult

src/runtime/types/projects.ts
  ProjectMeta
  ProjectListResult
  Project
  ProjectDetail
  ProjectResource
  ProjectResourceRelation
  ProjectRuntimeLink
  ProjectWorkLink
  ProjectTrustPolicy

src/runtime/types/profiles.ts
  ProfileMeta
  ProfileBundle
  ProfileBundleInput
  ActiveProfileResult
  ProfileListResult
  ProfileManagerSnapshotResult
  OverseerProfileMeta
  OverseerProfileBundle
  OverseerProfileBundleInput
  OverseerTemplateVariable
  OverseerTemplateVariablesResult

src/runtime/types/agents.ts
  AgentDirective
  AgentDefinition
  AgentDefinitionInput
  AgentMeta
  AgentListResult
  AgentResolvedRuntime
  AgentTestRunResult

src/runtime/types/scaffolds.ts
  ScaffoldField
  ScaffoldSchema
  ScaffoldSchemasResult
  ScaffoldConfigsResult
  ScaffoldProfileMeta
  ScaffoldProfileBundle
  ScaffoldProfileBundleInput
  ActiveScaffoldProfileResult
  ScaffoldProfileListResult
  ScaffoldStateMetadata
  ScaffoldStateResult
  ScaffoldStateRecord
  ScaffoldStatesResult
  InvokeScaffoldResult

src/runtime/types/display.ts
  ToolUiDebugDumpResult
  DisplayShapeRevisionResult re-export/import
  DisplayWindowResult re-export/import
  HydratePactViewportResult re-export/import
  RecordLayoutResult re-export/import

src/runtime/types/workspace.ts
  WorkspaceFileReadResult
  OpenExternalEditorResult

src/runtime/types/providers.ts
  ProviderListResult
  UsageBucket
  UsageExtra
  UsageResult

src/runtime/types/windows.ts
  NativeWindowCommand
  NativePaneWindowInput
```

If a type already belongs cleanly in `src/lib/types.ts` or
`src/lib/sessionEvents.ts`, keep it there and import it from runtime types
instead of duplicating it.

## Files To Touch First

Create these files first:

```text
src/runtime/LensRuntimeContract.ts
src/runtime/LensRuntimeProvider.tsx
src/runtime/index.ts
src/runtime/transports/nativeBackend.ts
src/runtime/transports/nativeEvents.ts
src/runtime/transports/devFallback.ts
src/runtime/transports/nativeDesktop.ts
src/runtime/implementations/tauriPythonRuntime.ts
src/runtime/implementations/testRuntime.ts
```

Then touch:

```text
src/app/App.tsx
```

Wrap the app with the runtime provider:

```tsx
<LensRuntimeProvider runtime={createTauriPythonRuntime()}>
  <WindowStoreProvider>
    <SessionStoreProvider>
      {nativePaneWindow ? <NativePaneWindow /> : <WorkbenchShell />}
    </SessionStoreProvider>
  </WindowStoreProvider>
</LensRuntimeProvider>
```

Keep the `tiling-smoke` path backend-free. It can use `createTestRuntime()` if
the harness ever needs runtime access.

`src/runtime/LensRuntimeProvider.tsx` should expose both hook and non-hook APIs:

```ts
export function useLensRuntime(): LensRuntimeContract;
export function getLensRuntime(): LensRuntimeContract;
export function installLensRuntime(runtime: LensRuntimeContract): void;
```

The non-hook getter is needed because extension helpers such as
`src/ui/extensions/action-board/actionBoardAssistant.ts` are not pure React
hook consumers.

## Runtime Implementation Mapping

`src/runtime/implementations/tauriPythonRuntime.ts` should be the only public
frontend file that maps product methods to backend command names.

Examples:

```ts
sessions.list = () =>
  invokeBackend<SessionListResult>("list_sessions", {});

sessions.load = (input) =>
  invokeBackend<InitResult>("load_session", input);

chat.sendMessage = (input) =>
  invokeBackend<SendStartResult>("send_message", input);

chat.continueSession = (input) =>
  invokeBackend<SendStartResult>("continue_session", input);

chat.stop = (input) =>
  invokeBackend<StopSendResult>("stop_send", input);

workspace.readFile = (input) =>
  hasBackendBridge()
    ? invokeBackend<WorkspaceFileReadResult>("read_workspace_file", input)
    : devWorkspaceFileFallback(input);

events.onTurnComplete = (handler) =>
  listenBackend<TurnCompletePayload>("turn_complete", handler);
```

Capability defaults for current Tauri/Electron runtime:

```ts
capabilities: {
  supportsBackendBridge: hasBackendBridge(),
  supportsAgentExecution: hasBackendBridge(),
  supportsSessionPersistence: hasBackendBridge(),
  supportsScaffoldInvocation: hasBackendBridge(),
  supportsShellScaffold: hasBackendBridge(),
  supportsWorkspaceFiles: true,
  supportsExternalEditor: hasBackendBridge(),
  supportsFloatingWindows: true,
  supportsNativePaneWindows: isTauriRuntime() || hasElectronBridge(),
  supportsNativeWindowControls: isTauriRuntime() || hasElectronBridge(),
  supportsFolderPicker: hasElectronBridge(),
  supportsDisplayShapeIndex: hasBackendBridge(),
  supportsMcpServer: hasBackendBridge(),
  supportsRuntimeLogs: hasBackendBridge(),
}
```

Keep the exact values conservative. If a feature only works through the Python
backend, tie it to `supportsBackendBridge`.

## Port Type Cleanup

Update ports so they do not import from `src/transport/bridge/*`.

Touch:

```text
src/ports/agents/AgentPort.ts
src/ports/explorer/ExplorerPort.ts
src/ports/profiles/ProfileManagerPort.ts
src/ports/profiles/ProfilePort.ts
src/ports/profiles/ProviderPort.ts
src/ports/sessions/SessionArchivePort.ts
src/ports/sessions/SessionChromePort.ts
```

Replace imports from bridge files with imports from `src/runtime/types/*`.

Example:

```ts
// before
import type { AgentDefinition } from "@/transport/bridge/agentBridge";

// after
import type { AgentDefinition } from "@/runtime/types/agents";
```

This step is important because ports should describe product capabilities, not
transport implementation.

## Bridge Compatibility Plan

Keep these files as temporary compatibility shims:

```text
src/transport/bridge/agentBridge.ts
src/transport/bridge/chatBridge.ts
src/transport/bridge/displayShapeBridge.ts
src/transport/bridge/explorerBridge.ts
src/transport/bridge/extensionBridge.ts
src/transport/bridge/profileBridge.ts
src/transport/bridge/providerBridge.ts
src/transport/bridge/sessionBridge.ts
src/transport/bridge/sessionRuntimeBridge.ts
```

During transition, rewrite each file to call `getLensRuntime()` instead of
re-exporting from `@/lib/ipc`.

Example:

```ts
import { getLensRuntime } from "@/runtime";

export function listProviders() {
  return getLensRuntime().providers.list();
}
```

Delete these bridge files only after all imports from `@/transport/bridge/*`
are gone.

Recommended rewrite order:

1. `providerBridge.ts`
2. `agentBridge.ts`
3. `profileBridge.ts`
4. `explorerBridge.ts`
5. `displayShapeBridge.ts`
6. `sessionBridge.ts`
7. `sessionRuntimeBridge.ts`
8. `extensionBridge.ts`

`sessionRuntimeBridge.ts` must be late because it is used by session turn,
navigation, event subscription, scaffold state, display shape, and pact stream
code.

## Store Migration Order

### Batch 1 - Simple Port Adapters

Touch:

```text
src/stores/ai/agents/agentPortAdapter.ts
src/stores/ai/profileManager/profileManagerPortAdapter.ts
src/stores/ai/providers/providerPortAdapter.ts
src/stores/session/sessionArchive/sessionArchivePortAdapter.ts
src/stores/session/sessionChrome/sessionChromePortAdapter.ts
src/stores/workbench/explorer/explorerPortImpl.ts
src/stores/workbench/explorer/contextExplorerPortImpl.ts
src/stores/workbench/layout/layoutStatePortAdapter.ts
```

Pattern:

```ts
const runtime = useLensRuntime();

return useMemo(
  () => ({
    listAgents: runtime.agents.list,
    getAgent: runtime.agents.get,
  }),
  [runtime],
);
```

### Batch 2 - Window Runtime

Touch:

```text
src/stores/workbench/windows/windowStore.tsx
src/stores/workbench/windows/nativeDesktop.ts
```

Move native API calls into `runtime.windows`:

```ts
runtime.windows.pickFolderPath()
runtime.windows.runNativeWindowCommand(command)
runtime.windows.openNativePaneWindow(input)
```

After `windowStore.tsx` consumes `runtime.windows`, remove direct imports from
`./nativeDesktop`. Either delete `nativeDesktop.ts` or leave it as a deprecated
shim during the transition.

### Batch 3 - Session Runtime Provider

Touch:

```text
src/stores/session/sessions/runtime/SessionRuntimeProvider.tsx
src/stores/session/sessions/runtime/useSessionTurnActions.ts
src/stores/session/sessions/runtime/useSessionNavigationActions.ts
src/stores/session/sessions/runtime/useSessionNavigationRuntime.ts
src/stores/session/sessions/runtime/useSessionRuntimeEventSubscriptions.ts
src/stores/session/sessions/runtime/useActiveSessionSync.ts
src/stores/session/sessions/runtime/useBackgroundSessionEvents.ts
src/stores/session/sessions/runtime/useSessionChatStream.ts
src/stores/session/sessions/runtime/useSessionToolCalls.ts
src/stores/session/sessions/runtime/stream/sessionEventHandlers.ts
```

Recommended pattern:

1. Call `const runtime = useLensRuntime()` once inside `SessionRuntimeProvider`.
2. Pass `runtime` through the existing `deps` object.
3. Replace imports from `sessionRuntimeBridge` inside helper hooks one at a time.
4. Keep behavior identical.

For example, `useSessionTurnActions.ts` should stop importing:

```ts
continueSession as continueSessionIpc
initAgent
injectMessage
invokeScaffold as invokeScaffoldIpc
newSession
sendMessage
setSessionProject
stopSend
```

and instead use:

```ts
deps.runtime.chat.continueSession
deps.runtime.sessions.initAgent
deps.runtime.chat.injectMessage
deps.runtime.scaffolds.invoke
deps.runtime.sessions.new
deps.runtime.chat.sendMessage
deps.runtime.projects.setSessionProject
deps.runtime.chat.stop
```

### Batch 4 - Display Shape And PACT Stream

Touch:

```text
src/stores/session/sessions/displayShape/broker.ts
src/stores/session/sessions/displayShape/pactStreamRows.ts
src/stores/session/sessions/displayShape/useDisplayWindow.ts
```

Replace display bridge imports with:

```ts
runtime.display.indexShape(...)
runtime.display.getWindow(...)
runtime.display.hydratePactViewport(...)
runtime.display.recordLayoutMeasurements(...)
runtime.display.onShapeUpdated(...)
runtime.sessions.getPactStream(...)
```

### Batch 5 - Extensions

Touch:

```text
src/stores/extensions/extensionRuntime.ts
src/stores/extensions/index.ts
src/ui/extensions/host.ts
src/ui/extensions/action-board/actionBoardAssistant.ts
```

Replace `hasBackendBridge()` with capability checks:

```ts
runtime.capabilities.supportsAgentExecution
```

Replace extension bridge calls with runtime domains:

```ts
runtime.profiles.getActive()
runtime.sessions.getMessages(...)
runtime.projects.list()
runtime.events.onTurnComplete(...)
runtime.agents.save(...)
runtime.profiles.saveBundle(...)
runtime.chat.sendMessage(...)
runtime.agents.startTestRun(...)
```

Use `getLensRuntime()` for non-hook utility functions.

## Imports That Should Disappear

By the end, this should return no app consumers outside runtime compatibility
shims:

```bash
rg 'from "@/lib/ipc|from "@/transport/bridge|invokeBackend|tauriListen|hasBackendBridge' src
```

Allowed locations after cleanup:

```text
src/runtime/**
src/transport/bridge/**       # temporary only
```

Once bridge shims are deleted, only `src/runtime/**` should reference raw
backend transport.

## Cleanup Sequence

After store and extension migration:

1. Delete or deprecate `src/transport/bridge/*.ts`.
2. Move remaining types out of `src/lib/ipc.ts` and `src/lib/ipc/domain.ts`.
3. Delete `src/lib/ipc/domain.ts`.
4. Reduce `src/lib/ipc.ts` to a compatibility re-export or delete it.
5. Add an architecture guard script that fails if non-runtime files import
   `@/lib/ipc` or `@/transport/bridge`.

Suggested guard:

```text
scripts/check-runtime-boundary.mjs
```

Rules:

- `src/runtime/**` may import backend transport.
- `src/transport/bridge/**` is forbidden after final cleanup.
- `src/stores/**`, `src/ui/**`, and `src/ports/**` must not import `@/lib/ipc`.
- `src/ports/**` must not import `@/transport/bridge`.

Add it to `npm run check:ui-architecture` after the migration is complete.

## Phase Task Board

Use these phases as the implementation checklist. Each phase should leave the
app buildable and should avoid unrelated refactors.

### Phase 0 - Baseline Audit

Goal: capture the current boundary before changing it.

Tasks:

- Record current raw backend imports:
  ```bash
  rg 'from "@/lib/ipc|from "@/transport/bridge|invokeBackend|tauriListen|hasBackendBridge' src
  ```
- Record current runtime environment checks:
  ```bash
  rg 'lensElectron|__TAURI_INTERNALS__' src
  ```
- Confirm the current session runtime hot-path files that will need careful
  handling:
  ```text
  src/stores/session/sessions/runtime/SessionRuntimeProvider.tsx
  src/stores/session/sessions/runtime/useSessionTurnActions.ts
  src/stores/session/sessions/runtime/useSessionNavigationActions.ts
  src/stores/session/sessions/runtime/useSessionRuntimeEventSubscriptions.ts
  ```
- Run baseline validation:
  ```bash
  npm run build
  npm run test
  ```

Exit criteria:

- Current import list is known.
- Baseline failures, if any, are documented before migration begins.
- No source behavior has changed.

### Phase 1 - Runtime Skeleton

Goal: add the new runtime layer without moving consumers.

Tasks:

- Create:
  ```text
  src/runtime/LensRuntimeContract.ts
  src/runtime/LensRuntimeProvider.tsx
  src/runtime/index.ts
  src/runtime/implementations/tauriPythonRuntime.ts
  src/runtime/implementations/testRuntime.ts
  src/runtime/transports/nativeBackend.ts
  src/runtime/transports/nativeEvents.ts
  src/runtime/transports/devFallback.ts
  src/runtime/transports/nativeDesktop.ts
  ```
- Move or duplicate temporarily from `src/lib/ipc.ts` into transports:
  ```text
  devJsonFallback
  withTimeout
  PROFILE_COMMAND_TIMEOUT_MS
  hasBackendBridge
  invokeBackend
  tauriListen
  ```
- Move native desktop helpers from
  `src/stores/workbench/windows/nativeDesktop.ts` into
  `src/runtime/transports/nativeDesktop.ts`, but leave a compatibility shim in
  the old file.
- Implement `createTauriPythonRuntime()` by delegating to the existing command
  wrappers. Do not rewrite command behavior yet.
- Implement `createTestRuntime()` with deterministic no-op or mocked methods
  sufficient for backend-free UI harnesses.
- Wire `LensRuntimeProvider` into `src/app/App.tsx`.

Touched files:

```text
src/app/App.tsx
src/runtime/**
src/stores/workbench/windows/nativeDesktop.ts
```

Exit criteria:

- `useLensRuntime()` and `getLensRuntime()` are available.
- Existing `src/transport/bridge/*` files still work.
- No stores have been migrated yet.
- `npm run build` passes.

### Phase 2 - Runtime Type Boundary

Goal: separate stable domain types from transport barrels.

Tasks:

- Create type files:
  ```text
  src/runtime/types/agents.ts
  src/runtime/types/chat.ts
  src/runtime/types/display.ts
  src/runtime/types/events.ts
  src/runtime/types/profiles.ts
  src/runtime/types/projects.ts
  src/runtime/types/providers.ts
  src/runtime/types/scaffolds.ts
  src/runtime/types/sessions.ts
  src/runtime/types/workspace.ts
  src/runtime/types/windows.ts
  ```
- Move types from `src/lib/ipc.ts` and `src/lib/ipc/domain.ts` into the domain
  type files.
- Update ports so they import from runtime types instead of bridge barrels:
  ```text
  src/ports/agents/AgentPort.ts
  src/ports/explorer/ExplorerPort.ts
  src/ports/profiles/ProfileManagerPort.ts
  src/ports/profiles/ProfilePort.ts
  src/ports/profiles/ProviderPort.ts
  src/ports/sessions/SessionArchivePort.ts
  src/ports/sessions/SessionChromePort.ts
  ```

Exit criteria:

- `src/ports/**` no longer imports `@/transport/bridge`.
- No command behavior changed.
- `npm run build` passes.

### Phase 3 - Bridge Shims Over Runtime

Goal: make bridge barrels call the runtime instead of `@/lib/ipc`.

Tasks:

- Rewrite bridge files one at a time:
  ```text
  src/transport/bridge/providerBridge.ts
  src/transport/bridge/agentBridge.ts
  src/transport/bridge/profileBridge.ts
  src/transport/bridge/explorerBridge.ts
  src/transport/bridge/displayShapeBridge.ts
  src/transport/bridge/sessionBridge.ts
  src/transport/bridge/sessionRuntimeBridge.ts
  src/transport/bridge/extensionBridge.ts
  ```
- Each bridge function should call `getLensRuntime()` and dispatch into the
  appropriate domain:
  ```ts
  export function listProviders() {
    return getLensRuntime().providers.list();
  }
  ```
- Keep type exports pointed at `src/runtime/types/*`.

Exit criteria:

- `src/transport/bridge/*` no longer imports `@/lib/ipc`.
- Store imports can remain unchanged because the bridge compatibility layer
  still exists.
- `npm run build` passes.

### Phase 4 - Simple Store Consumers

Goal: move low-risk store adapters directly to `useLensRuntime()`.

Tasks:

- Update:
  ```text
  src/stores/ai/agents/agentPortAdapter.ts
  src/stores/ai/profileManager/profileManagerPortAdapter.ts
  src/stores/ai/providers/providerPortAdapter.ts
  src/stores/session/sessionArchive/sessionArchivePortAdapter.ts
  src/stores/session/sessionChrome/sessionChromePortAdapter.ts
  src/stores/workbench/explorer/explorerPortImpl.ts
  src/stores/workbench/explorer/contextExplorerPortImpl.ts
  src/stores/workbench/layout/layoutStatePortAdapter.ts
  ```
- Replace bridge imports with `const runtime = useLensRuntime()`.
- Keep return shapes for existing ports unchanged.

Exit criteria:

- The listed adapters no longer import `@/transport/bridge/*`.
- Product ports still expose the same methods.
- `npm run build` passes.

### Phase 5 - Window Runtime

Goal: make native desktop/window behavior part of the runtime contract.

Tasks:

- Update:
  ```text
  src/stores/workbench/windows/windowStore.tsx
  src/stores/workbench/windows/nativeDesktop.ts
  src/runtime/transports/nativeDesktop.ts
  ```
- Replace direct imports of `openNativePaneWindow`, `pickFolderPath`, and
  `runNativeWindowCommand` with `runtime.windows.*`.
- Replace environment assumptions with:
  ```ts
  runtime.capabilities.supportsNativePaneWindows
  runtime.capabilities.supportsNativeWindowControls
  runtime.capabilities.supportsFolderPicker
  ```

Exit criteria:

- `windowStore.tsx` consumes `runtime.windows`.
- Tauri/Electron window checks live in `src/runtime/transports/nativeDesktop.ts`.
- `npm run build` passes.

### Phase 6 - Session Runtime Hot Path

Goal: migrate chat/session execution without changing turn semantics.

Tasks:

- Update:
  ```text
  src/stores/session/sessions/runtime/SessionRuntimeProvider.tsx
  src/stores/session/sessions/runtime/useSessionTurnActions.ts
  src/stores/session/sessions/runtime/useSessionNavigationActions.ts
  src/stores/session/sessions/runtime/useSessionNavigationRuntime.ts
  src/stores/session/sessions/runtime/useSessionRuntimeEventSubscriptions.ts
  src/stores/session/sessions/runtime/useActiveSessionSync.ts
  src/stores/session/sessions/runtime/useBackgroundSessionEvents.ts
  src/stores/session/sessions/runtime/useSessionChatStream.ts
  src/stores/session/sessions/runtime/useSessionToolCalls.ts
  src/stores/session/sessions/runtime/stream/sessionEventHandlers.ts
  ```
- In `SessionRuntimeProvider`, call `useLensRuntime()` once and pass `runtime`
  through the existing deps object.
- Replace bridge imports inside helper hooks with `deps.runtime.*`.
- Preserve current behavior for:
  ```text
  send / stop / continue
  optimistic user messages
  token events
  tool events
  turn completion
  session hydration
  branch/fork navigation
  scaffold invocation
  queued agent context
  ```
- Do not combine this phase with cleanup or file deletion.

Exit criteria:

- Session hot-path files no longer import `@/transport/bridge/sessionRuntimeBridge`.
- Chat send, stop, continue, session load, and branch flows still work.
- `npm run build` passes.
- `npm run test` passes.
- `cd src-tauri && pytest src-python/lens/tests` passes or any existing
  unrelated failures are documented.

### Phase 7 - Display, PACT, And Scaffold State

Goal: migrate display projection and scaffold state consumers.

Tasks:

- Update:
  ```text
  src/stores/session/sessions/displayShape/broker.ts
  src/stores/session/sessions/displayShape/pactStreamRows.ts
  src/stores/session/sessions/displayShape/useDisplayWindow.ts
  src/stores/ai/scaffolds/scaffoldStateStore.tsx
  src/stores/ai/scaffolds/scaffoldPortAdapter.ts
  ```
- Replace display bridge calls with:
  ```ts
  runtime.display.indexShape(...)
  runtime.display.getWindow(...)
  runtime.display.hydratePactViewport(...)
  runtime.display.recordLayoutMeasurements(...)
  runtime.display.onShapeUpdated(...)
  runtime.sessions.getPactStream(...)
  runtime.scaffolds.getState(...)
  runtime.scaffolds.listStates(...)
  runtime.scaffolds.onStateChanged(...)
  ```

Exit criteria:

- Display/scaffold state files no longer import bridge barrels.
- Display shape indexing and PACT stream hydration still work.
- `npm run build` passes.

### Phase 8 - Extensions And Capability Checks

Goal: move extension helpers onto runtime domains and replace backend checks.

Tasks:

- Update:
  ```text
  src/stores/extensions/extensionRuntime.ts
  src/stores/extensions/index.ts
  src/ui/extensions/host.ts
  src/ui/extensions/action-board/actionBoardAssistant.ts
  ```
- Replace `hasBackendBridge()` with capability checks:
  ```ts
  runtime.capabilities.supportsAgentExecution
  runtime.capabilities.supportsBackendBridge
  ```
- Use `getLensRuntime()` for non-hook extension utilities.
- Keep local fallback behavior for action-board assistant when agent execution
  is unavailable.

Exit criteria:

- Extension code no longer imports `hasBackendBridge`.
- Action-board assistant keeps its local fallback.
- `npm run build` passes.

### Phase 9 - Remove Old Boundary

Goal: delete the compatibility layer and enforce the new boundary.

Tasks:

- Remove or deprecate:
  ```text
  src/transport/bridge/*.ts
  src/lib/ipc.ts
  src/lib/ipc/domain.ts
  ```
- Add:
  ```text
  scripts/check-runtime-boundary.mjs
  ```
- Wire the guard into `package.json` under `check:ui-architecture`.
- Update:
  ```text
  docs/architecture.md
  docs/runtime-model.md
  ```
- Run:
  ```bash
  rg 'from "@/lib/ipc|from "@/transport/bridge|invokeBackend|tauriListen|hasBackendBridge' src
  ```
  and verify remaining matches are only allowed runtime internals or test/debug
  exceptions.

Exit criteria:

- Raw backend command strings appear only in `src/runtime/implementations/*`.
- Tauri/Electron detection appears only in `src/runtime/transports/*`.
- `src/ports/**`, `src/stores/**`, and `src/ui/**` do not import `@/lib/ipc`
  or `@/transport/bridge`.
- `npm run build` passes.
- `npm run test` passes.
- `cd src-tauri && pytest src-python/lens/tests` passes or existing unrelated
  failures are documented.
- `graphify update .` has been run.

## Validation Gates

After each batch:

```bash
npm run build
npm run test
```

For backend-sensitive changes:

```bash
cd src-tauri
pytest src-python/lens/tests
```

After code changes:

```bash
graphify update .
```

Docs-only edits do not require `graphify update .`, but any TypeScript,
Python, or Rust implementation change should update the graph.

## Agent Task Checklist

This is the tick-off list for implementation agents. Mark items complete in this
file as they land.

### Phase 0 - Baseline Audit

- [ ] Run `rg 'from "@/lib/ipc|from "@/transport/bridge|invokeBackend|tauriListen|hasBackendBridge' src` and paste/save the result in the working notes or PR.
- [ ] Run `rg 'lensElectron|__TAURI_INTERNALS__' src` and paste/save the result in the working notes or PR.
- [ ] Run `npm run build` and record the baseline result.
- [ ] Run `npm run test` and record the baseline result.
- [ ] Note any existing failures before implementation starts.

### Phase 1 - Runtime Skeleton

- [x] Create `src/runtime/LensRuntimeContract.ts`.
- [x] Create `src/runtime/LensRuntimeProvider.tsx`.
- [x] Create `src/runtime/index.ts`.
- [x] Create `src/runtime/implementations/tauriPythonRuntime.ts`.
- [x] Create `src/runtime/implementations/testRuntime.ts`.
- [x] Create `src/runtime/transports/nativeBackend.ts`.
- [x] Create `src/runtime/transports/nativeEvents.ts`.
- [x] Create `src/runtime/transports/devFallback.ts`.
- [x] Create `src/runtime/transports/nativeDesktop.ts`.
- [x] Move or duplicate `devJsonFallback` into `src/runtime/transports/devFallback.ts`.
- [x] Move or duplicate `withTimeout` into `src/runtime/transports/nativeBackend.ts`.
- [x] Move or duplicate `PROFILE_COMMAND_TIMEOUT_MS` into `src/runtime/transports/nativeBackend.ts`.
- [x] Move or duplicate `hasBackendBridge` into `src/runtime/transports/nativeBackend.ts`.
- [x] Move or duplicate `invokeBackend` into `src/runtime/transports/nativeBackend.ts`.
- [x] Move or duplicate `tauriListen` into `src/runtime/transports/nativeEvents.ts`.
- [x] Move native window helpers from `src/stores/workbench/windows/nativeDesktop.ts` into `src/runtime/transports/nativeDesktop.ts`.
- [x] Leave `src/stores/workbench/windows/nativeDesktop.ts` as a compatibility shim.
- [x] Implement `createTauriPythonRuntime()` by delegating to existing IPC command wrappers.
- [x] Implement `createTestRuntime()` for backend-free UI harnesses.
- [x] Wrap `src/app/App.tsx` with `LensRuntimeProvider`.
- [x] Run `npm run build`.

### Phase 2 - Runtime Type Boundary

Note: the large exported type sets were moved by relocating the former IPC
modules under `src/runtime/implementations/*` and making `src/runtime/types/*`
barrels point at runtime-owned modules. No app code imports `src/lib/ipc*`.

- [x] Create `src/runtime/types/agents.ts`.
- [x] Create `src/runtime/types/chat.ts`.
- [x] Create `src/runtime/types/display.ts`.
- [x] Create `src/runtime/types/events.ts`.
- [x] Create `src/runtime/types/profiles.ts`.
- [x] Create `src/runtime/types/projects.ts`.
- [x] Create `src/runtime/types/providers.ts`.
- [x] Create `src/runtime/types/scaffolds.ts`.
- [x] Create `src/runtime/types/sessions.ts`.
- [x] Create `src/runtime/types/workspace.ts`.
- [x] Create `src/runtime/types/windows.ts`.
- [x] Move agent types from `src/lib/ipc/domain.ts` into `src/runtime/types/agents.ts`.
- [x] Move chat/turn types from `src/lib/ipc.ts` into `src/runtime/types/chat.ts`.
- [x] Move event types from `src/lib/ipc.ts` and `src/lib/ipc/domain.ts` into `src/runtime/types/events.ts`.
- [x] Move session types from `src/lib/ipc.ts` and `src/lib/ipc/domain.ts` into `src/runtime/types/sessions.ts`.
- [x] Move project types from `src/lib/ipc/domain.ts` into `src/runtime/types/projects.ts`.
- [x] Move profile types from `src/lib/ipc/domain.ts` into `src/runtime/types/profiles.ts`.
- [x] Move provider usage/catalog types into `src/runtime/types/providers.ts`.
- [x] Move scaffold types into `src/runtime/types/scaffolds.ts`.
- [x] Move workspace file/editor types into `src/runtime/types/workspace.ts`.
- [x] Move or re-export display shape types from `src/runtime/types/display.ts`.
- [x] Update `src/ports/agents/AgentPort.ts` to import runtime types.
- [x] Update `src/ports/explorer/ExplorerPort.ts` to import runtime types.
- [x] Update `src/ports/profiles/ProfileManagerPort.ts` to import runtime types.
- [x] Update `src/ports/profiles/ProfilePort.ts` to import runtime types.
- [x] Update `src/ports/profiles/ProviderPort.ts` to import runtime types.
- [x] Update `src/ports/sessions/SessionArchivePort.ts` to import runtime types.
- [x] Update `src/ports/sessions/SessionChromePort.ts` to import runtime types.
- [x] Run `rg 'from "@/transport/bridge' src/ports` and confirm no matches.
- [x] Run `npm run build`.

### Phase 3 - Bridge Shims Over Runtime

- [x] Rewrite `src/transport/bridge/providerBridge.ts` to call `getLensRuntime()`.
- [x] Rewrite `src/transport/bridge/agentBridge.ts` to call `getLensRuntime()`.
- [x] Rewrite `src/transport/bridge/profileBridge.ts` to call `getLensRuntime()`.
- [x] Rewrite `src/transport/bridge/explorerBridge.ts` to call `getLensRuntime()`.
- [x] Rewrite `src/transport/bridge/displayShapeBridge.ts` to call `getLensRuntime()`.
- [x] Rewrite `src/transport/bridge/sessionBridge.ts` to call `getLensRuntime()`.
- [x] Rewrite `src/transport/bridge/sessionRuntimeBridge.ts` to call `getLensRuntime()`.
- [x] Rewrite `src/transport/bridge/extensionBridge.ts` to call `getLensRuntime()`.
- [x] Point bridge type exports at `src/runtime/types/*`.
- [x] Run `rg 'from "@/lib/ipc' src/transport/bridge` and confirm no matches.
- [x] Run `npm run build`.

### Phase 4 - Simple Store Consumers

- [x] Update `src/stores/ai/agents/agentPortAdapter.ts` to use `useLensRuntime()`.
- [x] Update `src/stores/ai/profileManager/profileManagerPortAdapter.ts` to use `useLensRuntime()`.
- [x] Update `src/stores/ai/providers/providerPortAdapter.ts` to use `useLensRuntime()`.
- [x] Update `src/stores/session/sessionArchive/sessionArchivePortAdapter.ts` to use `useLensRuntime()`.
- [x] Update `src/stores/session/sessionChrome/sessionChromePortAdapter.ts` to use `useLensRuntime()`.
- [x] Update `src/stores/workbench/explorer/explorerPortImpl.ts` to use `useLensRuntime()`.
- [x] Update `src/stores/workbench/explorer/contextExplorerPortImpl.ts` to use `useLensRuntime()`.
- [x] Update `src/stores/workbench/layout/layoutStatePortAdapter.ts` to use `useLensRuntime()`.
- [x] Run `rg 'from "@/transport/bridge' src/stores/ai src/stores/session/sessionArchive src/stores/session/sessionChrome src/stores/workbench/explorer src/stores/workbench/layout` and confirm no matches.
- [x] Run `npm run build`.

### Phase 5 - Window Runtime

- [x] Update `src/stores/workbench/windows/windowStore.tsx` to use `runtime.windows`.
- [x] Replace direct `openNativePaneWindow` imports with `runtime.windows.openNativePaneWindow`.
- [x] Replace direct `pickFolderPath` imports with `runtime.windows.pickFolderPath`.
- [x] Replace direct `runNativeWindowCommand` imports with `runtime.windows.runNativeWindowCommand`.
- [x] Replace relevant window environment checks with runtime capability checks.
- [x] Run `rg 'lensElectron|__TAURI_INTERNALS__' src/stores/workbench/windows` and confirm matches are only in shims or removed.
- [x] Run `npm run build`.

### Phase 6 - Session Runtime Hot Path

- [x] Update `src/stores/session/sessions/runtime/SessionRuntimeProvider.tsx` to call `useLensRuntime()`.
- [x] Pass `runtime` through the existing `deps` object.
- [x] Update `src/stores/session/sessions/runtime/useSessionTurnActions.ts` to use `deps.runtime`.
- [x] Update `src/stores/session/sessions/runtime/useSessionNavigationActions.ts` to use `deps.runtime`.
- [x] Update `src/stores/session/sessions/runtime/useSessionNavigationRuntime.ts` to use `deps.runtime`.
- [x] Update `src/stores/session/sessions/runtime/useSessionRuntimeEventSubscriptions.ts` to use `deps.runtime`.
- [x] Update `src/stores/session/sessions/runtime/useActiveSessionSync.ts` to use `deps.runtime` or injected runtime functions.
- [x] Update `src/stores/session/sessions/runtime/useBackgroundSessionEvents.ts` to use `deps.runtime` or injected runtime functions. No runtime API calls required.
- [x] Update `src/stores/session/sessions/runtime/useSessionChatStream.ts` to use runtime types/functions where needed.
- [x] Update `src/stores/session/sessions/runtime/useSessionToolCalls.ts` to use runtime types/functions where needed. No runtime API calls required.
- [x] Update `src/stores/session/sessions/runtime/stream/sessionEventHandlers.ts` to use runtime session event APIs.
- [x] Run `rg 'sessionRuntimeBridge' src/stores/session/sessions/runtime` and confirm no matches.
- [x] Run the existing opencodego-focused bridge/agent/profile regression tests instead of ad hoc live-provider smoke tests. Result: `cd src-tauri && uv run pytest src-python/lens/tests/test_agent_event_bridge.py src-python/lens/tests/test_profile_projection.py src-python/lens/tests/test_usage_command.py src-python/lens/tests/test_send_retry.py src-python/lens/tests/test_mcp_profiles.py src-python/lens/tests/test_outbound_ai_counter.py src-python/lens/tests/test_electron_bridge.py src-python/lens/tests/test_direct_agent_state.py src-python/lens/tests/test_profile_manager.py` passed, 59 tests, 5 warnings.
- [x] Run `npm run build`.
- [x] Run `npm run test`.
- [x] Run `cd src-tauri && uv run pytest src-python/lens/tests`. Result: 162 passed, 5 warnings.

### Phase 7 - Display, PACT, And Scaffold State

- [x] Update `src/stores/session/sessions/displayShape/broker.ts` to use `runtime.display`.
- [x] Update `src/stores/session/sessions/displayShape/pactStreamRows.ts` to use `runtime.sessions.getPactStream`.
- [x] Update `src/stores/session/sessions/displayShape/useDisplayWindow.ts` to use `runtime.display`.
- [x] Update `src/stores/ai/scaffolds/scaffoldStateStore.tsx` to use `runtime.scaffolds`.
- [x] Update `src/stores/ai/scaffolds/scaffoldPortAdapter.ts` to use `runtime.scaffolds` where appropriate. No direct runtime API changes required; it delegates through `ScaffoldStateProvider`.
- [x] Run `rg 'displayShapeBridge|sessionRuntimeBridge' src/stores/session/sessions/displayShape src/stores/ai/scaffolds` and confirm no matches.
- [x] Run `npm run build`.

### Phase 8 - Extensions And Capability Checks

- [x] Update `src/stores/extensions/extensionRuntime.ts` to use runtime domains.
- [x] Update `src/stores/extensions/index.ts` exports to point at runtime-backed helpers.
- [x] Update `src/ui/extensions/host.ts` to use runtime-backed helpers.
- [x] Update `src/ui/extensions/action-board/actionBoardAssistant.ts` to use `getLensRuntime()`.
- [x] Replace `hasBackendBridge()` checks with `runtime.capabilities.supportsAgentExecution` or `runtime.capabilities.supportsBackendBridge`.
- [x] Preserve local fallback behavior for action-board assistant.
- [x] Run `rg 'hasBackendBridge' src/stores/extensions src/ui/extensions` and confirm no matches.
- [x] Run `npm run build`.

### Phase 9 - Remove Old Boundary

- [x] Delete or deprecate `src/transport/bridge/*.ts`.
- [x] Move any remaining exported types out of `src/lib/ipc.ts`.
- [x] Move any remaining exported types out of `src/lib/ipc/domain.ts`.
- [x] Delete `src/lib/ipc/domain.ts`.
- [x] Delete or reduce `src/lib/ipc.ts` to a compatibility re-export.
- [x] Add `scripts/check-runtime-boundary.mjs`.
- [x] Wire `scripts/check-runtime-boundary.mjs` into `package.json`.
- [x] Update `docs/architecture.md`.
- [x] Update `docs/runtime-model.md`.
- [x] Run `rg 'from "@/lib/ipc|from "@/transport/bridge|invokeBackend|tauriListen|hasBackendBridge' src` and confirm only allowed runtime internals remain.
- [x] Run `npm run build`.
- [x] Run `npm run test`.
- [x] Run `npm run smoke`. Result: 11 passed.
- [x] Run `cd src-tauri && uv run pytest src-python/lens/tests`. Result: 162 passed, 5 warnings.
- [x] Run `graphify update .`.

## Suggested Work Breakdown

### PR 1 - Contract Skeleton

Files:

```text
src/runtime/LensRuntimeContract.ts
src/runtime/LensRuntimeProvider.tsx
src/runtime/index.ts
src/runtime/transports/nativeBackend.ts
src/runtime/transports/nativeEvents.ts
src/runtime/transports/devFallback.ts
src/runtime/transports/nativeDesktop.ts
src/runtime/implementations/tauriPythonRuntime.ts
src/runtime/implementations/testRuntime.ts
src/app/App.tsx
```

Keep all old bridge files working.

### PR 2 - Type Boundary

Files:

```text
src/runtime/types/*.ts
src/ports/agents/AgentPort.ts
src/ports/explorer/ExplorerPort.ts
src/ports/profiles/ProfileManagerPort.ts
src/ports/profiles/ProfilePort.ts
src/ports/profiles/ProviderPort.ts
src/ports/sessions/SessionArchivePort.ts
src/ports/sessions/SessionChromePort.ts
```

No behavior changes. Only type import cleanup.

### PR 3 - Simple Store Adapters

Files:

```text
src/stores/ai/agents/agentPortAdapter.ts
src/stores/ai/profileManager/profileManagerPortAdapter.ts
src/stores/ai/providers/providerPortAdapter.ts
src/stores/session/sessionArchive/sessionArchivePortAdapter.ts
src/stores/session/sessionChrome/sessionChromePortAdapter.ts
src/stores/workbench/explorer/explorerPortImpl.ts
src/stores/workbench/explorer/contextExplorerPortImpl.ts
src/stores/workbench/layout/layoutStatePortAdapter.ts
```

### PR 4 - Window Runtime

Files:

```text
src/runtime/transports/nativeDesktop.ts
src/stores/workbench/windows/nativeDesktop.ts
src/stores/workbench/windows/windowStore.tsx
```

### PR 5 - Session Runtime Hot Path

Files:

```text
src/stores/session/sessions/runtime/SessionRuntimeProvider.tsx
src/stores/session/sessions/runtime/useSessionTurnActions.ts
src/stores/session/sessions/runtime/useSessionNavigationActions.ts
src/stores/session/sessions/runtime/useSessionNavigationRuntime.ts
src/stores/session/sessions/runtime/useSessionRuntimeEventSubscriptions.ts
src/stores/session/sessions/runtime/useActiveSessionSync.ts
src/stores/session/sessions/runtime/useBackgroundSessionEvents.ts
src/stores/session/sessions/runtime/useSessionChatStream.ts
src/stores/session/sessions/runtime/useSessionToolCalls.ts
src/stores/session/sessions/runtime/stream/sessionEventHandlers.ts
```

This is the risky PR. Keep it focused and do not combine it with cleanup.

### PR 6 - Display And Extensions

Files:

```text
src/stores/session/sessions/displayShape/broker.ts
src/stores/session/sessions/displayShape/pactStreamRows.ts
src/stores/session/sessions/displayShape/useDisplayWindow.ts
src/stores/extensions/extensionRuntime.ts
src/stores/extensions/index.ts
src/ui/extensions/host.ts
src/ui/extensions/action-board/actionBoardAssistant.ts
```

### PR 7 - Remove Old Boundary

Files:

```text
src/transport/bridge/*.ts
src/lib/ipc.ts
src/lib/ipc/domain.ts
scripts/check-runtime-boundary.mjs
package.json
docs/architecture.md
docs/runtime-model.md
```

Delete old bridge files only after all imports are gone.

## Non-Goals

- Do not rename backend Python commands in this migration.
- Do not change pytauri command registration in `src-tauri/src-python/lens`.
- Do not change Rust Tauri boot logic.
- Do not redesign session persistence, PACT projection, or scaffold semantics.
- Do not introduce remote runtime support yet. Only make the contract ready for
  it.

## Final Acceptance Criteria

- App code consumes `useLensRuntime()` or existing product ports.
- Raw backend command strings appear only in `src/runtime/implementations/*`.
- Tauri/Electron detection appears only in `src/runtime/transports/*`.
- `src/ports/*` imports runtime/domain types, not bridge barrels.
- `src/stores/*` no longer imports `@/lib/ipc`.
- `src/ui/*` no longer imports `hasBackendBridge`; it checks capabilities.
- `npm run build` passes.
- `npm run test` passes.
- `pytest src-python/lens/tests` passes for backend-sensitive batches.
- `graphify update .` has been run after implementation code changes.
