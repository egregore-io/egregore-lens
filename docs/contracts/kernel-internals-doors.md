# Kernel Internals Doors (C25)

**Status:** 🟠 IN BUILD · **Spec:** designer (Operator directive 2026-07-11) · **Build:** designer

Plugins DO legitimately need kernel machinery (Operator: "being able to use lens
internals" is one of the three things that need a contract). The contract:
that access happens ONLY through a **declared `kernel:*` capability backed by
a typed door on `host.kernel`** — never by importing `lens.*` modules. One
capability ↔ one door ↔ one auditable grant.

## Invariants

- **I1 — Declared, per area.** Each internal area is its own capability
  (`kernel:sessions:read`, `kernel:chat-plane`, `kernel:terminal` exist;
  `kernel:pact:read` added here). A plugin declares exactly the areas it
  uses; the gate rejects undeclared use at first touch.
- **I2 — Doors, not imports.** The kernel exposes each area as a property on
  `host.kernel` (the `KernelReads` pattern). Plugin code contains NO
  `from lens.… import` — the door hands over a bound, versioned surface.
  (Manifest + host injection is the whole mechanism; no SDK package.)
- **I3 — Read/use scoping in the name.** Capability names state the grant:
  `:read` doors cannot mutate; a future mutating door must say so in its name
  and its own contract row.
- **I4 — Doors are kernel-versioned.** The door's shape is the contract; the
  kernel may refactor everything behind it freely. A door change is a
  contract change (index update, same commit).

## Doors live today

| Capability | Door | Grants |
|---|---|---|
| `kernel:sessions:read` | `host.kernel.appspace` | read egregore appspace |
| `kernel:chat-plane` | chat-plane bind surface | chat plane contributions |
| `kernel:terminal` | terminal provider seam | terminal endpoints |
| `kernel:pact:read` (NEW) | `host.kernel.pact` | read-only PACT projection: `project_session(root, session_key)` + `artifact_groups(tool_rows, query, limit)` — for plugins projecting THEIR OWN recordings (C23 spaces) through the same reader the kernel briefs use |

## Forbidden (the never-touch list, Operator 2026-07-11)

- Any `lens.*` import in shipped plugin backend code — the doors are the
  whole surface. (Enforcement: AST import scan at plugin load is the planned
  gate; until it lands, violations are contract bugs filed on this row.)
- `egregore.*` imports — same rule, the appspace door is the grant.
- Kernel data roots by path (kernel sessions root, profiles, layouts,
  other plugins' data dirs) — C23/C24 provision the only sanctioned
  locations.
- Kernel-owned databases (C24 L-B).
- The command registry, event fan-out internals, or another plugin's
  namespace (already gated: C4 + emit/subscribe capability checks).

## Relations

- plugin-contracts-v1 §3.2 — `KernelReads` is this contract's seed.
- C23 folder space / C24 database — the storage-side siblings; together with
  C25 these are the three declared lanes Operator set (database, storage,
  internals).
