---
template: report
section: reports
plugins: [action-board]
status: draft
ticket: {{ticket}}
date: {{date}}
---

# {{title}}

<BottomLine />

## Summary

- **Key finding (Severity):** What is wrong, how bad, and what we do first.

## Findings

### Finding title

One line on what goes wrong and its impact.

```text
user action -> renderer -> bridge -> backend -> bus -> DB  [BREAK: where it fails]
```

- **Key number:** Measured metric with clear scale.
- **Fix:** Concrete fix and target channel.

## Fix order

1. Highest-priority fix first.

## Evidence

| ID | Finding | Evidence | Severity | Fix target |
|---|---|---|---|---|
| F-1 | Summary | file:line or live metric | Critical | Proper channel or fix |
