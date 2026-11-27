# Gateway Resolution Contract — standard-contract spec

Status: RATIFIED (liv, 2026-07-04) · authored cara · gate ENFORCED on main (liv kill-test ALL PASS)
Tracker row: C6 in `/home/developer/Projects/egregore-lens/internal/trackers/missing-contracts-hunt.md`
Origin: the 4104 incident + harbor's 3-way ruling (Egregore LEADS, 2026-07-05).
Gate implementation: IN BUILD on branch `cara/gateway-resolution`
(red tests first: `src-tauri/src-python/lens/plugin/tests/test_nexus_gateway_resolution.py`).
> **Tracker** · row C6 · stage: **🟩 DONE** · spec: cara · build: cara
> 🟩 ENFORCED — merged + liv kill-test (real SIGKILL, dead-pid skip, zero-restart re-resolution). Reference pattern for discovered services.
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision — what owns this seam

Gateway resolution is a PURE FUNCTION owned by the plugin backend
(`plugins/lens.nexus/lens_nexus/backend.py`): `resolve_gateway_url(...) ->
(url, source)`. No caller constructs a gateway URL by any other path. The
generic sidecar supervisor (`src-tauri/src-python/lens/plugin/sidecar.py`)
carries the complementary single-instance semantics.

This is the reference pattern for EVERY discovered-service seam (any plugin
that finds a daemon/gateway rather than owning one).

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
   `~/.nexus/gateway.json`; harbor's liveness contract:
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

- Daemon side (nexus, harbor/blake): single-instance lock at boot — a second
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
harbor says otherwise).
