# Architecture

Egregore Lens is a desktop shell around the Egregore agent runtime. The frontend owns workspace presentation and local UI state; the backend owns agent sessions, scaffold instances, provider calls, persistence, and runtime event emission.

## Layers

```text
src/app/main.tsx
  App.tsx
    LensRuntimeProvider
    WindowStoreProvider
      SessionStoreProvider
        WorkbenchShell
          workbench protocol + feature surfaces
            src/runtime/LensRuntimeContract.ts
              src/runtime/implementations/tauriPythonRuntime.ts
                src/runtime/transports/*
                  Tauri/Electron invoke + event subscriptions
                  src-tauri/src/lib.rs + src-tauri/src/main.rs
                    pytauri Python module `lens`
                      lens.bridge command registry
                        bridge_parts/* command implementations
                          LensAgent / Egregore Agent
```

### React Frontend

The React app is under `src/app` and `src/ui`.

- `src/app/App.tsx` registers scaffold, chat dock, and bundled extension
  modules, installs `LensRuntimeProvider`, then mounts `WindowStoreProvider`,
  `SessionStoreProvider`, and `WorkbenchShell`.
- `src/ui/workbench/` owns the docked/floating pane protocol, pane resolution,
  routing helpers, layout frames, and chrome.
- `src/ui/features/` contains user-facing product surfaces such as chat,
  projects, explorer, context explorer, and app-page panes.
- `src/stores/` contains grouped frontend ports/adapters for sessions,
  workbench state, AI/provider state, and extensions.
- `src/ports/` contains the public frontend contracts consumed by features and
  workbench chrome.
- `src/ui/scaffolds/` contains React views for Egregore scaffolds plus the
  frontend scaffold registry.
- `src/runtime/` is the renderer runtime boundary. UI and stores consume
  `LensRuntimeContract` domains such as `runtime.chat`, `runtime.sessions`,
  `runtime.scaffolds`, and `runtime.events`; runtime implementations own raw
  backend command transport and capability flags.

The layout system is declarative. `src/ui/workbench/protocol` defines panes,
slots, default workbench state, and pane contributions.
`stores/workbench/windows` persists docked/floating pane state and owns native
desktop window affordances.

Windows, rails, surfaces, and extension contributions compose through explicit
contracts (`src/ui/workbench/contracts`, defined by the
[Window Composition Contracts plan](../internal/plans/lens-window-composition-contracts/00-index.md)).
The split is deliberate: the tiling layer in `protocol/tiling.ts` owns
*structure* (tile trees, region modes, focus, floating refs), while the
contract layer decides what a mounted thing may know, control, and associate
with. Two tenancy primitives are live on `SurfaceInstance` and declarable by
extensions today — `regionClaim` (`"shared"` joins a region's tab stack,
`"exclusive"` owns the region) and `companionOf` (a surface bound to an owner's
lifetime). A region's default-tenant contract names what fills an empty region,
replacing the hard-coded chat filler. Rendered surfaces and rails receive
`SurfaceContract` / `RailContract` values with scoped capabilities,
associations instead of scaffold bindings, and a stable `ChatContract` core for
chat-shaped surfaces and extension assistants. Layout state stays purely
structural and never carries feature, scaffold, or measurement state.

### Tauri And Rust

The Rust layer is deliberately small:

- `src-tauri/src/main.rs` chooses a Python environment, exports the in-memory extension module, and runs `python -m lens`.
- `src-tauri/src/lib.rs` exports pytauri bindings and the `shell_run` pyfunction.
- `shell_run` runs shell commands from Rust and returns `{ stdout, stderr, exit_code }`, which lets Egregore's shell scaffold keep child processes under the desktop process tree instead of an arbitrary Python subprocess tree.

This keeps product logic in Python and TypeScript while using Tauri for desktop hosting, packaging, permissions, and platform integration.

### Python Bridge

The Python bridge lives under `src-tauri/src-python/lens/`.

- `lens.__main__` calls `lens.main()`, which lazily imports `lens.bridge.main()`.
- `lens.bridge` configures app data paths, logging, event helpers, command registration, and the pytauri builder.
- `lens.commands.*` shards register command wrappers by area.
- `lens.bridge_parts.*` contains implementation shards for sessions, profiles, scaffolds, workspace, usage, and context explorer behavior.
- `lens.schemas` defines Pydantic wire schemas used by the bridge and frontend IPC types.
- `lens.runtime_registry` maps `session_id` to a process-local `SessionRuntime` handle.
- `lens.agent_wrapper.LensAgent` wraps `egregore.Agent` and normalizes Lens-specific provider, scaffold, snapshot, send, and persistence behavior.

### Egregore Runtime

Lens depends on Egregore via editable path dependencies in `src-tauri/pyproject.toml`:

```toml
egregore = { path = "../../egregore-v2", editable = true }
egregore-claude-code = { path = "../../egregore-v2/egregore/providers/claude-code", editable = true }
egregore-codex = { path = "../../egregore-v2/egregore/providers/codex", editable = true }
egregore-opencode = { path = "../../egregore-v2/egregore/providers/opencode", editable = true }
egregore-gemini-cli = { path = "../../egregore-v2/egregore/providers/gemini-cli", editable = true }
```

Egregore supplies the actual `Agent`, provider runtime, context tree, PACT components, scaffolds, session runner, profile support, tool calling, token counting, and persistence substrate. Lens adapts those primitives into a desktop workspace.

## Control Flow

### App Boot

1. Tauri starts the Rust binary.
2. Rust locates either the active dev virtualenv or bundled Python.
3. Rust exports `lens.ext_mod` and runs `python -m lens`.
4. Python registers pytauri commands and starts the Tauri app.
5. React loads, registers feature panes, scaffold panes, chat dock rows, and
   bundled extensions, then mounts `WorkbenchShell` through the store
   providers.
6. The frontend lists sessions/profiles/scaffolds/providers and initializes or hydrates the selected session.

### Starting Or Hydrating A Session

1. The frontend calls a session/profile command through a store port and the
   installed `LensRuntimeContract`.
2. The runtime implementation sends the backend command with the target
   `session_id` and profile bundle.
3. `RuntimeRegistry` returns the `SessionRuntime` handle for that session.
4. The bridge instantiates the session's scaffold set from `bridge_parts/scaffolds.py`.
5. `LensAgent` constructs an Egregore `Agent` with provider, instructions, scaffolds, auxiliary profile refs, and stable history id.
6. The wrapper snapshots Egregore context for the frontend.
7. The backend returns `InitResult`/session data and emits session/profile change events when needed.

### Sending A Message

1. The frontend calls `runtime.chat.sendMessage()` with content, mode, and
   `session_id`.
2. The backend resolves the session runtime and rejects/continues based on that session's active task state.
3. A background asyncio task runs the Egregore turn so pytauri can keep serving commands.
4. Token, tool, snapshot, status, and turn-complete events are emitted with runtime ownership fields.
5. At turn completion, Lens autosaves the Egregore session, updates caches/metadata, emits `sessions_changed`, and may auto-generate a title.

### Mutating A Scaffold From The UI

1. The frontend calls `runtime.scaffolds.invoke()` with `session_id`,
   `scaffold_type`, operation, and params.
2. `LensAgent.invoke_scaffold()` finds the mounted Egregore scaffold by `type`.
3. The scaffold operation runs directly, bypassing a model turn.
4. The backend returns an updated snapshot.
5. The next model turn sees the updated scaffold because scaffolds render into Egregore context.

## Design Boundaries

- Lens is the product shell and persistence/navigation adapter; Egregore is the agent runtime.
- Frontend product code should depend on `src/runtime` domains or frontend
  ports, not `src/lib/ipc` or `src/transport/bridge`.
- Frontend session selection is UI state, not execution authority. Commands should route by `session_id`.
- Scaffolds are not frontend widgets only. They are Egregore context components with state, render output, and operations.
- Profiles are durable presets/snapshots that Lens projects into Egregore profile shapes.
- The Rust layer should remain thin unless platform ownership, packaging, or process control requires Rust.
