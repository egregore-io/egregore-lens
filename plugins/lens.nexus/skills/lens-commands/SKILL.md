---
name: lens-commands
description: Send Lens a structured command over Nexus instead of prose. Use it to ask the operator one or several questions with options (Lens shows them as one card and sends the answers back), and to read or answer a Lens comment thread a message points you to. Later commands (file a report, record a decision) will be listed here.
---

# Lens commands

One script beside this file: `lens_command.py`. Run it with `python3 -I`. It prints a command for you to send with your normal Nexus send; it never sends anything itself.

| Command | Does |
|---|---|
| `ask` | Prints an `ask-user` command: 1-4 questions, 2-4 options each, shown as one card. |
| `thread history <id>` | Shows a Lens comment thread (`T-63/TH-1`, `TH-7`): first the whole context (file, lines, quoted text, reply command), then each entry. Comment messages are kept short; read this when you need more. |
| `thread reply <id> --who <you>` | Adds your reply (text on stdin) to that thread. |

Detail and every flag: `python3 -I lens_command.py <command> --help`.

## Ask the operator

1. `python3 -I <this folder>/lens_command.py ask --source <your name> --file questions.json`
2. Send the printed line, unchanged and alone, as an ordinary message to the operator, in the conversation or channel you are working in.

`questions.json` is what the `lens_ask_user` tool takes:

```json
{"questions": [{"header": "Deploy", "question": "Ship the candidate tonight?",
  "options": [{"label": "Yes (Recommended)", "description": "Tests are green"},
              {"label": "Wait for review"}]}]}
```

For one question you can skip the file: `ask --source <you> --header Deploy --question "Ship tonight?" --option "Yes (Recommended)" --option "Wait"`. Lens adds Other and Skip itself; do not.

Answers come back as an ordinary message whose first line is `[lens_ask_user <id> · answers]`, then one `Header: answer` line each and an `answers` JSON block keyed by question id (skipped questions are absent). `· declined` means the operator dismissed them. A message starting `[lens_ask_user <id> · question <qid>]` is the operator discussing one question: answer with a message whose first line is that same marker.

## Link a Nerve Center page or report in chat

When linking a project plan, doc, or report in chat, use the canonical Lens URI instead of a raw `file://` path:

```markdown
[Page title](lens://project/<project_id>/<kind>/<slug>)
```

- `<project_id>`: immutable project ID (survives project renames).
- `<kind>`: `plans`, `docs`, or `reports`.
- `<slug>`: page slug without `.md` (survives title edits; optional `#<heading>` fragment allowed).

`scripts/lens-cli projects page save` returns this canonical URI in its JSON `link` field. Lens opens it directly in the right project's Nerve Center reader on desktop and phone, including from quoted messages.
