# Lens — project notes for Claude

## Driving the live Electron app over CDP

To drive/verify the REAL running app (not a separate, divergent webdriver), attach to
the existing Electron renderer over the Chrome DevTools Protocol. The dev build is
Electron loading a renderer served by Vite, plus a Python sidecar ("bridge").

### Launch (verified working)

Run from the worktree, in the background, with the sandbox disabled:

```bash
NODE_ENV=development \
VITE_DEV_SERVER_URL=http://localhost:1421 \
LENS_DEV_PORT=1421 \
LENS_PYTHON=/home/developer/Projects/egregore-project/egregore-lens/.venv/bin/python \
node_modules/.bin/electron --remote-debugging-port=9222 electron/main.cjs
```

Bash tool flags: `run_in_background: true`, `dangerouslyDisableSandbox: true`.
Check `free -h` first; never prefix the launch with `pkill`.

- **`LENS_PYTHON` is MANDATORY for a raw launch — this is what bit us.** This worktree
  has no `.venv`, so `electron/main.cjs`'s `resolvePython()` falls back to system
  `python3`, which can't import `egregore`. The bridge then dies on boot and every
  `lens:invoke` fails ("Python bridge exited"), so no sessions/data load. The venv that
  HAS egregore (→ the `egregore-v2` checkout) is
  `/home/developer/Projects/egregore-project/egregore-lens/.venv/bin/python`. Point `LENS_PYTHON` at
  it. (`npm run electron:dev` resolves this automatically by iterating git worktrees,
  but it does NOT add `--remote-debugging-port`, so for CDP driving use the raw command
  above with `LENS_PYTHON` set.)
- **GPU:** hardware GL crashes in this environment (the GPU process gets killed
  repeatedly → `GPU process isn't usable. Goodbye.` → SIGTRAP, taking the app down).
  Add `--use-gl=angle --use-angle=swiftshader` (software GL via ANGLE — NOT the same as
  `--disable-gpu`, which the user has asked to avoid). The old `--use-gl=swiftshader`
  is SILENTLY IGNORED by current Electron (Chrome 138) — it looks applied but hardware
  GL stays active and the app still dies (bit us 2026-07-09, took the app down under
  Owner twice). Verify the flag took: eval a WebGL `UNMASKED_RENDERER_WEBGL` probe over
  CDP and expect a `SwiftShader` renderer string.
- **Raster crawl under SwiftShader:** software raster draws invalidated tiles in
  progressive passes (low-res bright first, then crisp) — reads as a creeping
  "gradient animation" over cards/washes on every click/hover/accordion toggle
  (Owner hit this repeatedly 2026-07-09). ALWAYS add
  `--disable-low-res-tiling --disable-checker-imaging --disable-partial-raster`
  to SwiftShader launches; verified to make post-interaction frames pixel-stable
  (frame-diff 0 where it was a multi-second 60→12 decay).
- **SwiftShader pink-accumulation bug (2026-07-09, later same day):** even with
  the raster flags, hover-repaints on chrome elements (New chat slab, side tab
  strip) ACCUMULATED magenta garbage frame over frame ("glows until it's all
  pink" — Owner) — classic uninitialized-tile compositing under software GL.
  Resolution: PREFER HARDWARE GL. A flagless `--remote-debugging-port=9222`
  launch ran hardware GL (AMD radeonsi) stably and survived a 15s hover-stress
  with zero artifacts and zero GPU-process errors — the "hardware GL always
  crashes" note above appears stale for plain launches. Order of preference:
  (1) hardware GL flagless, watch the log ~2min for `GPU process` kills;
  (2) fall back to SwiftShader + the raster flags only if it actually dies.
- **Vulkan beats SwiftShader as the fallback (2026-07-10):** flagless hardware
  GL died again from an agent launch context (`GPU process exited
  unexpectedly: exit_code=15` every ~400ms until "Goodbye"), but
  `--use-angle=vulkan` ran on the REAL GPU (NVIDIA RTX 5060 Ti via Vulkan) —
  90s zero GPU errors, whole app ~50% of one core. SwiftShader by contrast
  burned ~10 cores all day: its 16 marl worker threads spin at ~60% each
  whenever anything produces frames, which starved the machine and false-timed
  the nexus gateway health probes ("no healthy nexus gateway" while the
  gateway answered in 2ms). NEW order of preference: (1) hardware GL flagless;
  (2) `--use-angle=vulkan`; (3) SwiftShader + raster flags as last resort, and
  treat any always-on animation as a defect while on it. Verify with the
  WebGL renderer probe: expect an `NVIDIA ... Vulkan` (or radeonsi) string,
  never `SwiftShader`.

### Vite binds IPv6 only — false "down" readings

Vite listens on **`[::1]:1421` (IPv6 loopback)**. `curl http://127.0.0.1:1421` (IPv4)
returns a false `000`/connection-refused. Use `http://[::1]:1421` or `http://localhost:1421`
to health-check it. The Electron renderer uses `localhost`, so it connects fine.

### Driver scripts (`scripts/`)

All connect via Playwright `chromium.connectOverCDP("http://127.0.0.1:9222")` to the
EXISTING renderer page (same window — no divergence) and never call `browser.close()`
(that would close Electron).

- `lens-cdp.mjs` — eval a JS expression in the live renderer (read from stdin), print
  the result. e.g. `node scripts/lens-cdp.mjs <<'JS' ... JS`
- `lens-screenshot.mjs [out.png]` — screenshot the live renderer.
- `lens-verify-untrap.mjs` — reload + assert the left nav rail isn't trapped.
- `lens-verify-scaffolds.mjs` — reload + assert scaffold surfaces mount with no errors.

### Verifying boot/hydration fixes

`page.reload()` re-runs the full app bootstrap (stores re-created, localStorage
re-hydrated), so it faithfully re-exercises boot-time code. After a reload, read
`localStorage` and query the DOM to assert the new behavior.

### The bridge now fails loud

`src-tauri/src-python/lens/electron_bridge.py` previously ended with
`finally: os._exit(0)`, which masked any startup crash as a silent "exited (0)". It now
prints the traceback and `os._exit(1)` on a startup exception — so a broken bridge is
visible in the Electron logs (`[lens-python] ...`) instead of silently pretending to be
fine. Keep it that way.

### Planning and Internal
All Plans are supposed to go into the Internal folder

### Interactive testing tracker
`internal/testing/` is the official tracker for everything interactive that unit
tests can't fully cover (live UI flows, reactivity, backend↔frontend behavior).
Split into `frontend/`, `backend/`, and `plugins/` (each bundled plugin tracked
separately, with its own Backend + Frontend sub-sections). Every row is one
behavior in the form `what we're testing : expected behavior` and points to a
test; status is 🔴/🟡/🟢/⚪. **When you catch deviant behavior — while driving the
app, running a test, or just using it — log it in the "Deviant behavior log"
table in `internal/testing/README.md` and flag the matching row 🔴.** Start at
`internal/testing/README.md`.
