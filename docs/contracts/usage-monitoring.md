# Usage monitoring

Lens owns one subscription usage store per Lens data home. Its readings are
vendor observations, not a sum of agent tokens or a project cost estimate.

## Refresh ownership (T-370)

- Polling admission is scoped to the canonical subscription monitor database
  path, normally `<LENS_DATA_HOME>/usage/subscriptions.sqlite3`. Alias paths to
  that same database cannot obtain a second budget.
- Processes and windows using that store share provider locks, a five-minute
  minimum interval, completion-based Retry-After, and crash-recovery embargoes.
  A different Lens data home cannot spend its budget or mark its reading stale.
- A refresh never imports another data home's credentials, observations,
  history, alerts or deadlines. On upgrade, provider deadlines backed by this
  store's own `last_attempt` are carried across its slots once, before owner
  synchronization. A next-at-only blocked row is not a dispatch witness. An old
  locally witnessed row can conservatively retain a later deadline; no global
  admission database is read by the migration.
- The machine-wide Codex reset-credit spending lock remains independent of
  polling admission. Refresh isolation grants no new spending authority.
- Provider failures or throttling remain visible as unavailable or last-known
  evidence. A refresh request does not bypass the store's cooldown or promise
  that a vendor can always return a new reading.

## Shared allowance bars (T-553)

The shipped usage panel and compact Projects Center strip use one
`UsageAllowanceBars` component. A vendor's governing weekly and short-window
allowances overlap on the same 0–100% track, each with a distinct series colour,
label, percentage and reset. One reported window produces one bar, not a
fabricated second allowance. Additional model-scoped limits remain labelled
with their own values and resets. Count-only or unknown windows use an
unreported track, never a fabricated percent. Elapsed windows await update.
Selection is independent of consumer order: prefer canonical `seven_day` and
`five_hour`; otherwise choose the lowest reported percentage in each kind,
breaking ties by key. Other windows remain labelled in details and hover.
The compact strip retains its original seat below the projects list, 28px rows,
account/window labels, percentage and reset columns. Only its meter track uses
the overlapping fills; the full legend does not add lines to a strip row.

The editable v23 rail and its quick view reuse that track. The rail announces
the windows without a hover requirement, and the quick view uses labelled
colour swatches. Only the reported 1-week and 5-hour durations get fills.
Claude's account-wide week is `seven_day`; model-only quotas stay in details.
Antigravity overlaps periods from the same model pool, never a Gemini window
with a Claude/GPT window. Known retained values can keep dimmed fills labelled
last known; a passed reset has no fill and awaits an update. Other measures
keep their provider labels and units in the quick view.

## Projects Center usage seat (T-302 correction)

The global Projects Center mounts the original compact Usage strip, not the
large Harness usage widget. It
subscribes through `useUsage` to the same `UsageStore` as the monitor host,
usage details and CLI Proxy. Mounting another view does not add a poll loop.
There is no project-dashboard copy or project attribution of these quotas.

The strip retains its original enabled-account visibility policy and unavailable,
disconnected and loading states. Every account retains its own
quota windows and observation time. Incompatible allowances are never summed.
An elapsed reset is awaiting update, not a current percentage. A failed read
with retained observations is last-known evidence. Account identifiers,
credential generations and tokens are not displayed. Usage details opens the
existing account/settings view; no second usage cache or transport is created.
Transport read failure has its own `readFailed` state, independent of settings
errors/revisions. Retained values and observation times remain authentic, but
their status is last known until a successful current refresh. Settings writes
or cached dashboard reads cannot clear that state; a failed settings write alone
does not imply failed quota freshness. Unconfirmed quota freshness cannot
authorize reset-credit spending or current quota alerts.

Focused monitor, store and strip tests enforce these rules. Test Lens
acceptance must use private state under the shared test-Lens lock; fixture
quota readings are labeled synthetic, never presented as vendor verification.

## Active-agent inventory seat (T-546)

Core usage flows must never name a concrete extension to check active provider
agents before account removal. Instead, Lens exposes a declared generic backend
seat (`lens.plugin.agent_inventory`) via
`BackendHost.register_active_agent_inventory(provider)`, gated on the
`events:fleet` capability and cleaned up on `BackendHost.dispose()`.

- `usage.active_agents` queries only this generic seat and returns a typed
  `{ status: "available" | "unavailable", reason?, agents }` result.
- Absence of any contributor (`no_provider`), contributor/gateway failure,
  request rejection, missing transport port, or malformed payload MUST preserve
  `status: "unavailable"` across backend, transport, store and view — never
  collapsing into an empty `status: "available"` list.
- Provider-wide preflight data is explicitly labeled as unverified and
  point-in-time: removing a login from Lens clears only Lens's stored
  credential and does not stop native runtimes or prove account-to-agent
  binding. Presence states are formatted as human labels (`Needs setup`,
  `Not responding`, `Online`, `Busy`), never raw wire tokens.
- When the inventory check is `unavailable`, ordinary unacknowledged removal is
  prevented; the operator must either retry until available or explicitly
  acknowledge removing without an active-agent check. A verified empty
  `{ status: "available", agents: [] }` result retains the ordinary removal
  path.
