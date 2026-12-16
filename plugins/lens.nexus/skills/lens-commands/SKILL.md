---
name: lens-commands
description: Send Lens a structured command over Nexus instead of prose: ask the operator questions with options, grab their attention when blocked, or read/reply to a Lens comment thread.
---

# Lens commands

Script beside this file: `lens_command.py` (run with `python3 -I`). It prints a command for you to send via Nexus; it never sends anything itself.

| Command | Does |
|---|---|
| `ask` | Prints an `ask-user` command: 1-4 questions, 2-4 options each, shown as one card. |
| `thread history <id>` | Shows a Lens comment thread (`T-63/TH-1`, `TH-7`) with full context and entries. |
| `thread reply <id> --who <you>` | Adds your reply (stdin) to that thread. |

Flags: `python3 -I lens_command.py <command> --help`.

## Ask the operator

1. `python3 -I <this folder>/lens_command.py ask --source <you> --file questions.json`
2. Send the printed line, unchanged and alone, as a normal Nexus message.

`questions.json`:

```json
{"questions": [{"header": "Deploy", "question": "Ship the candidate tonight?",
  "options": [{"label": "Yes (Recommended)", "description": "Tests are green"},
              {"label": "Wait for review"}]}]}
```

For one question: `ask --source <you> --header Deploy --question "Ship tonight?" --option "Yes (Recommended)" --option "Wait"` (Lens adds Other and Skip itself).

Answers arrive as `[lens_ask_user <id> · answers]` with an `answers` JSON block (`· declined` if dismissed). A `[lens_ask_user <id> · question <qid>]` reply discusses one question; keep that marker on line 1 of your answer.

## Request the operator's attention

When blocked on the operator (a decision, install, sign-in, or question only they can answer), call `action_board__request_attention` (or `lens attention request`) instead of only writing it in chat:

- `type`: `decision` (`link` e.g. `D-<n>`), `conversation` (chat `link`, `sessionId`, `messageId`), or `action` (`command` + optional `cwd`, or `signInUrl`).
- Pass a short `reason` and a `link` (optional `dedupeKey` for recurring checks).
- Call `action_board__resolve_attention` (or `lens attention resolve`) once unblocked.

## Link a Nerve Center page or report

Use canonical Lens URIs instead of `file://` paths:

```markdown
[Page title](lens://project/<project_id>/<kind>/<slug>)
```

`<kind>` is `plans`, `docs`, or `reports`; `<slug>` omits `.md` (optional `#<heading>`). `scripts/lens-cli projects page save` returns this in its JSON `link` field.
