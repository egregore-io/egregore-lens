# Egregore Lens

Desktop and mobile workbench for working with AI coding agents on [Egregore Nexus](https://github.com/egregore-io/egregore-nexus).

Lens runs as an **Electron** desktop app paired with a local Python host (`src-tauri/src-python/lens/`) and a React UI. Packaged AppImage and prealpha builds bundle a self-contained, relocatable Python 3.11+ runtime (`resources/python`) so no system Python setup is required.

## Quick start (Nexus 0.2.x + Electron Lens)

### 1. Install and start Nexus

```bash
npm install --global @egregore/nexus
nexus daemon install
```

`nexus daemon install` registers and starts the local Nexus stack (`nexus-daemon`, `nexus-mcp-hub`, `nexus-pact-memory-mcp`, and `nexus-gateway`) under your user service manager (systemd on Linux/WSL, launchd on macOS, Task Scheduler on Windows).

### 2. Run Electron Lens

- **Packaged release (recommended):** launch the Egregore Lens AppImage (Linux) or prealpha bundle directly.
- **Zero-config local connection:** on startup, Lens automatically discovers the local Nexus Gateway (`~/.nexus/gateway.json`) and authenticates via daemon-issued operator tokens (`daemon-ipc.sock`, `SO_PEERCRED` UID-verified) — no manual password or token configuration is required on loopback.

### 3. CLI (`lens-cmd`)

Lens exposes a local CLI for project tickets, agent messaging, and Needs-you attention items:

```bash
lens-cmd projects ticket list
lens-cmd attention list
```

## Mobile workbench (`/lens/`)

The Linux desktop package starts the private mobile listener automatically. Enable Remote Access in Nexus and pair an owner passkey to use it. Set `LENS_MOBILE_ENABLED=0` to disable the listener.
It serves only an owner-private Unix socket (`~/.local/state/egregore-lens/mobile/lens.sock` by default; override with `LENS_MOBILE_SOCKET` in both Lens and Nexus Gateway inside a `0700` directory).

Open `/lens/` on your Nexus Remote Access HTTPS URL from a paired phone or browser and sign in with your owner passkey. See [mobile workbench](docs/contracts/mobile-workbench.md).

## Development (from source)

Requires:
- **Node.js 20+** and npm
- **Python 3.11+** (or `uv`) for local host development

```bash
# 1. Install frontend and Electron dependencies
npm install

# 2. Create the local Python host environment at .venv (used automatically by electron:dev)
uv sync
# Or without uv:
# python3 -m venv .venv && .venv/bin/pip install -e ./src-tauri

# 3. Run Electron Lens in development mode
npm run electron:dev
```

### Packaging

- Prealpha bundle: `node scripts/build-electron-prealpha.mjs`
- Linux AppImage (with bundled relocatable Python): `node scripts/build-electron-appimage.mjs`

## Layout

```text
electron/                 Electron main process, preload, and bundled Python resolution
src/                      React frontend
plugins/lens.nexus/       Nexus agents, threads, jobs, accounts, and analytics surfaces
src-tauri/src-python/     Python host (`lens` package + `lens-cmd`)
scripts/                  Build, packaging, and test scripts
```

## Multiple accounts

You can manage several accounts for the same program in Lens. This is purely an experimental feature. We take no responsibility if an account is deactivated or banned.

## License

MIT.
