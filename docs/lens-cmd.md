# Lens board and discussion commands

Use `lens-cmd` from the active release. Run `lens-cmd --help` for command groups.

Run these commands with Lens open. Put `--home PATH` before the group to
select a particular profile. By default Lens follows the active
`${XDG_STATE_HOME:-~/.local/state}/lens-lane-tools/data-home` symlink when
present. If `LENS_DATA_HOME` or `EGREGORE_LENS_DATA_HOME` disagrees with it,
the CLI requires an explicit `--home` and warns about the difference.

## Projects and tickets

Use `lens-cmd projects ticket` for project work. Lens uses the caller verified
by the running Nexus. Run `nexus --json whoami` in the same session to check
your identity. If verification fails, reconnect to Nexus and check again
before retrying the write.

Examples assume a project named Lens and an existing ticket `$TICKET`.

```sh
lens-cmd projects ticket list --status done --json
lens-cmd projects ticket show "$TICKET" --links --json
lens-cmd projects ticket search "export"
lens-cmd projects ticket create --project Lens --type feature --title "Export results" < description.txt
lens-cmd projects ticket create --parent "$TICKET" --type issue --title "Check export headers" < description.txt
lens-cmd projects ticket project "$TICKET" Lens
lens-cmd projects ticket update "$TICKET" "Export headers checked"
lens-cmd projects ticket link "$TICKET" relates_to "$OTHER_TICKET"
lens-cmd projects ticket link-work "$TICKET" branch feat/export-results
lens-cmd projects ticket link-work "$TICKET" worktree /tmp/export-results
lens-cmd projects ticket reattribute feat/export-results "$OTHER_TICKET" --from "$TICKET"
lens-cmd projects ticket done-check "$TICKET" no --note "Checking empty exports"
lens-cmd projects ticket review "$TICKET" pass --round "$ROUND"
```

Give a nonblank title, a type (`issue`, `bug`, `feature`, `idea`, `research`,
`other`) and a named project. Omit `--project` to use the first configured
value from `LENS_PROJECT_ID`, `LENS_PROJECT`, `NEXUS_PROJECT`. A subtask
inherits its parent's project ahead of these defaults. Lens prints the
selected project. Use `project` to repair a ticket with no project before
adding a subtask. A missing project lists valid names. Unknown names produce
nearby matches. For duplicate candidates, inspect the suggested tickets and
choose an update, a link or a reason for distinct work.

`link` relates two tickets. `link-work` records an existing branch name or
absolute worktree path on a ticket. It makes no Git changes. `reattribute`
moves existing evidence. See the [board contract](contracts/action-board-store.md#done-check-requests)
for the review and merge rules.

## General Action Board items

Use `lens-cmd task-board` for general actions and reminders. Its options come
from the bundled Action Board tool schemas. Run a verb with `--help` for
the full set. Use the item reference returned by creation in place of `$ITEM`.

```sh
lens-cmd task-board list
lens-cmd task-board create --title "Renew subscription" --due-date 2027-01-01
lens-cmd task-board get "$ITEM"
lens-cmd task-board update "$ITEM" --title "Renew annual subscription"
lens-cmd task-board label "$ITEM" --action add --label billing
lens-cmd task-board comment "$ITEM" --body "Check invoice"
lens-cmd task-board add-update "$ITEM" --kind note --body "Invoice received"
lens-cmd task-board link "$ITEM" --document-kind url --target https://example.org/invoice
lens-cmd task-board close "$ITEM" --note "Renewed"
lens-cmd task-board delete "$ITEM"
lens-cmd task-board request-attention --type decision --reason "Choose a plan" --link https://example.org/plans
lens-cmd task-board resolve-attention --id "$ATTENTION_ID"
```

Use `--parent-id` on create or update to attach an item to a top-level
general item in the same project. Both may have no project.

Use `--scheduled-start` and `--scheduled-end` to schedule work.
Deleting an item with discussions requires explicit `--delete-threads`.

## Discussions

```sh
lens-cmd thread history "$TICKET/TH-4"
lens-cmd thread reply D-12/TH-3 "I checked the alternatives."
lens-cmd thread reply TH-5 < reply.txt
```

`projects thread` accepts the same commands. See the
[discussion contract](contracts/comment-threads.md#agent-side-thread-helper)
for references, attribution and output. If a write disconnects, check the
record before trying again. Each accepted reply appends a new comment.
