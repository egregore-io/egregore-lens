# Design Utilities

Use `formatRelativeTime` for compact recency labels such as `now`, `2m`,
`3h`, and `4d`. Configure `dateFallbackAfterDays` when a surface should switch
older timestamps to the locale date, and pass caller-specific missing or invalid
fallbacks instead of re-implementing the formatter inside a surface.
