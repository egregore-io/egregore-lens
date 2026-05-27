#!/usr/bin/env bash
# Egregore Lens — one-shot dev setup + run.
# Idempotent: safe to re-run.
#
# First-time prerequisites (run these once, separately — they need sudo):
#   sudo apt update && sudo apt install -y \
#     libwebkit2gtk-4.1-dev build-essential curl wget file pkg-config \
#     libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev \
#     libdbus-1-dev libsoup-3.0-dev

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$REPO"

export PATH="$HOME/.cargo/bin:$HOME/.local/bin:$PATH"

# --- 1. tauri-cli ---
if ! command -v cargo-tauri >/dev/null 2>&1; then
  echo "[1/4] Installing tauri-cli (one-time, ~10 min)…"
  cargo install tauri-cli --version "^2.0" --locked \
    || cargo install tauri-cli --version "2.1.0" --locked
else
  echo "[1/4] tauri-cli already installed."
fi

# --- 2. Python venv at workspace root (per pytauri canonical layout) ---
if [[ ! -d ".venv" ]]; then
  echo "[2/4] Creating Python 3.11 venv…"
  uv venv --python 3.11 .venv
fi

echo "[2/4] Resolving workspace deps via 'uv sync'…"
# shellcheck disable=SC1091
source .venv/bin/activate
uv sync --reinstall-package pactree

# --- 3. Frontend deps ---
if [[ ! -d "node_modules" ]]; then
  echo "[3/4] Installing frontend deps…"
  npm install
else
  echo "[3/4] node_modules exists; skipping npm install."
fi

# --- 4. Run ---
echo "[4/4] Launching Tauri dev (first run compiles Rust, ~5–10 min)…"
export VIRTUAL_ENV="$REPO/.venv"

# pyo3 links against libpython3.11.so. uv-managed Pythons ship it but don't
# put it on the loader path, so the binary fails at runtime with
# "libpython3.11.so.1.0: cannot open shared object file". Pull LIBDIR from
# the venv's sysconfig and prepend it.
PY_LIBDIR="$(python -c 'import sysconfig; print(sysconfig.get_config_var("LIBDIR"))')"
export LD_LIBRARY_PATH="${PY_LIBDIR}:${LD_LIBRARY_PATH:-}"

cargo tauri dev
