---
name: lens-commands
description: Use lens-cmd for tickets, general items, operator attention, comments and pages. Ask structured questions over Nexus.
---

# Lens commands

Use the release's `lens-cmd` with Lens running. Check `--help` on a verb. Lens uses the caller verified by the running Nexus. Run `nexus --json whoami` in the same session to check your identity.

## Project tickets

```sh
lens-cmd projects ticket list --status done --json
lens-cmd projects ticket show "$TICKET" --links
lens-cmd projects ticket create --project Lens --type bug --title "Repair export" < description.txt
lens-cmd projects ticket project "$TICKET" Lens
lens-cmd projects ticket link-work "$TICKET" branch "$BRANCH"
lens-cmd projects ticket link-work "$TICKET" worktree "$PWD"
```

Require a title, type and existing named project. Use `--parent "$TICKET"` to inherit its project. `link` relates tickets. `reattribute` moves existing evidence. Answer an active request with `lens-cmd projects ticket done-check "$TICKET" yes` to request review or `no` to continue. When a ticket goes to review, always name who is asked: `lens-cmd projects ticket status "$TICKET" in_review --reviewer "$AGENT"`, or `--reviewer you` for the operator. The assigned reviewer uses `lens-cmd projects ticket review "$TICKET" pass --round "$ROUND"` or `reject`.

## General items and attention

Use `lens-cmd task-board` for general items. Use `list`, `get`, `create`, `update`, `label`, `comment`, `add-update`, `link`, `close` or `delete`. Schedule reminders with `--due-date`.

When blocked on the operator, call `action_board__request_attention` or `lens-cmd attention request`. Give a short `--reason` and `--type decision` or `conversation` with `--link`, or `--type action` with `--command` or `--sign-in-url`. Once unblocked use `action_board__resolve_attention` or `lens-cmd attention resolve --id "$ID"`.

## Discussions and pages

```sh
lens-cmd thread history "$TICKET/TH-4"
lens-cmd thread reply "$TICKET/TH-4" < reply.txt
```

Use `D-12/TH-3` for a decision or `TH-5` for a file. Share the JSON `link` returned by `lens-cmd projects page save` (a `lens://project/...` URI).

## Ask the operator

For a Nexus question card, run `lens-cmd ask` (works offline on Linux and Windows) and send its printed line alone, unchanged, via Nexus.

```sh
lens-cmd ask --source "$NEXUS_NAME" --header Deploy --question "Ship tonight?" --option Yes --option Wait
```

For 1–4 questions with 2–4 options each use `--file questions.json`. Lens adds Other and Skip. Answers arrive as `[lens_ask_user <id> · answers]` with JSON or `· declined`. Keep any question discussion marker on line 1 of your reply.

Example `questions.json`

```json
{"questions":[{"header":"Deploy","question":"Ship tonight?","options":[{"label":"Yes","description":"Tests passed"},{"label":"Wait"}]}]}
```

For conversation requests, include `--session-id` and `--message-id` when available. Reuse a stable `--dedupe-key` for recurring attention requests.
