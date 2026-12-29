# Development

This document covers the day-to-day development paths for Egregore Lens.

## Prerequisites

Lens is an Electron desktop app backed by a local Python host (`src-tauri/src-python/lens/`) and a React/Vite frontend (with an optional Tauri/Rust host). A working checkout needs:

- Node.js 20+ and npm for the React/Vite frontend and Electron host.
- Python 3.11+ and `uv` for the local Python environment (`.venv`).
- On Windows, either an installed Egregore Lens release (which provides the verified `resources/nexus`, `resources/python`, and `pactree` artifacts) or a sibling `../pactree-py` checkout.
- Rust and Cargo only when building the Tauri host (`npm run tauri:dev`).

The Python dependencies are declared in `src-tauri/pyproject.toml`; frontend dependencies are declared in `package.json`.

## Windows From Source

With Egregore Lens installed on Windows 11 (providing `resources/nexus`, `resources/python`, and `pactree`), plus Node.js 20+, Git, and `uv`:

```powershell
git clone -b nightly https://github.com/egregore-io/egregore-lens.git
cd egregore-lens
npm ci
node scripts/setup-dev.mjs --install-venv
npm run electron:dev
```

What `node scripts/setup-dev.mjs --install-venv` does:

- Verifies Node.js, the installed Lens `resources/nexus` runtime, and `pactree` + matched Python against `nexus-version-lock.json`.
- Obtains and hash-verifies the locked Nexus Python SDK (`sdk/python`) from a sibling `../egregore-nexus` checkout (fetching the locked commit automatically if the sibling is a shallow clone) or downloads it directly from `https://github.com/egregore-io/egregore-nexus` into `.cache/setup-dev/nexus-sdk.zip`.
- Creates `.venv` using the ABI-matched Python, copies verified `pactree*`, installs hash-verified Python dependencies, and stages `egregore.nexus` into `.venv\Lib\site-packages`.

To keep your development checkout's data and config completely separate from an installed Lens on the same machine, set `LENS_DATA_HOME` and `LENS_CONFIG_DIR` before `npm run electron:dev`:

```powershell
$env:LENS_DATA_HOME = "$PWD\.dev-data"
$env:LENS_CONFIG_DIR = "$PWD\.dev-config"
npm run electron:dev
```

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

## Nexus Lens Bridge

The Rust Nexus storage/live bridge lives in `plugins/nexus-lens/` as a standalone Cargo crate (separate from the renderer and Python host). To build, lint, and test it from source on Linux or Windows (PowerShell), install Rust 1.93+ and run `cargo clippy --locked --all-targets -- -D warnings`, `cargo test --locked`, and `cargo build --release --locked` inside `plugins/nexus-lens/`; the binary is written to `plugins/nexus-lens/target/release/nexus-lens` on Linux or `plugins\nexus-lens\target\release\nexus-lens.exe` on Windows. On Linux x64, to package the built binary for an isolated `NEXUS_HOME`, run `scripts/build-and-package-linux` (or `scripts/package-linux dist target/release/nexus-lens`) from `plugins/nexus-lens/`, which substitutes the binary SHA-256 into `nexus-plugin.json` inside `nexus-lens-0.2.2-linux-x64.tar.gz` alongside its `.sha256` file, and install following `plugins/nexus-lens/scripts/INSTALL.md` with separate `LENS_DATA_HOME` and `LENS_CONFIG_DIR`; on Windows only build and test are documented here until a Windows packaging script is added.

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

`LENS_DATA_HOME=./data/sandbox` moves the Lens data root: the paths above, plugin storage and the plugin-interop database. When the Lens runtime declares its appspace before anything imports Egregore, and no `EGREGORE_*` root variable is already set, Egregore's config, data, state (including `egregore-debug.log`), event and session roots follow it too. It does not move the theme config or the Nexus client config (`~/.config/egregore-lens` unless `LENS_CONFIG_DIR` is set), the Nexus home (`~/.nexus` unless `NEXUS_HOME` is set), Egregore's model catalog cache (`~/.cache/egregore`), Egregore's state when Egregore is imported before Lens (`~/.local/state/egregore`), or the repository `.env`. It is a data-root override for trying migrations or profile/session behavior by hand, not full profile isolation, and not a way to isolate Python tests: run those through `scripts/test-python` (see [Python Tests](#python-tests)).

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

- Confirm `.venv` was created and has `egregore.nexus` staged (`node scripts/setup-dev.mjs --install-venv`), and that `VIRTUAL_ENV` is set when using Tauri dev.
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
scripts/test-python src-tauri/src-python/lens/tests
```

Run the smallest relevant check first when changing a narrow area, then run broader checks before merging runtime or schema changes.

### Python Tests

Run Python tests only through `scripts/test-python`. It takes ordinary pytest arguments and works from any directory; relative test paths resolve against your current directory as usual:

```bash
scripts/test-python src-tauri/src-python/lens/runtime/tests -q
cd src-tauri/src-python && ../../scripts/test-python lens/domains/sessions/tests -k continue
/path/to/checkout/scripts/test-python -m "not loopback" /path/to/checkout/plugins/lens.nexus
```

Why: importing Lens or Egregore writes to your real data and log directories at import time (Egregore truncates `egregore-debug.log`; the Lens runtime host attaches `logs/lens.log`), and tests that boot services seed profiles and open databases. A pytest fixture runs too late to redirect that, so the launcher isolates the whole process before Python starts:

- **Sandbox.** A private directory, `mktemp -d "${TMPDIR:-/tmp}/lens-pytest.XXXXXXXX"`, holds `HOME`, `TMPDIR`, pytest's `--basetemp` and every Lens, XDG, Egregore and Nexus root, including `EGREGORE_DEBUG_LOG`. The environment is built from scratch (`env -i`); nothing from your shell is passed through except `TERM`.
- **No IP networking.** Tests run in a new user and network namespace (`unshare --user --net --map-current-user`) whose only interface, `lo`, is down and which has no route in any table; the guard checks both (see below), and a connection to an outside address fails (measured: connecting to 1.1.1.1 gives `ENETUNREACH`). Tests that open sockets on 127.0.0.1 or need a running Nexus gateway therefore fail here; the ones that only need a local socket are marked `loopback` and run in loopback mode (below). This is IP isolation only: Unix sockets on the host filesystem are a different matter (see "What this is not"). Egregore's models catalog is the bundled models.dev snapshot (`LENS_TEST_MODELS_PATH` selects another file), validated as JSON inside the namespace before anything else runs: that check uses `python -I -S -B`, so no `site` and no `.pth` file executes first, and the snapshot is found by reading `.pth` path lines as text. The catalog URL points at a dead loopback port.
- **pytest's basetemp.** pytest deletes its basetemp before use, so the launcher owns it: it passes `--basetemp <sandbox>/p` ahead of your arguments (outranking any config `addopts`, `-o addopts=` or `PYTEST_ADDOPTS`, which is dropped anyway), refuses a `--basetemp` of yours in either form, and loads a copy of the guard as a pytest plugin that refuses the run (status 4), before any fixture, if anything still moved the effective basetemp out of the sandbox (for example an `@file` argument or a conftest that sets it).
- **No `.env`.** `PYTHON_DOTENV_DISABLED=1`, so the repository `.env` is not loaded.
- **This worktree's source.** The `src-tauri/src-python` of the checkout the launcher lives in comes first on `sys.path`, ahead of the editable install (which points at the main checkout). Python runs with `-P`, so your current directory is not on `sys.path`, and the root `conftest.py` checks that the imported `lens` came from this tree.
- **Interpreter.** `LENS_TEST_PYTHON` (an absolute path to an executable), otherwise the main checkout's `.venv/bin/python`.

The launcher refuses with exit status 3, and starts nothing, when it cannot do all of this: a platform other than Linux, `unshare` missing, unprivileged user namespaces disabled, a namespace that turns out not to be new, a missing interpreter, or a missing or invalid catalog. There is no unisolated fallback. The test launcher supports only Linux with unprivileged user namespaces for now.

**Temporary files.** The sandbox is deleted when the launcher exits, whether the tests pass, fail or are interrupted with Ctrl-C, `TERM` or `HUP`. Nothing is kept by default, and the pytest cache is disabled (`-p no:cacheprovider`). The launcher prints the sandbox's exact path when it starts (`test-python: sandbox <path>`). Set `LENS_TEST_KEEP_SANDBOX=1` to keep the sandbox for inspection; delete that one directory yourself afterwards. A launcher killed with `SIGKILL` cannot clean up: remove only the directory it printed, and only after checking that no process still uses it (for example `lsof +D <path>` prints nothing). Do not remove other `lens-pytest.*` directories: they may belong to runs still in progress.

**Ordinary pytest refuses.** `pytest`, `python -m pytest` or `uv run pytest` anywhere in the repository (the root, `src-tauri`, `src-tauri/src-python`, a test directory or an absolute path) loads the root `conftest.py`. It exits with status 4 and prints the launcher command unless the process really is isolated: the sandbox is a private directory, every root resolves inside it, the network namespace is not the caller's, the catalog is valid, and `lens` resolves to this tree. For the network it reads every interface with its flags and every IPv4 and IPv6 route in every table from the kernel over rtnetlink, using only the Python standard library (no `ip`, no other tool): the default run needs `lo` as the only interface, down, and no route anywhere, whether or not IPv6 is enabled; anything it cannot read fails closed. The `[tool.pytest.ini_options]` table in the root `pyproject.toml` anchors pytest's rootdir at the repository root so that this conftest always loads, and registers the `loopback` marker; do not add pytest settings to `src-tauri/pyproject.toml`.

**Loopback mode.** Tests that need a working loopback interface, and nothing beyond it, are marked `@pytest.mark.loopback` and run only in their own gate:

```bash
scripts/test-python -m "not loopback" plugins/lens.nexus/lens_nexus_plugin/tests                           # default gate
LENS_TEST_NETWORK=loopback scripts/test-python -m loopback plugins/lens.nexus/lens_nexus_plugin/tests     # loopback gate
```

`LENS_TEST_NETWORK=loopback` is the only accepted value; leave the variable unset for the default run, which is unchanged. In loopback mode the launcher creates a fresh user and network namespace as its root (`unshare --user --net --map-root-user`), uses that root only to bring `lo` up, then drops through a nested user namespace whose only mapping is your numeric uid and gid onto that root (`unshare --user --map-user=<uid> --map-group=<gid>`), so the tests run as you, not as root. Before any Python interpreter starts it verifies and prints once, as `test-python: loopback namespace: ...`: every uid and gid field is yours; the four capability sets it checks, `CapInh`, `CapPrm`, `CapEff` and `CapAmb`, are empty (the bounding set `CapBnd` is not checked and stays full); the network namespace is not yours; `lo` is the only interface and is up; and every route in every table is loopback-local (`127.0.0.0/8` and `::1` on `lo`). Only then do the `-I -S -B` catalog check and pytest run, both in that same verified namespace and identity. The guard checks the network again from inside Python, over rtnetlink as in the default run but requiring `lo` up and only those loopback-local routes, and checks the ids and the same four capability sets from `/proc/self/status`. Over IP, only those loopback addresses are reachable (measured: connecting to 1.1.1.1 gives `ENETUNREACH`), and the tests cannot change the namespace's network (measured: taking `lo` down gives `EPERM`). Supplementary groups show as the overflow id 65534 in both modes, because they are not mapped. It refuses with status 3, with no fallback to the default mode or the host network, when `ip` is not on `PATH`, `unshare --map-root-user` fails, `lo` does not come up, the nested mapping fails, any capability or other uid or gid remains, or any extra interface or non-loopback route is present. Outside loopback mode, a run that would execute a test marked `loopback` fails with status 4 (deselect them with `-m "not loopback"`); in loopback mode unmarked tests run too, under every other sandbox rule.

**What this is not.** It guards against running the tests by accident. It is not a security sandbox: tests run as you and can still write anywhere you can, for example by absolute path. The network namespace isolates IP networking only. There is no mount namespace and the host filesystem is not hidden, so in both modes a Unix socket bound to a filesystem path outside the sandbox is reachable by that path, as far as its file permissions allow; abstract Unix sockets belong to a network namespace and are not reachable (measured by `test_unix_sockets_by_path_stay_reachable_and_abstract_ones_do_not`: the path socket accepted the connection, the abstract one gave `ECONNREFUSED`). The conftest check runs after pytest and any installed pytest plugins have started, so only the launcher protects against what they do at startup. These ways of running tests are outside the protection, not alternatives to it: `--noconftest`; `-c`, `--rootdir` or `--confcutdir` pointing elsewhere; `python -m unittest`; running a test file directly with `python`; and importing Lens or Egregore from a REPL or script.
