# Terminal first-screen regression (T-472)

This fixture mounts the product `TerminalPane`, Nexus terminal provider and real terminal
engine. `bridge.py` uses the product Python `TerminalAttach` over an authenticated private
Unix socket. Its coherent ANSI screen is reconstructed from the sanitized AGY 1.5.18
capture used for T-467; it does not attach to a live agent or call a vendor.

The `early` mode deliberately starts the reader before returning its attachment ID,
reproducing the old footer-only display. The `deferred` mode starts after the product
provider subscribes. A 300 KB inert-output burst evicts the bounded replay ring before a
second pane mounts, proving that exact-runtime late views restore from the source. The
bridge counts all input and resize writes; both must remain zero.

The private Electron driver, launcher, receipt and before/after PNGs are retained at:
`/home/developer/Downloads/temp/task-audit/projects-center/t472-terminal-initial-screen/`.
Run `native-launch.sh` there only with the shared test-Lens lane available. It takes
`test-lens.lock`, uses private HOME/data/socket directories, Vite cache and Xvfb, captures
at dark/UI 17px/Electron zoom level 0.5, then stops its processes. `native-main.cjs` and
`native-preload.cjs` implement this fixture's JSON IPC bridge.

This validates the native rendering/stream handoff with recorded content. It is not a
packaged-Lens, live Gateway, live agent, authentication or vendor-compaction verdict.
