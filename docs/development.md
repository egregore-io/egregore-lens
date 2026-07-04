# Development

This document covers the day-to-day development paths for Egregore Lens.

## Prerequisites

Lens is a mixed TypeScript, Rust, and Python project. A working checkout needs:

- Node/npm for the React/Vite frontend.
- Rust and Cargo for the Tauri host.
- Python 3.11+ with a virtualenv for the pytauri bridge.
- The sibling `../egregore-v2` checkout, because `src-tauri/pyproject.toml` uses editable path dependencies.

The Python dependencies are declared in `src-tauri/pyproject.toml`; frontend dependencies are declared in `package.json`.

## Common Commands

From the repo root:

```bash
npm run dev             # Vite frontend only
npm run build           # Type-check and build frontend
npm run tauri:dev       # Tauri desktop app, via scripts/tauri-dev.mjs
npm run electron:dev    # Electron development host
npm run electron:start  # Start electron/main.cjs directly
```

Useful Tauri variants:

```bash
npm run tauri:dev:wayland
npm run tauri:dev:gpu
npm run tauri:dev:no-dmabuf
npm run tauri:dev:no-compositing
```

On Linux, the Rust entrypoint disables WebKitGTK DMA-BUF rendering by default unless `LENS_ENABLE_DMABUF_RENDERER` or `WEBKIT_DISABLE_DMABUF_RENDERER` is already set. The script variants provide quick ways to compare compositor behavior.

## Environment Variables

| Variable | Purpose |
| --- | --- |
| `VIRTUAL_ENV` | Required by Tauri dev mode so Rust can boot the active Python virtualenv. |
| `LENS_DATA_HOME` | Overrides the app data root for sessions, cache, profiles, and logs. Useful for parallel dev sandboxes. |
| `XDG_DATA_HOME` | Used as the base for `egregore-lens` data when `LENS_DATA_HOME` is unset. |
| `LENS_DEFAULT_CWD` | Initial cwd for fresh sessions; defaults to the user's home directory. |
| `LENS_ENABLE_DMABUF_RENDERER` | Opt back into WebKitGTK DMA-BUF rendering on Linux. |
| `WEBKIT_DISABLE_DMABUF_RENDERER` | Explicitly disable WebKitGTK DMA-BUF rendering. |

## Data And Logs

Default data root:

```text
~/.local/share/egregore-lens
```

Important paths:

```text
sessions/                          saved session directories
cache/ui-cache.sqlite3             projected UI cache
cache/session-events.sqlite3       durable event stream
cache/logs.sqlite3                 rebuildable parsed log index
logs/lens.log                      backend log file
profiles/                          Lens profile presets/current profile state
scaffold-profiles/                 Lens scaffold profile presets
```

Use `LENS_DATA_HOME=./data/sandbox` when testing migrations or profile/session behavior that should not touch your main app state.

### Agent-Facing Log Commands

The Logs panel, Electron bridge, Python command dispatch, and future MCP
frontends all use the same `logs.*` command surface. Do not add a second parser
or read log files directly from an agent tool; call the command surface so UI
and agents debug against the same SQLite projection.

Core commands:

```text
logs.sources          list enabled log sources and capability status
logs.ingest           ingest/repair a bounded source window
logs.search           regex search over raw lines
logs.semantic_search  semantic search over redacted chunks when available
logs.facets           list available source/level/component/time facets
logs.window           read context around a line
```

`logs.search` and `logs.semantic_search` both accept column filters:

```json
{
  "source": "all",
  "scope": "current_session",
  "session_id": "f9b5e3b6b20c4f0a94fae7bdcfa8e2a4",
  "pattern": "",
  "limit": 50,
  "filters": {
    "sources": ["session_pact"],
    "levels": ["ERROR"],
    "components": ["session.tool"],
    "time_from": "2026-06-30T00:00:00Z",
    "time_to": "2026-07-01T00:00:00Z"
  }
}
```

Agents should call `logs.facets` first when building a debugging query. Facets
return the source ids, levels, components, and min/max times available for the
chosen `scope`, `session_id`, and `source`.

## Editing The Runtime

### Frontend IPC Surface

- Add or update TypeScript wire types in `src/lib/ipc.ts`.
- Route state updates through the narrow store/port owner under `src/stores/*`
  and expose feature-facing contracts from `src/ports/*`.
- Keep event routing keyed by `session_id` and `task_id` instead of the visible tab.
- Use `invokeBackendWithDevFallback` for frontend runtime calls that intentionally
  have Vite/dev JSON fallbacks. Put the canonical backend wire in `command`, set
  `timeoutMs`/`label` there, and pass the `devJsonFallback` callback through
  `fallback`. Use `fallbackPolicy: "always"` only for dev-friendly list/event
  reads where fallback after a backend error is acceptable. Use the default
  `fallbackPolicy: "onlyWithoutBackend"` for profile/workspace paths where a
  real backend error must surface instead of being hidden by fixture JSON.

### Python Command Surface

- Add Pydantic request/response shapes in `src-tauri/src-python/lens/schemas.py`.
- Implement behavior in the appropriate `src-tauri/src-python/lens/bridge_parts/*.py` shard.
- Register command wrappers in `src-tauri/src-python/lens/commands/*.py`.
- Keep long-running work in background tasks so pytauri can continue serving IPC.

### CommandService Preflight

`CommandService` owns command-entry preflight. Any command wrapper that receives
`app_handle` attaches the frontend log bridge before invoking the domain method,
so buffered Python logs reach the renderer from the first command onward.

Do not import or call `install_frontend_log_handler(app_handle)` inside domain
commands. Compose new commands through `CommandService` + `@register_command`;
forking the preflight in individual services recreates the duplication that the
command wrapper is meant to prevent. The guard lives in
`src-tauri/src-python/lens/runtime/tests/test_command_registry.py`.

### Session Metadata Store

`SessionMetaStore` owns all production access to `sessions/<id>/meta.json`.
Use `lens.session_meta.SessionMetaStore` for path resolution, optional/strict
reads, writes, and read-modify-write updates. Do not hand-roll
`json.loads(meta_path.read_text())` or `meta_path.write_text(json.dumps(...))`
in domain, runtime, or projection code.

Pick the root that the caller already owns. If a test or module patches a
module-local `SESSIONS_ROOT`, construct `SessionMetaStore(SESSIONS_ROOT)` at the
call site so the test stays isolated. Use `read_optional`/`read_safe` for
best-effort UI projection paths, `read_strict` for resume paths that must fail
on missing or invalid metadata, and `update(..., touch_updated_at=True)` for
metadata overlays that must preserve unknown fields.

### JSON Document Store

`json_document_store` owns object-JSON sidecar reads/writes for project and
profile documents. Use `lens.json_document_store.read_object` and
`write_object` for files like dashboard layouts, plan comment sidecars, git
baseline refs, profile JSON, scaffold profile JSON, and Lens profile state.

Keep raw `json.loads(path.read_text())` and
`path.write_text(json.dumps(...))` out of object sidecar code. Use
`malformed_policy="default"` when a malformed file should behave like an empty
document, `malformed_policy="none"` when the caller should treat malformed data
as missing, and `malformed_policy="raise"` only for strict paths. Pass
formatting options to `write_object` when an existing file intentionally uses
compact JSON; otherwise use the default sorted, newline-terminated object JSON.

### Scaffolds

- Register Lens-known scaffolds in `src-tauri/src-python/lens/bridge_parts/scaffolds.py`.
- Add frontend views under `src/ui/scaffolds/` and register them from
  `src/ui/scaffolds/index.ts`.
- Prefer Egregore scaffold state and operations as the source of truth. UI actions should call `invoke_scaffold` and then render the returned snapshot.
- When exposing config, ensure constructor kwargs are valid or add a composer that converts UI-only fields into real scaffold settings.

### Profiles

- Agent/scaffold profile storage and application live mostly in `src-tauri/src-python/lens/bridge_parts/profiles.py`.
- Lens profile bundles are projected to Egregore profile dictionaries by `src-tauri/src-python/lens/profile_projection.py`.
- Applying a profile to a session should create/update that session's snapshot rather than mutating historical sessions indirectly.

## Debugging Checklist

### App Does Not Boot

- Confirm the Python virtualenv is active and `VIRTUAL_ENV` is set for Tauri dev.
- Confirm `../egregore-v2` exists relative to `src-tauri/pyproject.toml`.
- Check `~/.local/share/egregore-lens/logs/lens.log` or the `LENS_DATA_HOME` equivalent.
- If pytauri imports fail in tests, some modules intentionally install no-op stubs so pure unit tests can still run.

### Session Or Chat State Looks Wrong

- Verify every IPC call includes the intended `session_id`.
- Inspect runtime events for `session_id`, `task_id`, `sequence`, `kind`, and payload ownership.
- Check `cache/session-events.sqlite3` and `cache/ui-cache.sqlite3` under the data root.
- Remember `_current_session_id` is a compatibility/UI-selection adapter, not the execution authority.

### Scaffold State Looks Wrong

- Confirm the scaffold is mounted by the active session's scaffold profile.
- Confirm `bridge_parts/scaffolds.py` did not drop a config field because it is not accepted by the scaffold constructor.
- For shell cwd issues, check `LENS_DEFAULT_CWD`, the session's saved Egregore state store, and the shell scaffold state.
- For file-manager performance, inspect whether snapshots are requesting file tree expansion unnecessarily.

### Provider Or Model List Looks Wrong

- `list_providers` is sourced from Egregore's data manager and refreshes the LiteLLM catalog on first call.
- OAuth pseudo-providers are normalized inside `LensAgent` before reaching Egregore.
- Provider package availability depends on the editable dependencies in `src-tauri/pyproject.toml` staying installed.

## Tests And Validation

There is no single exhaustive validation command documented yet. Useful checks are:

```bash
npm run build
python -m unittest discover src-tauri/src-python/lens/tests
```

Run the smallest relevant check first when changing a narrow area, then run broader checks before merging runtime or schema changes.
