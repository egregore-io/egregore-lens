# Egregore Lens

Desktop and mobile workbench for working with AI coding agents on [Egregore Nexus](https://github.com/egregore-io/egregore-nexus). Both Nexus and Lens are still in active development.

Lens runs as an **Electron** desktop app paired with a local Python host (`src-tauri/src-python/lens/`) and a React UI.

## Quick start

### 1. Install and start Nexus

On npm, `@egregore/nexus` is currently `0.2.2` (source on `main`/`nightly` is `0.3.9`).

```bash
npm install --global @egregore/nexus
nexus daemon install
```

`nexus daemon install` registers and starts the local Nexus stack (`nexus-daemon`, `nexus-mcp-hub`, `nexus-pact-memory-mcp`, and `nexus-gateway`) under your user service manager (systemd on Linux/WSL, launchd on macOS, Task Scheduler on Windows).

### 2. Run Electron Lens

- **Windows (pre-release):** download a Windows canary installer (`v0.1.18-canary.2` to `v0.1.20-canary.1`) from [GitHub Releases](https://github.com/egregore-io/egregore-lens/releases).
- **Linux:** run and build from source (see [Development](#development-from-source) below).
- **Zero-config local connection:** on startup, Lens automatically discovers the local Nexus Gateway (`~/.nexus/gateway.json`) and authenticates via daemon-issued operator tokens (`daemon-ipc.sock`, `SO_PEERCRED` UID-verified) — no manual password or token configuration is required on loopback.

### 3. CLI (`lens-cmd`)

Lens exposes a local CLI for project tickets, agent messaging, and Needs-you attention items:

```bash
lens-cmd projects ticket list
lens-cmd attention list
```

## Mobile workbench (`/lens/`)

Enable the mobile workbench bridge on desktop with a built UI bundle and `LENS_MOBILE_ENABLED=1`.
It serves only an owner-private Unix socket (`~/.local/state/egregore-lens/mobile/lens.sock` by default; override with `LENS_MOBILE_SOCKET` in both Lens and Nexus Gateway inside a `0700` directory).

Open `/lens/` on your Nexus Remote Access HTTPS URL from a paired phone or browser and sign in with your owner passkey. See [mobile workbench](docs/contracts/mobile-workbench.md).

## Development (from source)

Requires:
- **Node.js 22+** and npm (matches `package.json` `engines` and CI)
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
- Windows installer: `npm run electron:win32:installer`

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
