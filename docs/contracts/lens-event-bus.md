# C48 — Lens event bus (T-1170)

**Status:** 🟠 IN BUILD (B0: bus core) · **Owner:** Orst

Lens has one event bus of its own, separate from Nexus. It carries every
event-based thing in Lens on **lanes**. Each plugin owns its lanes and declares
them in its manifest. The bus is a **transient delivery queue**: an event is
deleted as soon as it is delivered. History stays in each plugin's own tables.

## Invariants

- **I1 — Declared lanes only.** A plugin declares its lanes in `lens-plugin.json#lanes`:
  `{ name, kind: "event" | "now", types: { <type>: <schema> | "host" }, publish?, key?, sync?, maxPayload? }`.
  The lane name is `<plugin-id>/<name>`. Only the declared types are on the feed.
  Each payload is validated against its type's schema, using the bounded schema
  subset from `src/plugin/schema/README.md`. Payloads are capped at 64 KB by
  default and 1 MB at most. A plugin may publish only on lanes whose `publish`
  admits it (`"self"`, `"user"`, or a plugin id). A `"host"` type is written by
  the host alone. Lens core declares `lens.core/app`, `plugins`, `settings`,
  `sessions`, `sync` and `bus` in `lens/bus/core_lanes.py`.
- **I2 — Using a lane is a dependency.** A plugin subscribes only to lanes it
  lists in `laneUses` (`{ lane, delivery?: "live" | "required" }`) and to its
  own lanes. The lane's owner does not consent. A listed lane that no loaded
  plugin declares is reported as an unmet dependency at load.
- **I3 — Atomic with the data.** An `event` lane's queue lives in the same
  SQLite file as the data it describes (`lanes.bind_store`). The data write,
  the per-lane sequence bump and the queue insert commit in one transaction.
  Sequence numbers per lane are gapless, and two processes never get the same
  one.
- **I4 — Delete once delivered.** `live` subscribers, such as windows and
  views, never hold events. After a break they reload from the owner's tables,
  signalled by a `resync` ack or a `gap` frame. `required` subscribers hold
  events until they ack them, for at most **24 h**. After that they are marked
  `expired` and resync from the tables. Disabling or uninstalling a plugin
  releases what it held at once. `now` lanes keep only the latest value per
  key, in memory. A display-shape gap refreshes each mounted session's own
  projection; an ordinary revision notice refreshes only its exact session.
- **I5 — Cap and alarm.** The undelivered total is capped at **64 MB**.
  Reaching the cap expires the subscriber furthest behind. An alarm is raised
  when more than **16 MB** is undelivered, or when a running `required`
  subscriber is more than **5 min** behind. The alarm shows on
  `lens.core/bus` and as a `lens.bus` log warning. Writes never wait on
  delivery.
- **I6 — Logging is not a store.** Every event is one line through Lens's
  existing logger (`lens.bus`). The line holds the ids, lane, type, seq, hlc,
  key, corr, cause and actor, never the payload. Nothing reads the log back as
  data.
- **I7 — One envelope.** Every event carries
  `{ id (uuidv7), lane, type, seq, origin: { device, seq, plugin, actor }, hlc, at, payload, cause?, corr?, key?, src? }`.

## Doors

- **Backend:** `host.lanes.publish / set_now / subscribe / bind_store / committed`.
- **Renderer:** `ctx.lanes.subscribe(lane, onEvent, { afterSeq?, epoch?, onGap? })`.
  Kernel commands: `lanes.subscribe / lanes.unsubscribe / lanes.status`.
  Frames arrive on `lanes:<channelId>` as the AG-UI CustomEvent `lane`.
- **Other processes:** the CLI and MCP write through the same library and
  nudge the app over `<data-home>/bus/nudge.sock`. A 30 s maintenance pass
  catches a missed nudge.

Design: T-1170 plan (internal).
