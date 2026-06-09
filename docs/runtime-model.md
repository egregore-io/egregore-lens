# Runtime Model

Lens is organized around sessions, profiles, scaffolds, and event routing. The important rule is that execution belongs to a session runtime, while the visible session in the frontend is only UI selection.

## Sessions

A Lens session is the durable unit of conversation and workspace state.

- Session metadata and Egregore session data live under `LENS_DATA_HOME/sessions/{session_id}`.
- `lens.runtime_registry.SessionRuntime` is the process-local handle for an active session.
- A runtime owns or delegates to the Egregore `SessionRunner` for active task, active turn, stopped task ids, hydration state, lock, and event sequence.
- `session_id` should be passed on runtime-affecting IPC commands such as send, stop, scaffold invoke, context fetch, and load.
- Background work remains attached to the session that started it, even if the user switches visible sessions.

The current bridge still contains compatibility globals such as `_current_session_id`; treat them as UI-selection adapters, not execution authority.

## Frontend Runtime Contract

The React frontend talks to backend/runtime behavior through
`src/runtime/LensRuntimeContract.ts`.

Runtime domains intentionally mirror product concepts:

```text
runtime.chat
runtime.sessions
runtime.scaffolds
runtime.workspace
runtime.display
runtime.events
runtime.windows
runtime.capabilities
```

Feature code and stores should ask runtime capabilities such as
`supportsAgentExecution`, `supportsNativePaneWindows`, and
`supportsFolderPicker` instead of checking Tauri, Electron, or Python bridge
globals directly.

The current Tauri/Electron implementation lives in
`src/runtime/implementations/tauriPythonRuntime.ts` and delegates transport to
`src/runtime/transports/*`. The legacy `src/lib/ipc*` and
`src/transport/bridge/*` frontend boundaries have been removed; new frontend
code should go through `src/runtime` domains or the existing port adapters.

## Profiles

Profiles are the durable presets Lens uses to construct Egregore agents.

Lens has three related profile surfaces:

- Agent profiles choose provider/model, call mode, instructions, agent settings, auxiliary refs, and a scaffold profile.
- Scaffold profiles choose mounted scaffolds, per-scaffold config, and scaffold instruction profile text.
- Auxiliary profiles come from Egregore's profile support and are referenced by agent profiles.

Projection helpers in `src-tauri/src-python/lens/profile_projection.py` convert Lens bundles into Egregore profile dictionaries. Saved profiles are presets; sessions keep their own applied profile snapshot so later edits to a preset do not unexpectedly rewrite existing conversations.

## Scaffolds

Egregore scaffolds are context components with persistent state, render output, and `@operation` methods. Lens mounts them into the agent and also renders matching UI surfaces.

Default registered scaffolds:

| Scaffold | Backend source | Lens role |
| --- | --- | --- |
| `shell` | `egregore.core.context_scaffolds.builtins.shell_scaffold.Shell` | Persistent terminal session, cwd, command history, viewport |
| `internal_notes` | `egregore.core.context_scaffolds.InternalNotesScaffold` | Durable model working memory |
| `file_manager` | `egregore.core.context_scaffolds.builtins.file_manager.FileManagerScaffold` | Active file context, read/edit/write diffs, linter hooks |
| `task_list` | `egregore.core.context_scaffolds.builtins.TaskList` | Multi-step task state |

`src-tauri/src-python/lens/bridge_parts/scaffolds.py` owns Lens's scaffold registry. It resolves classes lazily, merges registry defaults with profile config, filters unknown or stale constructor fields, and instantiates the selected scaffold list for each session.

Scaffold state moves in two directions:

```text
Model turn -> Egregore scaffold operation -> scaffold state -> render into next prompt + frontend snapshot
User UI    -> invoke_scaffold IPC          -> scaffold state -> frontend snapshot + next prompt
```

## Context And Snapshots

Egregore owns the prompt context tree and PACT component history. Lens serializes that state for the UI.

- `LensAgent.snapshot()` returns a frontend-friendly context snapshot.
- Chat rendering is rebuilt from Egregore provider/thread/session artifacts and Lens's UI event cache.
- Context explorer surfaces inspect serialized PACT/context artifacts rather than maintaining a separate source of truth.
- File tree expansion can be omitted from common snapshots (`include_file_tree=False`) to keep routine IPC light.

## Events

Long-running sends do not block pytauri IPC. `send_message` starts an asyncio task and returns a `task_id`. The frontend listens for events such as:

- `token`
- `tool_event`
- `tool_group`
- `snapshot`
- `turn_complete`
- `sessions_changed`
- `profiles_changed`
- `scaffold_profiles_changed`
- `overseer_profiles_changed`

Runtime events include ownership fields such as `session_id`, `task_id`, sequence, runtime id, actor role, kind, and payload. The frontend should route events by those fields rather than by whichever tab is visible at delivery time.

## Persistence And Data Locations

Lens follows the XDG app-data convention:

```text
$LENS_DATA_HOME                    explicit override, if set
$XDG_DATA_HOME/egregore-lens       otherwise, if XDG_DATA_HOME is set
~/.local/share/egregore-lens       default fallback
```

Important subpaths:

```text
sessions/                          saved Lens/Egregore sessions
cache/ui-cache.sqlite3             projected UI cache
cache/session-events.sqlite3       durable UI event stream
logs/lens.log                      rotating backend log file
```

Fresh sessions seed cwd from `LENS_DEFAULT_CWD`, falling back to the user's home directory. Once a session is used and saved, Egregore's state store carries cwd forward.

## Provider Runtime

Lens stores provider selections as strings such as `provider:model`. `LensAgent` splits and normalizes those into Egregore provider/model settings. It also supports OAuth-flavored pseudo-providers for CLI-backed auth flows:

- `anthropic-oauth:*` routes through Claude Code credentials.
- `codex-oauth:*` routes through Codex/ChatGPT credentials.
- `gemini-oauth:*` routes through Gemini CLI credentials.

Provider and model catalogs come from Egregore's data manager and are exposed to the UI through `list_providers`.
