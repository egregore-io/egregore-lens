# Nexus Python Client Boundary Contract

Status: ENFORCED (2026-07-22)
Tracker row: C32 in [00-index.md](./00-index.md)
Design:
[Nexus Plugin SDK-Shaped Internals](../superpowers/specs/2026-07-22-nexus-plugin-sdk-shaped-internals-design.md)

## Decision

The bundled Nexus plugin contains two Python packages with a one-way
dependency:

```text
lens_nexus_plugin -> lens_nexus -> Nexus Gateway
```

`lens_nexus` is a portable, async-first Nexus service client and the incubator
for the future `egregore.nexus` package. `lens_nexus_plugin` is the Lens
integration built on that client.

## Portable package ownership

`lens_nexus` may own only:

- canonical Gateway discovery and explicit Gateway configuration;
- authentication material and request construction;
- typed HTTP and WebSocket transports;
- Nexus wire/domain models and typed service errors;
- resource clients for identities, members, agents, threads, messages,
  sessions, and events;
- stable session targeting and bounded correlation/replay state.

The package may depend on the Python standard library, its HTTP/WebSocket
libraries, and its own modules. It must be importable and usable without
constructing a Lens backend host.

## Integration package ownership

`lens_nexus_plugin` owns:

- Lens `BackendHost` registration and bridge request/response schemas;
- plugin storage, sign-in affordances, and renderer-facing status;
- Lens event and transcript projections;
- PACTBIN2 recording, reading, artifacts, and viewport policy;
- terminal attachment and subprocess lifecycle;
- harness-specific model, command, and presentation policy.

## Invariants

1. `lens_nexus` never imports `lens`, `lens_nexus_plugin`, PACT/Pactree,
   pytauri, terminal-process helpers, renderer projections, or harness-policy
   modules.
2. `lens_nexus_plugin` may import `lens_nexus`; the reverse dependency is a
   contract failure.
3. Portable models describe Nexus wire or domain values. Lens invoke argument
   wrappers and renderer result shapes remain in the integration package.
4. Every service call uses the Gateway boundary. Neither package opens a Nexus
   database directly.
5. A bound session uses the canonical Gateway plus stable agent id and expected
   session id. Display name alone is never execution authority.
6. Moving code across this boundary must preserve existing command names, JSON
   aliases, authentication, typed failures, replay, queue, and session-binding
   behavior.
7. The plugin manifest points at the integration package. No permanent
   compatibility re-export may disguise a reversed dependency.
8. PACTBIN2 and terminal failures remain independent from ordinary Gateway
   client operations.

## Enforcement

C32 is enforced by:

- `plugins/lens.nexus/tests/test_package_boundaries.py`, which scans the
  portable import graph and rejects integration-owned source files;
- `plugins/lens.nexus/tests/test_client.py`, which imports and exercises
  `Nexus` without a Lens host;
- `plugins/lens.nexus/tests/test_sdk_parity.py`, which freezes the extracted
  fake-Gateway route surface;
- `src-tauri/src-python/lens/plugin/tests/test_plugin_host.py`, which loads the
  real manifest and asserts the exact registered command set;
- the complete Lens Nexus Python, renderer, typecheck, schema, and production
  build gates.

## Out of scope

- publishing `egregore.nexus`;
- changing Gateway or daemon behavior;
- model selection and command-affordance behavior;
- changing PACTBIN2 or terminal semantics.
