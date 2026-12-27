# Gateway Resolution Contract — standard-contract spec

Status: RATIFIED (editor, 2026-07-04) · authored author · gate ENFORCED on main (editor kill-test ALL PASS)
Tracker row: C6
Origin: the 4104 incident + editor's 3-way ruling (Egregore LEADS, 2026-07-05).
Gate implementation: IN BUILD on branch `author/gateway-resolution`
(red tests first: `src-tauri/src-python/lens/plugin/tests/test_nexus_gateway_resolution.py`).
> **Tracker** · row C6 · stage: **🟩 DONE** · spec: author · build: author
> 🟩 ENFORCED — merged + editor kill-test (real SIGKILL, dead-pid skip, zero-restart re-resolution). Reference pattern for discovered services.
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision — what owns this seam

Gateway resolution is a PURE FUNCTION owned by the plugin backend
(`plugins/lens.nexus/lens_nexus/backend.py`): `resolve_gateway_url(...) ->
(url, source)`. No caller constructs a gateway URL by any other path. The
generic sidecar supervisor (`src-tauri/src-python/lens/plugin/sidecar.py`)
carries the complementary single-instance semantics.

This is the reference pattern for EVERY discovered-service seam (any plugin
that finds a daemon/gateway rather than owning one).

## Bundled desktop startup

On first launch Electron opens the main window maximized on the display
under the pointer, with centered restore bounds inside the work area.
The native main window starts black and requests maximization before
loading the renderer so the camera starts on the full work area.
On Linux the initial native bounds already cover that work area while
the window manager handles maximization. The first restore uses the
saved or centered normal rectangle.
If the pointer is unavailable it uses the primary display. Later launches
restore the normal bounds and maximized state saved in the desktop profile.
If no screen has a usable intersection, first-launch placement applies.
Pop-outs keep their own geometry. The main window comes forward at first
paint and the greeting gives initial keyboard focus to the message box.

Linux x64 packaging verifies the staged source commit and every copied
runtime file against the release inventory pinned in the Lens version lock.
The copied ACP manifest must also occur byte for byte in the Nexus binary.
A mismatch stops packaging before Nexus runs. Update the lock and stage
the complete runtime together when changing Nexus builds.

On Linux the AppImage installs a per-user menu entry and a 512 px icon in
the XDG data directory. A move updates only a regular desktop file marked
`X-Egregore-Lens-Managed=true` in its Desktop Entry section. With no
`APPIMAGE` path, startup leaves the user's menu untouched. A launcher
installation failure does not prevent startup.

When Lens owns the daemon, it waits for local IPC and verifies that Nexus
registered the default plugins before starting the packaged API Gateway
with Electron's Node runtime on loopback. Supervised plugin hooks resolve
the bundled Node ahead of any older host installation. Gateway publishes its own address.
Only its current PID and a healthy endpoint establish readiness. A Gateway
failure restarts that child with bounded backoff. A daemon restart drains
its Gateway first. An explicit Gateway URL, existing daemon or service
manager keeps authority over its own Gateway. Lens never stops an adopted
process or changes its plugin choices. The supervised healthy event requests
an immediate status and roster refresh. A negative health probe can be
retried after its two-second cache expires. During the first twenty seconds,
a restored pane bound to the last verified bundled origin waits through
ownership changes. The supervisor saves only the healthy child’s numeric
loopback origin, daemon boot ID and, on shutdown, its child process IDs and stop time.
A replacement waits a bounded time for these processes to drain before
normal adoption checks. When IPC confirms the same bundled boot and no
live Gateway record remains, Lens can launch and supervise only a replacement
Gateway. Explicit settings, services and adoption-only mode exclude repair.
This record never selects a Gateway or grants
connection, viewer, daemon control or session authority.

Nexus registers missing defaults on first boot. The bundle requires identities,
MCP Hub, proxy, accounts, recorder and memory. Memory uses the plugin ID
`pact`. Its source pin travels with the runtime. The Python build checks the
pactree bindings. After Nexus reports all six registered, Lens supplies an
empty defaults directory for future boots of that home. It never re-enables
a disabled registration or restores a subsequent removal. Python looks for
the packaged CLI before searching the host PATH. The supervised Linux
daemon includes the user’s OpenCode binary directory on PATH from startup,
even if the desktop installer has yet to create it.

## 1. The derived record

```
(url: str, source: "env" | "discovery" | "storage" | "legacy")
```

Candidate inputs, in contract order:
1. `env` — `LENS_NEXUS_GATEWAY_URL`: explicit operator override, adopted
   UNPROBED (operator intent beats health).
2. `storage` — plugin-storage `gatewayUrl`: an explicit manual selection. It
   wins only while its health probe succeeds; a dead selection falls through
   without blocking auto-detection.
3. `discovery` — `$NEXUS_HOME/gateway.json` (default
   `~/.nexus/gateway.json`; editor's liveness contract:
   `{url, port, pid, instanceId, authMode}`, pid + health + remove-on-exit).
4. `legacy` — `~/.config/egregore-lens/nexus.json`.

## 2. Derivation rules (the invariants' source)

- **Health gate**: no candidate below `env` is EVER adopted without passing a
  health probe (`GET <url>/api/v1/capabilities`, status < 500, 2s timeout).
  Probes are TTL-cached (~10s) so resolution costs ~one probe per URL per
  window, not one per invoke.
- **Liveness pre-check**: a discovery entry carrying a `pid` that is not
  alive is STALE — skipped without probing (something else may be squatting
  the port).
- **Shared home authority**: Lens reads discovery from the same
  `$NEXUS_HOME` used by `nexus gateway start`; an unset variable means
  `~/.nexus`. Upgrade or isolated homes never fall back to a stale record in
  a different Nexus home.
- **Offline display**: a failed transport or server health check can identify
  its exact URL in status as `offlineGatewayUrl`. Resolution failures supply
  this hint when the previously healthy selection fails its health probe under
  the same configuration and discovery record, even if fallback URLs also
  fail. Without a known selection, every candidate must name the same URL
  and fail its probe. Missing configuration or a stale selected PID clears
  the hint. A retained display confers no command authority.
- **Failure invalidates**: an upstream failure on the adopted URL busts its
  health-cache entry so the NEXT call re-resolves through the candidate
  chain (self-healing, no restart needed).
- **Fail loud, name everything**: no healthy candidate ⇒ typed error listing
  EVERY candidate tried with its reason (`stale — pid not alive` / `failed
  health`); zero candidates ⇒ config error naming the three ways to provide
  one. Never a silent default.

## 3. Invariants (conformance tests — already written, red-first)

- **I1 corpse-beating**: storage points at a dead gateway (the 4104 shape),
  discovery at a healthy one ⇒ discovery adopted.
- **I2 env wins unprobed** — and nothing else does.
- **I3 storage adopted** only while healthy; a dead manual override falls
  through to discovery.
- **I4 dead-pid discovery skipped without probe.**
- **I5 legacy is last resort**, health-gated like the rest.
- **I6 nothing-healthy fails loud** naming every candidate + reason.
- **I7 unconfigured fails loud** with `kind="config"`.
- **I8 discovery shares `$NEXUS_HOME`** with Nexus lifecycle commands.

## 4. Sidecar complement (same ruling, other half)

- Daemon side (nexus, editor/blake): single-instance lock at boot — a second
  spawn joins-by-refusing cleanly (exit 0, zero binds); no HTTP served until
  fully ready (no half-live window).
- Supervisor side (`sidecar.py`): a sidecar process exiting rc=0 immediately
  is DECLARING an existing instance owns the service ⇒ status `adopted`, NO
  backoff-relaunch loop. rc≠0 keeps the existing backoff policy.
- Net effect: sidecar spawn is a FALLBACK, not the default; a broken
  fallback can never take the pane down (resolution routes around it).

## 5. Silent-violation mode this kills

The plugin followed a stored corpse URL forever while a healthy gateway sat
in discovery — nexus dead in the pane, banner + retry, no recovery (shipped,
live, 2026-07-04). With §2, a corpse cannot be adopted, and adoption
self-heals on failure.

## 6. Out of scope

Bearer/auth resolution (unchanged); the daemon's own lock implementation
(nexus repo); multi-gateway selection policy (single-gateway world until
editor says otherwise).

## Desktop Python portability

The desktop host and bundled plugins must import without Unix user IDs,
process groups, PTYs, file locks or resource limits. The cold import test in
`lens/tests/test_windows_imports.py` removes those APIs before loading Lens.

On Windows the local recording reader checks the Gateway manifest and
rejects reparse points. It runs the verified recorder read-only with a
limited environment and no console. Private files created exclusively in
the profile inherit directory permissions. The scheduler and design
publisher require a process lock on both platforms.

Unix-only install reminders stay off. Operations that require peer
credentials, directory locks or file metadata preservation must explain
when the host cannot provide those guarantees. This includes local reply
keys, project history and protected workspace edits. A display profile
binding alone cannot authorize a local reply.
