# Plugin Database (C24) — RATIFIED

**Status:** 🟢 RATIFIED (Operator 2026-12-14, TH-580; T-1133 / T-1326) · **Build:** T-1326

How plugins get, name, and use databases. Extends what plugin-contracts-v1
already ratified — *"your plugin id is your namespace for everything —
commands, storage, event streams, capabilities"* — to database identity, and
extends C23 (folder space) to database files.

## Core Rule (Lockdown)

Only the **Lens Data Layer** inside the Lens backend (`lens/plugin/data/`) ever
opens SQLite: imports `sqlite3`, opens `.db` files, writes SQL, or runs
migrations. Nothing else does — not plugins, not the CLI, not MCP tools, not
scripts, not agents. Plugins never receive raw SQLite connections, SQL strings,
or `.db` file paths.

## Naming convention (I1 — the rule Operator set)

Every plugin-owned database is named under the plugin namespace:

```text
lens.plugins.<plugin-id>.<slug>
```

- **File databases:** `<app-data>/plugins/<plugin-id>/data/lens.plugins.<plugin-id>.<slug>.db`
  (mode `0600`) — one DB file per plugin store, held strictly by the host Data
  Layer. The file name carries the full namespace so a file copied out of its
  directory still says exactly whose it is and what it holds.
- **Core registry database:** `<app-data>/kernel/lens.kernel.registry.db` —
  one row per registered store (`store_id`, `owner_plugin`, `path`,
  `schema_version`, `durability`, `datatypes`, `indexes`, `state`,
  `registered_at`, `manifest_hash`).
- **Kernel-owned databases:** `lens.kernel.<slug>` (`<app-data>/kernel/lens.kernel.<slug>.db`) —
  never the plugin prefix.
- **Distinct from `cache/ui-cache.sqlite3`:** Per-plugin DBs and
  `lens.kernel.registry.db` are new, separate stores. `cache/ui-cache.sqlite3`
  remains strictly a disposable UI cache with nothing canonical in it.
- **Server-hosted databases** (e.g. an sqld namespace): the database name is the
  same string, `lens.plugins.<plugin-id>.<slug>`.

## Ratified Decisions (Operator 2026-12-11 & 2026-12-14, TH-580)

1. **Door shape → Typed Host Data API (`BackendHost.data`):** Plugins inherit
   host base datatypes (`LensRecord`, `LensLink`, `LensEvent`, `LensExtension`,
   `LensKV`) and call typed methods (`collection`, `get`, `list`, `query`,
   `create`, `update`, `delete`, `append`, `extension`, `transaction`,
   `search`, `store`). No raw SQLite connections, SQL strings, or `.db` file
   paths are ever exposed outside `lens/plugin/data/`.
2. **Manifest syntax → Sibling `"data"` block in `lens-plugin.json`:** A plugin
   declares capability `"storage:data"` and a top-level `"data"` block listing
   its `stores` (`slug`, `durability`: `"product"` | `"rebuildable"`,
   `collections`, optional `exports`) and `extensions`.
3. **Core registry DB (`lens.kernel.registry.db`) + one DB per plugin store:**
   The Data Layer tracks every store in `lens.kernel.registry.db` and uses it to
   drive Lens-wide search and audited cross-plugin reads and writes (open by
   default for local plugins; marketplace installs show a consent modal).
4. **Automatic registration:** Declaring `"data"` + `"storage:data"` in
   `lens-plugin.json` is the entire registration. At plugin load, the host Data
   Layer validates slugs and datatypes, creates the `0600` store file if absent,
   applies additive transactional schema migrations (`WAL`, `busy_timeout`,
   single-writer lock), and upserts the registry row. Uninstalling or disabling
   a plugin never deletes `durability="product"` stores or extension rows.
5. **CLI / MCP access:** CLI and MCP share one command root over the running
   Lens daemon/backend's local `0600` IPC socket (with or without a GUI window).
   Only when no Lens process is running at all does the CLI start the Data Layer
   headless through `lens/plugin/data/` (full validation, single-writer lock,
   and audit — never raw SQLite).

## Lanes

- **L-A — Local plugin database (file).** Provisioned and owned by the host Data
  Layer (`lens/plugin/data/`) under `lens.plugins.<plugin-id>.<slug>.db`.
  Accessed exclusively through `BackendHost.data` typed datatypes and additive
  host-managed migrations. Durability is explicitly `"product"` (never dropped)
  or `"rebuildable"` (host may clear/rebuild on corruption).
- **L-B — Kernel databases.** Plugins never open kernel-owned DB files. Kernel
  data reaches plugins only through explicit read doors (`kernel:*`) or the
  audited Data Layer API.
- **L-C — Upstream service databases.** Already-working pattern (nexus/sqld):
  network capability gates the connection; writes ride the service's own command
  API, never direct SQL against a schema the plugin doesn't own; no raw file
  access to the service's data dir.

## Relations

- plugin-contracts-v1 — the id-as-namespace law this extends.
- C23 plugin-folder-space — folder-space rules alongside plugin data roots.
- C37 action-board-store — additive transactional durability rules for product data.
- C4 wire naming — L-C service writes ride command APIs, which ride C4.
- T-1133 / T-1326 — Plugin Data Layer plan and implementation ticket.
