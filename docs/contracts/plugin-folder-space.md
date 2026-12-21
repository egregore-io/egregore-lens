# Plugin Folder Space (C23)

**Status:** 🟠 IN BUILD · **Spec:** designer (Operator directive 2026-07-11) · **Build:** designer

A plugin that needs on-disk folder space beyond its key-value storage declares
the intent in its manifest as **named data spaces**. The KERNEL provisions and
owns the location; the plugin owns the contents. No plugin computes kernel
paths or writes outside its provisioned spaces — and the kernel never knows or
cares what a plugin keeps inside one (PRIME LAW, both directions).

## Why this is a contract

The nexus PACT recorder proved the need concretely: needing a durable folder
for agent recordings, the plugin backend reached into
`lens.appspace.SESSIONS_ROOT` and wrote into the KERNEL sessions root —
foreign directories inside the kernel's own session store. The folder need is
legitimate; the reach-in is the violation. A declared folder space replaces it.

## Invariants

- **I1 — Declared intent.** A plugin may use a folder space only when its
  manifest declares it: `"dataSpaces": ["<slug>", ...]` (requires the
  `storage` capability — spaces are storage). Undeclared space access is a
  gate error at first touch (fail-safe, never at render).
- **I2 — Kernel-provisioned location.** The kernel owns WHERE:
  `<app-data>/plugins/<plugin-id>/spaces/<slug>/`, surfaced to the backend
  exclusively as `BackendHost.space("<slug>")`. Plugins never derive data
  paths themselves.
- **I3 — Opaque contents.** The kernel never reads, lists, or interprets a
  space's contents. Anything a kernel feature should consume from a space is
  a SEPARATE, explicit door — never a kernel-side scan.
- **I4 — Isolation.** Spaces are scoped per plugin id. Deleting a plugin's
  data dir removes its spaces and nothing else. Kernel data never lives
  under a plugin space; plugin data never lives in kernel roots.

## Doors

| Door | Direction | Gate |
|---|---|---|
| manifest `dataSpaces` | declaration | shared schema (slug array, `extra=forbid` both sides) |
| `BackendHost.space(slug)` | plugin → provisioned folder | declared-slug check + `storage` capability → `PluginGateError` |

## Consumers today

- `lens.nexus` — space `"sessions"`: PACT recordings of observed agent
  streams (one dir per observe target). The agent brief reads these back via
  the plugin's OWN namespaced backend command, not a kernel scan.

## Known debt (recorded, not hidden)

The plugin backend currently imports kernel Python modules (the PACT
projection helpers) to serve its artifact reads. There is **no Python
backend API contract yet** — the `LensRuntimeContract` equivalent for
`BackendHost` consumers does not exist. That contract is tracked as its own
upcoming definition (Operator 2026-07-11: "a proper contract for python in lens
next time"); until it lands, kernel-module imports inside plugin backends are
tolerated debt, listed here so they are hunted later, not discovered.
