---
name: lens-pages
description: Use when the person asks for an RCA, root cause analysis, post-mortem, plan, report, brief, runbook, decision paper or design review, or any longer page that people will read. Gives the form of each page and the writing rules used in Egregore Lens.
---

# Pages: RCAs, plans, reports and more

## Which form

Use the matching template in the **Templates** section below:

| Asked for | Template |
|---|---|
| Why something went wrong | RCA (`rca`) |
| How something will be built or done | Plan (`plan`) |
| What was found or measured | Report (`report`) |
| Short briefing for a person or an agent | Brief (`brief`) |
| Steps somebody follows again and again | Runbook (`runbook`) |
| A choice between options | Decision (`decision`) |
| A look at a design | Design review (`design-review`) |

Replace everything in double curly brackets. Leave out a section that has nothing to say.

## Writing rules

1. Title: plain words, sentence case, at most 60 characters. No date, ticket number or "RCA:" in it.
2. The conclusion comes first, then the reasons. A reader who stops after "Bottom line" must know what matters.
3. Short sentences and everyday words. Explain a special term once, when it first appears.
4. Keep file paths, commands and code out of the running text as far as possible. Put them in a last section, "Technical details".
5. Headings in sentence case, without code in them.
6. Say what is proven and what is assumed, and never mix the two. Quote the exact error line as evidence.
7. Never put passwords, tokens, keys or sign-ins in a page.

## For an RCA

- Impact: who could not do what, and for how long.
- Cause: the chain from what the person saw down to the real cause. Several causes are listed one by one. Also say why it was not noticed earlier.
- Timeline: times with the time zone.
- Fix: what was changed, how to undo it, and what will stop it from happening again.
- Verification: what was tried after the fix and what came out. If something was not tried, say so.
- Look for causes in the product and the way of working, not for a guilty person.

## Where it goes

Check first whether the command `lens-cmd` exists on this computer and Lens is running (works on Linux and Windows).

- If it connects, check your Nexus identity, check and save the page in the project, then send the link it prints.

      nexus --json whoami
      lens-cmd projects page check draft.md
      lens-cmd projects page save "$PROJECT_ID" reports --create-only < draft.md

  Use `plans` for plans and `reports` for RCAs and reports. Repair what the check refuses.

- It is unavailable (for example, Lens is closed or offline): save the page as a Markdown file in the project folder, `docs/reports/<short-title>.md` or `docs/plans/<short-title>.md`, and send the person the full path. Without a project, use the Downloads folder.

Read the page once more before you send it: is every number right, is anything claimed that you did not see yourself?

## Templates

### RCA (`rca`)

```markdown
# {{title}}

## Bottom line

Two or three sentences: what it is, what it means, what happens next.

## Impact

## Cause

## Timeline

## Fix

## Verification
```

### Plan (`plan`)

```markdown
# {{title}}

## Bottom line

Two or three sentences: what it is, what it means, what happens next.

## Goals

-

## Non-goals

-

## Design notes

## Tasks

- [ ]
```

### Report (`report`)

````markdown
# {{title}}

## Bottom line

Two or three sentences: what it is, what it means, what happens next.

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
````

### Brief (`brief`)

```markdown
# {{title}}

## Bottom line

Two or three sentences: what it is, what it means, what happens next.

## What changed

-

## What you need to do

-
```

### Runbook (`runbook`)

````markdown
# {{title}}

## Bottom line

Two or three sentences: what it is, what it means, what happens next.

## Run

```sh
```

## Undo

```sh
```

## Verify

- [ ]
````

### Decision (`decision`)

```markdown
# {{title}}

## Bottom line

Two or three sentences: what it is, what it means, what happens next.

## Question

## Options

## Recommendation

## Ruling
```

### Design review (`design-review`)

```markdown
# {{title}}

## Bottom line

Two or three sentences: what it is, what it means, what happens next.

## Design

## Findings

## Verdict
```
