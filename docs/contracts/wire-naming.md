# Wire Command Naming Contract — standard-contract spec

Status: ENFORCED · RATIFIED (liv) + COUNTERSIGNED (cara) · joint C4
· 2026-07-04 · liv
Tracker row: C4 in `/home/developer/Projects/egregore-lens/internal/trackers/missing-contracts-hunt.md`
Evidence: `/home/developer/Projects/egregore-lens/internal/msg/liv/contract-enforcement-audit.md` (seam 5)
> **Tracker** · row C4 · stage: **🟩 ENFORCED** · spec: liv (cara countersign) · build: liv
> 🟩 I1 registration door + I4 plugin-namespace door (py) · I2 transport type+runtime door (ts) · I3 pinned · 2 bare calls canonicalized (audit said 1; the type gate found a second, dead P6a wire)
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision — what owns this seam

The wire name space is owned by the BACKEND COMMAND REGISTRY
(`src-tauri/src-python/lens/runtime/command.py`) — it already derives
`<domain>.<fn_name>` at registration (command.py:56/:64). This contract makes
that derivation the ONLY way a wire name can exist, at every door. No new
builder; two hard gates on existing doors + one type tightening.

## 1. The derived record

```
WireCommandId = `${Domain}.${Name}`
  Domain = kernel service domain (closed set: sessions | profiles | scaffolds |
           context_explorer | display_shape | usage | workspace | logs |
           agents | health | navigation | themes | nexus-era plugin domains…)
         | plugin id last segment (`lens.nexus` → `nexus`)
  Name   = ^[a-z][a-z0-9_]*$
```

TS side: `type WireCommandId = \`${string}.${string}\`` on the transport
signature (`src/runtime/transports/nativeBackend.ts:35`) — a bare string
becomes a compile error at every direct call site.

## 2. Derivation rules

- Backend: wire name is DERIVED from the registering domain + `fn.__name__`
  at registration (command.py:56/:64) — never author a literal wire string.
- Plugin FE: `ctx.backend.invoke` AUTO-PREFIXES with the plugin namespace;
  foreign namespaces are inexpressible (`src/plugin/runtime/backendInvoke.ts:40`,
  gate `src/ui/workbench/contracts/conformanceGate.ts:242`). Unchanged.
- Native FE: direct `invokeBackend` calls use namespaced ids only. Current
  state: 107 namespaced, 1 bare (`src/runtime/implementations/tauriCommands.ts:394`)
  — that call is canonicalized as part of the gate landing.

## 3. Invariants (each becomes a conformance test)

- **I1 registration door (py):** registering a command whose derived wire
  name has no `.` separator or whose domain is not in the registered-domain
  set is a HARD ERROR at registration (command.py), naming the module and
  the exact fix.
- **I2 transport door (ts):** `nativeBackend` invoke rejects a non-namespaced
  id — DEV: hard error; PROD: fail-loud via the surfaced-error path (never a
  silent pass-through). Type-level: `WireCommandId` template type makes bare
  literals uncompilable.
- **I3 plugin door (existing, pinned):** plugin invoke stays auto-prefixed;
  foreign namespace remains inexpressible-then-gated. No regression.
- **I4 domain uniqueness:** plugin last-segments must not collide with the
  kernel service domain set (extends the existing plugin-segment uniqueness
  gate to include kernel domains).

## 4. Silent-violation mode this kills

A bare wire name resolves through implicit fallback until a refactor moves
the handler — then it fails at RUNTIME in whatever surface called it (the
"bare-name resolution is a fragility trap" class; ~98 legacy bare/implicit
names flagged in the hardening backlog, 1 live in FE direct calls today).
With I1+I2, a bare name cannot be REGISTERED and cannot be SENT.

## 5. Out of scope

Renaming existing legacy wire names (canonicalization proceeds
domain-by-domain per the hardening backlog); the bus/MCP tool naming
(separate seam, nexus-side); event topic naming.
