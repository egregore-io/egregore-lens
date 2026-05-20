# Action Board Assistant

The Action Board aided capture bar is a real Lens agent entrypoint. It is not a
local text parser and it should not grow into a second task runtime.

It uses a small saved agent/profile pair to turn natural-language capture into
structured Action Board item patches, then Action Board applies those patches
through its own item store.

## User Flow

1. Open Action Board.
2. Click the circular `+`.
3. Choose `Aided`.
4. Type natural task text into the focused composer.
5. Submit.
6. The Action Board assistant returns structured action items.
7. Action Board creates the items and opens the first created item in the right
   detail drawer.

Clicking outside the aided composer dismisses it without creating items.

## Runtime Shape

The aided composer follows the existing Lens runtime path:

```text
Action Board aided composer
  -> ensure Action Board Assistant profile
  -> ensure Action Board Assistant agent
  -> startAgentTestRun(agent_id, prompt)
  -> Egregore session runner / provider call
  -> turn_complete event
  -> parse assistant JSON
  -> create Action Board items
```

Current implementation details:

- Profile id: `lens-action-board-assistant`
- Agent id: `lens-action-board-assistant`
- Profile name: `Action Board Assistant`
- Agent short code: `ABA`
- Provider: copied from the active Lens runtime profile
- Scaffolds: none
- Reasoning effort: low
- Tool hops: `0`

The provider comes from the active profile so the assistant works with whatever
runtime model the user has already configured.

## Assistant Contract

The assistant must return JSON only. No markdown fences, no prose, no chatty
explanation.

```json
{
  "actions": [
    {
      "title": "required short title",
      "description": "optional detail",
      "owner": "unassigned",
      "executionMode": "manual",
      "priority": "medium",
      "source": "lens",
      "project": "",
      "egregoreProjectId": "",
      "assignee": "",
      "labels": [],
      "dueDate": "",
      "repo": "",
      "repoUrl": "",
      "branch": "",
      "linkedFile": "",
      "linkedPullRequest": "",
      "linkedIssue": "",
      "linearKey": "",
      "linearUrl": ""
    }
  ]
}
```

Allowed values:

- `owner`: `unassigned`, `human`, `agent`, `mixed`
- `executionMode`: `manual`, `assist_in_chat`, `run_in_background`
- `priority`: `low`, `medium`, `high`
- `source`: `lens`, `linear`

Date fields should use ISO `YYYY-MM-DD` when present. Unknown values should be
empty strings rather than guessed.

## Prompt Input

The prompt sent to the assistant is JSON:

```json
{
  "request": "create release checklist, agent should update docs",
  "currentFilter": "all",
  "today": "2026-05-20",
  "projects": [
    { "id": "project-id", "name": "Project name" }
  ]
}
```

Projects are supplied so the assistant can set `egregoreProjectId` when a task
matches a real Lens project.

## Extension Guidance

Extensions that want similar aided capture should reuse the same pattern:

1. Define a narrow assistant profile with explicit output instructions.
2. Define a saved agent that references that profile.
3. Start a real agent run through the sessions API.
4. Wait for `turn_complete`.
5. Parse and validate the assistant output.
6. Apply the result through the extension's normal command/store path.

Do not let the assistant mutate extension state directly. It proposes patches;
the extension owns validation and persistence.

## IPC Calls

Current frontend calls:

- `getActiveProfile()`
- `saveProfileBundle(...)`
- `saveAgent(...)`
- `startAgentTestRun(agent_id, prompt)`
- `onTurnComplete(...)`

The aided flow requires the real Lens bridge. The Vite browser can render the
UI, but provider-backed aided capture needs the Tauri/Electron bridge.

## Future Exposed Surface

This should become an explicit reusable helper rather than extension-specific
glue:

```ts
runStructuredAssistant({
  profile: AssistantProfileSpec,
  agent: AssistantAgentSpec,
  input: unknown,
  schema: JsonSchema,
  timeoutMs: number,
}): Promise<unknown>
```

Action Board can then use that helper, and other extensions can expose their
own structured assistants without copying the lifecycle code.
