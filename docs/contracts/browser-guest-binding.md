# BrowserGuestBinding Contract - standard-contract spec

Status: DRAFT (2026-07-08) · author enzo · review Iris (+ Linus/Remy)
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
    partition: string;          // persist:-prefixed for durable sessions
    allowlistScope: string;     // named navigation-allowlist policy, opaque to core
    agentDrivable?: boolean;    // whether P1 agent tools may target this guest
  }>;
}>;
```

- Identity is `source + partition`. `allowlistScope`/`agentDrivable` are policy,
  never identity.
- `artifact` sources resolve through the scoped localhost artifact server
  (spec §9.1) — a guest NEVER receives a `file:` URL.

## 2. Derivation rules

- Bindings are created only by the browser open paths; carried via C8
  `SurfaceOpenInput`, persisted via C1 (with `normalizePersistedLayout`
  backfill), passed through split/float/dock/detach unchanged.
- The guest host (main) validates the binding at attach: unknown allowlistScope
  or non-loopback artifact URL fails loud.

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

## 4. Silent-violation mode this kills

Renderer-created ad-hoc guests with divergent hardening; `file:` leaks through
"just this one viewer"; agents enumerating app webContents; guest teardown on
every layout move (the terminal-pane flakiness class).

## 5. Out of scope

Primitive choice (§8.6 spike), overlay/z-order strategy (rides §8.6 addendum),
agent tool vocabulary (P1), artifact server internals (spec §9.1).
