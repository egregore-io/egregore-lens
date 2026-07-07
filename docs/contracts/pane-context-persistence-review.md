# PaneContextBinding — I12 semantic persistence review checklist

> Companion to [pane-context-binding.md](./pane-context-binding.md) (C16). Enforces
> **I12** (the semantic persistence denylist) which the generic JSON validator (I11)
> **cannot** enforce.

## Why this exists (I11 ≠ I12)

`isPaneContextBinding` (I11) is a **structural** durability gate: it rejects
functions, Dates/Maps/Sets, symbols, non-enumerable/accessor properties, sparse
arrays, cycles, and anything JSON would drop or mutate. It **cannot** tell a
legitimate durable id (`{ kind: "lens.thread", id: "t1" }`) from a *smuggled*
transient/authority value that merely *looks* durable — a raw pane id, window
bounds, a transcript fragment, or a capability list are all valid JSON strings,
numbers, and arrays.

So I12 is enforced by **contract review + targeted fixtures + owner-specific
builders**, not by the validator. See
`src/ui/workbench/protocol/paneContextFixtures.ts` → `TRANSIENT_SMELL_FIXTURES`:
every entry there **passes** `isPaneContextBinding` yet **must be rejected** in
review.

## Reviewer checklist

When a change adds or populates a `paneContextBinding` (open input, instance,
picker/settings `paneContext`, plugin surface, native payload), REJECT it if any
field encodes transient UI state or another seam's authority, even when JSON-valid:

- [ ] **Raw pane / surface identity** — `subject`/`scope`/`refs` id is a raw
      `WorkbenchPane.id` or `SurfaceInstance.id` (not a durable domain id).
- [ ] **Window / layout state** — bounds, sizes, split ratios, x/y/w/h, z-index,
      maximize/float state.
- [ ] **Focus / selection / hover / drag** — active/focus flags, DOM selection,
      hover source, drag payloads, live focus.
- [ ] **Live provider objects / capabilities** — capability lists, provider
      handles, resolver instances, session runtime objects. Capabilities are owned
      by registered contracts, never by pane context (authority A3).
- [ ] **Feature payload / content** — message bodies, transcript fragments, stream
      text, file contents, tool output.
- [ ] **Identity / routing / dedupe smuggling** — a field intended to retarget
      chat, drive a resolver route, seed a dedupe key, or select a settings route.
      Chat identity is `chatBinding.resolverId + target`; settings route is
      `SettingsContribution.route`; pane context is descriptive only.
- [ ] **Chat/association conflict** — a `subject`/`scope`/`refs` ref that shares a
      `kind` with `chatBinding.bindingRef` or a projected `SurfaceAssociation` but
      names a different `id` (this one DOES fail loud at the carrier door — verify
      the test exists).

If a value belongs to another seam, route it through that seam's contract — never
persist it inside `paneContextBinding`.

## Adding a legitimate durable field

New durable refs are fine (`refs: [{ kind: "lens.project", id }]`). If a namespace
is new, use the `lens.*` / `lens.plugins.<plugin>.*` / runtime-namespace convention
(C16 §1 ref law) and add a positive fixture to `VALID_PANE_CONTEXTS`.
