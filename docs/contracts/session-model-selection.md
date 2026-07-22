# Session Model Selection Contract

Status: DEFINED (2026-07-23)
Tracker row: C33 in ./00-index.md
Hub: [00-index.md](./00-index.md)

## Decision

Lens may offer model selection for a live agent session only through that
session's registered integration adapter. The adapter reads the catalog from
the exact target runtime and atomically applies a frozen selection to the next
turn before submitting that turn's prompt.

The shared chat `ModelChip` is the only picker. A chat contract may contribute
`profile.listModelGroups()` to supply a session-scoped catalog; core otherwise
retains its workspace provider-catalog behavior. Neither core nor the portable
`lens_nexus` package names a Nexus plugin, harness, or model.

## Identity and authority

1. Selection state is keyed by canonical Gateway identity, stable agent id,
   and runtime session id. Display names are never identity.
2. Catalog entries and active selection come from the bound target session or
   from a target-machine control surface that the adapter can prove belongs to
   it. Lens never ships a static model list.
3. Harness-specific discovery and application live in
   `lens_nexus_plugin`. The portable `lens_nexus` client remains generic.
4. Replacing the Gateway, agent identity, runtime session, or bound runtime
   invalidates the old state. It is never migrated by matching a display name.

## Selection lifecycle

Each exact session records:

- `available`: the latest target-supplied catalog and support state;
- `active`: the last selection acknowledged by the exact runtime;
- `desired`: the user's selection for the next turn;
- `revision`: a monotonically increasing desired-selection revision.

Changing the picker updates `desired` even while a turn is active. It does not
alter the running turn and does not need a separate pending badge. A successful
configured turn advances `active` to the frozen desired selection and retains
that selection for later turns until the user changes it.

## Atomic configured turn

Model application is not a separately callable renderer action. At prompt
admission the integration freezes `{selection, revision}` and the exact
session adapter holds one admission boundary across:

1. revalidating Gateway, agent, session, and runtime identity;
2. applying the frozen selection through the native session control;
3. receiving an acknowledgement for that exact selection and session;
4. registering caller-bound prompt acceptance; and
5. submitting the exact prompt.

A newer desired revision changes only a later prompt. Apply or acknowledgement
failure produces one typed error, submits zero prompt frames, and leaves the
draft available for retry. Same-text prompts and concurrent sessions cannot
share selection or acknowledgement authority.

## Capability and failure semantics

- `selectable` means catalog, exact-session apply, and acknowledgement are all
  available.
- `read_only` may report target-supplied models or an active model but cannot
  claim selection.
- `unsupported` is truthful absence of the capability.
- Empty, stale, malformed, or unbound catalogs do not produce selectable UI.
- Unknown or older runtimes fail typed and cannot fall back to process-global
  settings, config-file mutation, TUI scraping, textual slash commands, or a
  helper process controlling a different conversation.

## Enforcement

Definition is binding while implementation gates are in progress. Promotion
to ENFORCED requires adapter capability tests, session-state isolation tests,
configured-turn atomicity tests, the shared `ModelChip` integration gate, and
visible exact-session acceptance for every built-in advertised selectable.
