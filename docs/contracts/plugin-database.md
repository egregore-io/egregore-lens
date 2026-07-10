# Plugin Database (C24) — DRAFT

**Status:** ⚪ DRAFT · **Spec:** enzo (Owner directive 2026-07-11) · **Build:** unassigned

How plugins get, name, and use databases. Extends what plugin-contracts-v1
already ratified — *"your plugin id is your namespace for everything —
commands, storage, event streams, capabilities"* — to database identity, and
extends C23 (folder space) to database files.

## What already exists (audited 2026-07-11)

- `storage` capability → private KV + `storage_dir`, id-scoped (contract v1
  §3.2; enforced in `host.py`). Covers small state, NOT databases.
- `bus:transport` → the nexus plugin contributes the gateway-backed bus
  transport (single-source, gated). A service lane, not a database lane.
- The nexus backend's sqld access (Hrana command-intent pattern) is
  `network:localhost`-gated service traffic against the DAEMON's database —
  nexus owns that schema upstream; Lens has no say and no contract gap there.
- Nothing covers a plugin-owned database in Lens. First incoming consumer:
  egregore-memory's per-agent `memory.db` projections.

## Naming convention (I1 — the rule Owner set)

Every plugin-owned database is named under the plugin namespace:

```text
lens.plugins.<plugin-id>.<slug>
```

- **File databases:** `<space>/lens.plugins.<plugin-id>.<slug>.db` — the file
  lives inside a declared C23 space (path already scoped), and the file NAME
  carries the full namespace anyway so a file copied out of its dir still
  says exactly whose it is and what it holds.
  e.g. `spaces/memory/lens.plugins.lens.nexus.recall.db`.
- **Server-hosted databases** (a plugin provisioning a DB on a shared server,
  e.g. an sqld namespace): the database name is the same string,
  `lens.plugins.<plugin-id>.<slug>` — flat server namespaces are where
  collisions actually happen, so the convention is mandatory there.
- Kernel-owned databases use `lens.kernel.<slug>` — never the plugin prefix.

## Lanes

- **L-A — Local plugin database (file).** Location rides C23 (declared
  space); name rides I1. This contract adds what C23 does not cover:
  **single-writer discipline** (multiple Lens instances share one data root —
  WAL + busy handling or an advisory writer lock), lifecycle (created on
  first use, deleted with the plugin's data dir), and migrations
  (plugin-owned, versioned, forward-only). The door is a REQUEST TO LENS:
  the manifest declares `"databases": [{"slug": …, "rebuildable": …}]` and
  the KERNEL provisions the database itself (convention-named file, WAL
  pragmas, writer lock) — handed over as `BackendHost.database(slug)`.
  Kernel owns creation, location, and the concurrency guard; plugin owns
  schema and queries. Disposability should be declarable (a rebuildable projection
  the kernel may clear on corruption — the egregore-memory model).
- **L-B — Kernel databases.** Plugins never open kernel-owned DB files.
  Kernel data reaches plugins only through explicit read doors
  (`kernel:sessions:read` pattern). Must be gated once L-A lands — the
  tempting failure mode is a plugin opening a kernel SQLite "read-only, just
  this once".
- **L-C — Upstream service databases.** Already-working pattern (nexus/sqld):
  network capability gates the connection; writes ride the service's own
  command API, never direct SQL against a schema the plugin doesn't own; no
  raw file access to the service's data dir. This contract just writes the
  pattern down so the next plugin copies it instead of reinventing it.

## Open questions for ratification

1. L-A door shape: path + lock provisioning, or a kernel-held connection
   handle (lets the kernel enforce WAL/pragmas at the cost of sitting in the
   query path)?
2. Manifest syntax: fold into `dataSpaces` (`"databases": [{"slug",
   "space", "rebuildable"}]`) or a sibling field?

## Relations

- plugin-contracts-v1 — the id-as-namespace law this extends.
- C23 plugin-folder-space — owns WHERE for L-A files.
- C4 wire naming — L-C service writes ride command APIs, which ride C4.
- Python backend API contract (tracked debt, see C23) — `BackendHost.
  database()` would live on that typed surface.
