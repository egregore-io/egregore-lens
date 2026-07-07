# TerminalBinding Contract - standard-contract spec

Status: PLANNED (2026-07-08)
Tracker row: C18 in ./00-index.md
Origin: Nexus needs a terminal harness viewer, but terminal rendering must be reusable in any pane or region.
> Hub: [00-index.md](./00-index.md)

## 0. Decision

`TerminalBinding` consumes C17 `ContextScopeBinding`; it does not replace it.
The terminal renderer receives a resolved endpoint from a provider adapter and
is independent of where the pane is mounted.

## 1. Renderer law

- The terminal renderer receives a resolved endpoint, not workbench state.
- It must not read active session, active pane, Nexus active lane, or focused
  region.
- Endpoint refs are opaque provider data. Core terminal code must not enumerate
  Nexus-owned kinds such as `lens.plugins.nexus.*`.
- It must support output, resize, disconnect, and reconnect.
- Writable input is a separate capability bit.

## 2. Nexus PTY entry requirements

Do not implement the Nexus PTY viewer until:

- C17 `ContextScopeBinding` is enforced.
- Nexus agent brief exposes "Open terminal" through the existing declarative
  actions slot, gated by `runtimeCapabilities(runtime).includes("attach")`.
- Nexus backend exposes an attach stream with connect, stdout/stderr, optional
  stdin, resize, disconnect/reconnect, and loud unsupported-runtime failures.
- The terminal renderer dependency is chosen behind a replaceable adapter.
