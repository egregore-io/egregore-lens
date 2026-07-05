#!/usr/bin/env bash
# Launch the pre-alpha release binary against the repo venv.
# Standalone Python bundling is still TODO (src-tauri/src/main.rs).
set -e
cd "$(dirname "$0")/.."
export VIRTUAL_ENV="$PWD/.venv"
export LD_LIBRARY_PATH="$HOME/.local/share/uv/python/cpython-3.11.14-linux-x86_64-gnu/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec ./target/release/egregore-lens "$@"
