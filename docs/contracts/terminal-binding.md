# TerminalBinding Contract - standard-contract spec

Status: 🟠 IN BUILD (2026-07-08)
Tracker row: C18 in ./00-index.md
Origin: Nexus needs a terminal harness viewer, but terminal rendering must be reusable in any pane or region. A pane binds to a durable, opaque terminal endpoint; the engine and provider are reached through Lens-owned seams so core never imports a terminal engine or names a Nexus endpoint.
> Hub: [00-index.md](./00-index.md)

## 0. Decision - what owns this seam

A terminal pane is a normal workbench surface carrying a durable `TerminalPaneBinding`.
It is not the `shell` scaffold and not a rail. `TerminalPaneBinding` names an opaque
provider-owned endpoint; core carries, persists, and passes it through but never
enumerates provider ids or reads endpoint contents.

It is distinct from C17 `ContextScopeBinding` (execution/read context) and C13
`ChatPaneBinding` (chat identity). A terminal binding is not chat identity, routing,
dedupe, tab/nav identity, or context scope.

## 1. Implemented and gated subset (as of a01b8d8)

Built and gated by C18 Tasks 1, 2, and 4 (engine proof, binding protocol, workbench
carrier). Provider registry, renderer, and the Nexus open-terminal path are NOT built
(see section 3).

### 1.1 Engine proof (Task 1)

- Ghostty VT loads through a Lens-owned adapter over the `@wterm/ghostty` WASM VT parser
  and the `@wterm/dom` renderer. `src/ui/terminal/engine/wtermGhosttyAdapter.ts` is the
  only module that imports `@wterm/*`; consumers use the `TerminalEngineAdapter` interface.
- Real fixture PTY bytes parse into the VT cell grid (asserted against the engine's parsed
  cells, not `textContent`).
- Caveat: the production build emits the Ghostty WASM asset only when the adapter is
  reachable from an app route. App-route WASM emission/load in Electron/Vite remains a
  later renderer gate (Task 5 + live smoke); it is NOT proven yet.

### 1.2 Binding shape (Task 2)

```ts
type TerminalEndpointRef = Readonly<{
  providerId: string;   // namespace-shaped, opaque; core never enumerates it
  endpointId: string;   // opaque provider data
  title?: string;
  writable?: boolean;
  metadata?: JsonValue;  // durable JSON only
}>;

type TerminalPaneBinding = Readonly<{ endpoint: TerminalEndpointRef }>;
```

- `providerId` is validated for namespace shape (for example
  `lens.plugins.<plugin>.terminal`). Core never enumerates specific plugin/provider ids.
- Identity is `providerId + endpointId` only (`terminalEndpointRefEquals`). `title`,
  `writable`, and `metadata` are descriptive/capability data and are never identity.
- `writable` is an optional capability flag, so a read-only (output-only) endpoint is
  representable now — which matches the current Nexus reality (read-only raw PTY output
  only; no writable attach bridge yet).

### 1.3 Carrier law (Task 4)

- `terminalBinding` is carried by `SurfaceOpenInput` (C8 `per-open`), `SurfaceInstance`
  (C1 persisted optional structural state), and `WorkbenchPane`.
- Invalid `terminalBinding` fails loud at the materialize and rehydrate carrier doors; it
  is never silently stripped.
- `refreshOpenedSurface` assigns `terminalBinding` unconditionally, so a reused surface
  reopened without a terminal context clears its stale endpoint (no stale terminal).
- Pass-through copies `terminalBinding` through `surfaceOpenInputFromInstance` and
  `surfaceToPane`. It must not affect chat routing, workbench dedupe, tab/nav identity, or
  context scope.

## 2. Renderer law (planned, not built)

- The terminal renderer receives a resolved endpoint from a provider adapter, not
  workbench state.
- It must not read active session, active pane, Nexus active lane, or focused region.
- Endpoint refs are opaque provider data. Core terminal code must not enumerate
  Nexus-owned kinds such as `lens.plugins.nexus.*`.
- It must support output, resize, disconnect, and reconnect. Writable input is a separate
  capability bit gated on `writable`.

## 3. Held: provider / renderer / Nexus open-terminal

Not implemented and explicitly on hold: the terminal provider registry/plane, the terminal
pane renderer, the Nexus terminal provider/backend, and the Nexus "Open terminal" path.
These wait for the Nexus gateway to expose a **writable raw PTY attach** endpoint.

`observe_tail` transcript rows and AG-UI text are not terminal bytes and must never be used
as a fake terminal. Nexus currently exposes only read-only raw PTY output
(`GET /api/agui/observe?session=<name>&lane=raw`); the writable attach bridge on the
already-reserved `GET /api/v1/agents/:name/terminal` is the missing piece (a gateway-only
lift documented in the WS-bridge spec appendix).

## 4. Nexus PTY entry requirements (planned)

Do not implement the Nexus PTY viewer until:

- Nexus agent brief exposes "Open terminal" through the existing declarative actions slot,
  gated by `runtimeCapabilities(runtime).includes("attach")`.
- Nexus backend exposes a writable attach stream with connect, stdout/stderr, optional
  stdin, resize, disconnect/reconnect, and loud unsupported-runtime failures.
- The terminal renderer dependency is chosen behind a replaceable adapter.
