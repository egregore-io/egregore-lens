# Egregore Lens

A desktop chat app for working with AI agents. Built on Egregore + pytauri.

Tauri Rust binary embeds CPython via [pytauri](https://pytauri.github.io/pytauri/). Python registers Tauri commands directly; the React frontend invokes them with `@tauri-apps/api`. Single process, no socket.

## Mobile workbench (Electron)

Run the desktop with a built UI bundle and `LENS_MOBILE_ENABLED=1`.
It serves only a private Unix socket, by default
`~/.local/state/egregore-lens/mobile/lens.sock`. The matching Nexus Gateway
must run under the same user. For an alternate location set the same absolute
`LENS_MOBILE_SOCKET` in both processes, inside an owner-only (0700) directory.
The default desktop without this opt-in continues to use IPC alone.

Open `/lens/` on the Gateway's HTTPS relay address from a paired owner
device and use the existing passkey sign-in. Tap a reference to preview,
double-tap to open, or hold for actions. The tabs button switches surfaces.
Phone uploads create desktop copies. Disconnecting retires the phone's
terminal connections. Check delivery before resending a message after a
disconnect: Lens reconnects subscriptions but does not replay commands.
See [mobile workbench](docs/contracts/mobile-workbench.md).

## Setup

Requires:
- **Python 3.11+** (Egregore needs it; pytauri itself supports 3.9+)
- **Rust toolchain**: `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`
- **Tauri CLI**: `cargo install tauri-cli --version "^2.0"`
- **Node 20+** and npm
- **uv** (recommended) or pip for Python deps: `curl -LsSf https://astral.sh/uv/install.sh | sh`

```bash
# 1. Frontend deps
npm install

# 2. Python venv at src-tauri/.venv (pytauri dev mode reads VIRTUAL_ENV)
cd src-tauri
uv venv --python 3.11
source .venv/bin/activate
uv pip install -e .          # installs pytauri, egregore (path dep), etc.

# 3. Run dev (build the lib.rs cdylib and launch via tauri dev)
cd ..
cargo tauri dev
```

The Tauri Rust binary loads the activated venv's Python, runs `python -m lens`, which builds the Tauri app with command handlers from `lens/__init__.py`.

## Layout

```
src/                      React frontend
src-tauri/                Tauri shell + Python live together
  ├─ src/lib.rs           Rust → exposes ext_mod to Python via pyo3
  ├─ src/main.rs          standalone bundle entry (PythonInterpreterBuilder)
  ├─ python/lens/
  │   ├─ __init__.py      pytauri commands + main()
  │   ├─ __main__.py      `python -m lens` entry
  │   ├─ agent_wrapper.py wraps Egregore Agent
  │   └─ context_serializer.py PACT tree → JSON for the inspector
  ├─ Cargo.toml
  ├─ pyproject.toml       declares ext_mod = "lens.ext_mod"
  └─ tauri.conf.json
```

Egregore is included as a path dependency from `../egregore-v2`. Local edits flow through immediately.

## License

MIT.
