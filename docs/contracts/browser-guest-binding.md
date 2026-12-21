# BrowserGuestBinding Contract - standard-contract spec

Status: DRAFT (2026-07-08) · author designer · review Integrator (+ Architect/Implementer)
Tracker row: C21 in ./00-index.md
Origin: `url`/`live` browser tabs host an embedded Chromium guest (primitive per spec §8.6 — WebContentsView vs webview pending). The guest needs a durable, opaque binding like C18's terminal endpoint so core never owns guest internals.
> Hub: [00-index.md](./00-index.md)

## 0. Decision - what owns this seam

A browser guest is main-process-owned. The surface carries a durable
`BrowserGuestBinding`; Electron main owns guest creation, hardening, navigation
policy, and the agent-facing `webContents` registry. The renderer never creates
or reaches a guest directly. Mirrors C18: core carries/persists/passes the
binding; the guest host resolves it.

## 1. The derived record

```ts
type BrowserGuestBinding = Readonly<{
  guest: Readonly<{
    source: Readonly<{ kind: "url"; url: string } | { kind: "artifact"; scope: "lens" | "project"; path: string }>;
    allowlistScope: string;     // named navigation-allowlist policy, opaque to core
    agentDrivable?: boolean;    // whether P1 agent tools may target this guest
  }>;
}>;
```

- Identity is host-canonicalized from source: normalized URL for `url` sources,
  or artifact realpath plus artifact scope for `artifact` sources. Partition is
  host-derived from identity plus policy and never travels in the binding.
  `allowlistScope`/`agentDrivable` are policy, never identity.
- `artifact` sources resolve through the scoped localhost artifact server
  (spec §9.1) — a guest NEVER receives a `file:` URL.

## 2. Derivation rules

- Bindings are created only by the browser open paths; carried via C8
  `SurfaceOpenInput`, persisted via C1 (with `normalizePersistedLayout`
  backfill), passed through split/float/dock/detach unchanged.
- There is exactly one guest-host door:

```ts
type BrowserGuestIdentity = string;

type BrowserGuestHandle = Readonly<{
  identity: BrowserGuestIdentity;
  partition: string;
  attach(surfaceId: string, host: ElectronHostView): void;
  detach(surfaceId: string): void;
}>;

interface BrowserGuestHost {
  resolveGuest(binding: BrowserGuestBinding): BrowserGuestHandle;
  dispose(identity: BrowserGuestIdentity): void;
}
```

- `resolveGuest(binding)` is the only creation/reattach path. It validates
  `source` and `allowlistScope` before returning a handle; unknown
  `allowlistScope`, invalid URL source, path traversal, non-loopback artifact
  URL, or mismatched source/scope fails loud.
- Canonical identity is derived by the host, not supplied by the renderer:
  normalized URL for `url` sources, or artifact realpath plus artifact scope for
  `artifact` sources. Cosmetic title, selected tab, current React mount, and
  host partition never enter identity.
- Partition is host-derived from canonical identity and policy. Durable browser
  sessions use a `persist:` partition; private/ephemeral policy may use a
  non-persisted partition, but the renderer never chooses the partition string.
- `dispose(identity)` releases a host reference. The guest is destroyed only
  after the last surface using that identity has closed/detached and the
  host-level TTL expires. Reopen before TTL reuses the same guest; expiry after
  refcount zero destroys the guest and unregisters agent access.
- The refcount/TTL lifetime mirrors C18 `terminal_detach`: React unmount,
  split/float/dock, and pane promotion are attach/detach events, not guest
  ownership.

## 3. Invariants

- I1: guest hardening is unconditional — sandbox, no preload, no node,
  default-deny permissions, popup deny, allowlist re-checked on `will-navigate`,
  `will-frame-navigate`, `will-redirect`.
- I2: no `file:` navigation ever; artifact content rides the localhost server.
- I3: agent tools resolve a guest ONLY through the main-process registry keyed
  by binding identity; the registry never exposes non-browser `webContents`,
  and never exposes artifact-root registration to agents.
- I4: rehydrated bindings revalidate at the same door as fresh ones (no
  silent strip, no silent downgrade).
- I5: guest lifetime is decoupled from React mount — moving/splitting the
  surface reattaches the SAME guest (no teardown/rebuild churn; same law as the
  terminal session-registry fix).
- I6: the main-process guest registry is keyed only by canonical identity and
  owns refcounts, TTL timers, partitions, hardening, and agent access. No
  renderer cache may become the source of guest truth.
- I7: every guest attach, reattach, promotion, and rehydrate goes through
  `resolveGuest`; every last-surface close goes through `dispose`.
- I8: the renderer mounts the webview only after `resolveGuest` succeeds,
  with the host-issued partition present before its first navigation. Missing
  or rejected host access shows an explicit error and retry, never an
  unbound guest. Page-title updates do not reacquire a binding. A handle that
  arrives after its surface closes is released without attaching a webview.

## 4. Silent-violation mode this kills

Renderer-created ad-hoc guests with divergent hardening; `file:` leaks through
"just this one viewer"; agents enumerating app webContents; guest teardown on
every layout move (the terminal-pane flakiness class).

## 5. Out of scope

Primitive choice (§8.6 spike), overlay/z-order strategy (rides §8.6 addendum),
agent tool vocabulary (P1), artifact server internals (spec §9.1).
