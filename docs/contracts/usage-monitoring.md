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
  history, alerts or deadlines. Existing local deadlines survive upgrades;
  a deadline copied by an older build may therefore cause one final wait.
- The machine-wide Codex reset-credit spending lock remains independent of
  polling admission. Refresh isolation grants no new spending authority.
- Provider failures or throttling remain visible as unavailable or last-known
  evidence. A refresh request does not bypass the store's cooldown or promise
  that a vendor can always return a new reading.

## Shared allowance bars (T-553)

The usage panel, quick strip and Projects Center widget use one
`UsageAllowanceBars` component. A vendor's governing weekly and short-window
allowances overlap on the same 0–100% track, each with a distinct series colour,
label, percentage and reset. One reported window produces one bar, not a
fabricated second allowance. Additional model-scoped limits remain labelled
with their own values and resets. Count-only or unknown windows use an
unreported track, never a fabricated percent. Elapsed windows await update.

## Projects Center usage widget (T-302)

The global Projects Center seats one machine-wide harness usage widget. It
subscribes through `useUsage` to the same `UsageStore` as the monitor host,
usage details and CLI Proxy. Mounting another view does not add a poll loop.
There is no project-dashboard copy or project attribution of these quotas.

Claude, agy, Codex, GLM and OpenCode Go remain visible, including disabled,
unavailable, disconnected and loading states. Every account retains its own
quota windows and observation time. Incompatible allowances are never summed.
An elapsed reset is awaiting update, not a current percentage. A failed read
with retained observations is last-known evidence. Account identifiers,
credential generations and tokens are not displayed. Usage details opens the
existing account/settings view; no second usage cache or transport is created.

Focused monitor, store and widget tests enforce these rules. Test Lens
acceptance must use private state under the shared test-Lens lock; fixture
quota readings are labeled synthetic, never presented as vendor verification.
