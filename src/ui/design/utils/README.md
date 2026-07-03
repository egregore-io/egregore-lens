# Design Utilities

Use `formatRelativeTime` for compact recency labels such as `now`, `2m`,
`3h`, and `4d`. Configure `dateFallbackAfterDays` when a surface should switch
older timestamps to the locale date, and pass caller-specific missing or invalid
fallbacks instead of re-implementing the formatter inside a surface.

Use `formatDuration` for elapsed counters such as `0m 5s`, `1m 30s`, and
reasoning receipts such as `45s` or `<1s`. Pass `underMinute: "seconds"` when
zero-minute copy would read too loudly in a receipt.
