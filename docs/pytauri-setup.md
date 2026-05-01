# Setting up pytauri — what actually works

This is a working log of every wall we hit getting the Lens dev environment running, and what fixed each one. Future-you (or a contributor) hits one of these errors, ctrl-F here.

---

## Rule zero: use the official template

Don't hand-roll `Cargo.toml`, `pyproject.toml`, `lib.rs`, or `tauri.conf.json` from blog-post fragments. The shape is fiddly enough that you will get it subtly wrong and the errors won't tell you what's actually misaligned. Bootstrap from:

```bash
uvx copier copy --defaults --trust https://github.com/pytauri/create-pytauri-app .
```

This produces the canonical layout. Lens did this, then swapped Vue → React, renamed package/crate identifiers, and ported the agent code in. That's the right order.

The template scaffolds:

- Top-level `Cargo.toml` (workspace) and `pyproject.toml` (uv workspace)
- `src-tauri/Cargo.toml` with `[lib]` + `[[bin]]` correctly set up
- `src-tauri/pyproject.toml` with the critical `[project.entry-points.pytauri]` entry
- `src-tauri/src/lib.rs` (`#[pymodule] ext_mod`) and `src-tauri/src/main.rs` (standalone bin)
- `src-tauri/tauri.conf.json` with `"features": ["pytauri/standalone"]`
- `src-tauri/src-python/<pkg>/__init__.py` and `__main__.py`

---

## System dependencies (Linux)

Tauri on Linux uses webkit/dbus/soup through the system, not vendored. Install before anything else:

```bash
sudo apt update
sudo apt install -y \
  libwebkit2gtk-4.1-dev \
  build-essential \
  curl wget file pkg-config \
  libxdo-dev \
  libssl-dev \
  libayatana-appindicator3-dev \
  librsvg2-dev \
  libdbus-1-dev \
  libsoup-3.0-dev
```

If `apt update` errors on an unrelated repo (e.g. a broken Docker source), `apt install` may still be blocked because of `&&` short-circuiting. Run `apt install` directly without chaining.

---

## Toolchain

```bash
# Rust (no sudo, installs to ~/.cargo)
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable --profile minimal

# uv (no sudo, installs to ~/.local/bin)
curl -LsSf https://astral.sh/uv/install.sh | sh

# tauri-cli — ALWAYS install with --locked, see the version-drift error below
cargo install tauri-cli --version "^2.0" --locked

# Node 20+ (already installed if you have nvm)
```

Then PATH (add to `~/.bashrc`):

```bash
export PATH="$HOME/.cargo/bin:$HOME/.local/bin:$PATH"
```

---

## The dev workflow

```bash
# at the repo root (NOT inside src-tauri)
uv venv --python 3.11 .venv
source .venv/bin/activate
uv sync               # resolves the workspace; installs egregore via path source
npm install
cargo tauri dev       # first run compiles tauri+pyo3, ~5–10 min
```

`tauri dev` reads `VIRTUAL_ENV` to know where the Python interpreter lives. The activated `.venv` provides that. The `run.sh` at repo root automates this whole sequence idempotently.

---

## Errors we hit, and the fix

### `target requires the features: pytauri/standalone`

```
error: target `egregore-lens` in package `egregore-lens` requires the features: `pytauri/standalone`
```

**Cause.** The `[[bin]]` in `src-tauri/Cargo.toml` has `required-features = ["pytauri/standalone"]`, but `cargo tauri dev` doesn't pass that feature on the cargo command line — it reads it from `tauri.conf.json`.

**Fix.** Add `features` under `build` in `src-tauri/tauri.conf.json`:

```json
"build": {
  "beforeDevCommand": "npm run dev",
  "devUrl": "http://localhost:1420",
  "beforeBuildCommand": "npm run build",
  "frontendDist": "../dist",
  "features": ["pytauri/standalone"]
}
```

The official template ships with this; if you hand-rolled the config, you missed it.

---

### `dbus-1 was not found in pkg-config search path`

```
The system library `dbus-1` required by crate `libdbus-sys` was not found.
```

**Fix.** `sudo apt install libdbus-1-dev` (and the rest from the system-deps block above). Tauri pulls webkit/dbus/soup transitively on Linux.

---

### `tauri-bundler v2.9.0 missing fields uninstaller_header_image and uninstaller_icon`

```
error[E0063]: missing fields `uninstaller_header_image` and `uninstaller_icon` in initializer of `NsisSettings`
```

**Cause.** Cargo pulled the latest `tauri-bundler` against an older `tauri-cli` source. Without lockfile pinning, transitive deps drift apart.

**Fix.** Always install `tauri-cli` with `--locked` so it respects its bundled `Cargo.lock`:

```bash
cargo install tauri-cli --version "^2.0" --locked
```

If that still breaks, drop to a known-good pin:

```bash
cargo install tauri-cli --version "2.1.0" --locked
```

---

### `setuptools.build_meta.build_editable failed — Cannot access '../README.md'`

```
distutils.errors.DistutilsOptionError: Cannot access
'/home/.../egregore-lens/src-tauri/../README.md'
(or anything outside '/home/.../egregore-lens/src-tauri')
```

**Cause.** `src-tauri/pyproject.toml` had `readme = "../README.md"`. Setuptools refuses to read files outside the package directory.

**Fix.** Drop the `readme` line from `src-tauri/pyproject.toml`, or copy a README into `src-tauri/` and reference that. We dropped it.

---

### `libpython3.11.so.1.0: cannot open shared object file`

```
error while loading shared libraries: libpython3.11.so.1.0:
cannot open shared object file: No such file or directory
```

**Cause.** pyo3 dynamically links against `libpython3.11.so`. uv-managed Pythons (downloaded from python-build-standalone) ship this .so file inside the install dir, but they don't place it on the runtime loader path. The Rust binary builds fine, then fails to launch.

**Fix.** Pull `LIBDIR` from the venv's `sysconfig` and prepend it to `LD_LIBRARY_PATH` before launching `cargo tauri dev`:

```bash
source .venv/bin/activate
PY_LIBDIR="$(python -c 'import sysconfig; print(sysconfig.get_config_var("LIBDIR"))')"
export LD_LIBRARY_PATH="${PY_LIBDIR}:${LD_LIBRARY_PATH:-}"
cargo tauri dev
```

`run.sh` does this automatically.

**Alternative** (the pytauri tutorial's preferred fix): use the system Python instead of uv-managed. Requires `sudo apt install python3.11 python3.11-dev`, then:

```bash
uv venv --python-preference only-system --python 3.11 .venv
```

System Pythons place `libpython3.11.so` on the standard loader path, so no `LD_LIBRARY_PATH` shim is needed. Doesn't require `LD_LIBRARY_PATH`, but does require sudo at install time.

---

### `Permission opener:default not found`

```
Permission opener:default not found, expected one of core:default, ...
```

**Cause.** `src-tauri/capabilities/default.json` lists permissions for plugins. The template includes `opener:default` (from `tauri-plugin-opener`). If you remove `tauri-plugin-opener` from `Cargo.toml` because you don't need it, the capability still references the now-missing permission and the build fails.

**Fix.** Either re-add the plugin to `Cargo.toml` and register it in `lib.rs`, or remove the permission from `capabilities/default.json`. We removed it. Keep `core:default` and `pytauri:default` (the latter is what makes `pyInvoke` work):

```json
{
  "permissions": [
    "core:default",
    "pytauri:default"
  ]
}
```

The general rule: every plugin you remove from `Cargo.toml`, also remove its `:default` permission from `capabilities/default.json`.

---

### `toml section missing — pyproject.toml does not contain any of the tool sections: ['setuptools_scm', 'vcs-versioning']`

**Cause.** Template's `build-system.requires` listed `setuptools-scm >= 8`, but we're using an explicit `version = "0.1.0"`, not git-tag versioning. setuptools-scm activates on import and demands config that doesn't exist.

**Fix.** Drop `setuptools-scm` from `src-tauri/pyproject.toml` build requires:

```toml
[build-system]
requires = ["setuptools >= 80"]
build-backend = "setuptools.build_meta"
```

Re-add `setuptools-scm` only if you actually want git-tag based versioning, and configure it via `[tool.setuptools_scm]` if you do.

---

## API gotchas (pytauri 0.8)

The shape of the Python entry point and frontend IPC is non-obvious. Here's what's correct:

### Python entry — `src-tauri/src-python/<pkg>/__init__.py`

```python
from anyio.from_thread import start_blocking_portal
from pytauri import Commands, builder_factory, context_factory

commands = Commands()

@commands.command()
async def my_cmd(body: SomePydanticModel, app_handle: AppHandle) -> SomeResult:
    ...

def main() -> int:
    with start_blocking_portal("asyncio") as portal:
        app = builder_factory().build(
            context=context_factory(),
            invoke_handler=commands.generate_handler(portal),
        )
        return app.run_return()
```

- **Kwargs, not `BuilderArgs`.** Older docs and tutorials reference `BuilderArgs(context=..., invoke_handler=...)`. The current API takes kwargs directly on `.build()`. If you copy-paste from an older tutorial, the import will succeed but the call will fail with a confusing argument error.
- **`app.run_return()` returns int**, hand it to `sys.exit(main())` in `__main__.py`.
- **`start_blocking_portal("asyncio")`** is the bridge between async Python commands and Tauri's sync IPC handler. Required.

### `__main__.py`

```python
import sys
from multiprocessing import freeze_support
from <pkg> import main

freeze_support()  # required if any Python deps use multiprocessing
sys.exit(main())
```

### Rust extension — `src-tauri/src/lib.rs`

```rust
use pyo3::prelude::*;

pub fn tauri_generate_context() -> tauri::Context {
    tauri::generate_context!()
}

#[pymodule(gil_used = false)]
#[pyo3(name = "ext_mod")]
pub mod ext_mod {
    use super::*;

    #[pymodule_init]
    fn init(module: &Bound<'_, PyModule>) -> PyResult<()> {
        pytauri::pymodule_export(
            module,
            |_args, _kwargs| Ok(tauri_generate_context()),
            // base Builder; Python supplies invoke_handler via Commands
            |_args, _kwargs| Ok(tauri::Builder::default()),
        )
    }
}
```

Don't add `.invoke_handler(tauri::generate_handler![...])` here — it'll override the Python one. Plugins can be added at this layer (e.g. `.plugin(tauri_plugin_opener::init())`) if you want them globally.

### Frontend IPC

Use `pyInvoke` from `tauri-plugin-pytauri-api`, not raw `invoke` from `@tauri-apps/api/core`:

```ts
import { pyInvoke } from "tauri-plugin-pytauri-api";
import { listen } from "@tauri-apps/api/event";

const result = await pyInvoke<ResultShape>("my_cmd", { ...args });
const unlisten = await listen<{ delta: string }>("token", (e) => { ... });
```

Raw `invoke()` calls Rust commands. `pyInvoke` calls Python commands registered via `Commands`.

---

## Project layout, canonical

```
egregore-lens/
├── Cargo.toml                  # workspace, members = ["src-tauri"]
├── pyproject.toml              # uv workspace, members = ["src-tauri"]
├── package.json                # React + tauri-plugin-pytauri-api
├── vite.config.ts
├── tsconfig.json
├── index.html
├── src/                        # React frontend
│   ├── main.tsx
│   ├── App.tsx
│   ├── components/
│   └── lib/
└── src-tauri/
    ├── Cargo.toml              # [lib] cdylib + [[bin]] standalone
    ├── pyproject.toml          # [project.entry-points.pytauri] ext_mod = "<pkg>.ext_mod"
    ├── tauri.conf.json         # build.features = ["pytauri/standalone"]
    ├── build.rs
    ├── capabilities/
    ├── icons/
    ├── src/
    │   ├── lib.rs              # #[pymodule] ext_mod
    │   └── main.rs             # PythonInterpreterBuilder for standalone bundle
    └── src-python/
        └── <pkg>/
            ├── __init__.py     # Commands + main()
            ├── __main__.py     # sys.exit(main())
            └── ...
```

Two things in this layout that are easy to get wrong:

1. **Python lives at `src-tauri/src-python/<pkg>/`**, not `src-tauri/python/<pkg>/`. The template uses `src-python` to keep the Python code colocated with the Rust shell while distinguishing it from `src/` (frontend) at the repo root.
2. **The pytauri entry point lives in `src-tauri/pyproject.toml`**, not the top-level pyproject. The top-level is just a uv workspace declaration.

---

## When in doubt

The pytauri example app is the canonical reference: <https://github.com/pytauri/pytauri/tree/main/examples/tauri-app>. Diff your project against it.

The official tutorial (versioned): <https://pytauri.github.io/pytauri/0.8/usage/tutorial/using-pytauri/>. Match the *version* of pytauri you're using; the API has changed across minor versions (0.4 → 0.5 → 0.8) and stale tutorials will mislead you.
