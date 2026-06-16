# Lens Copilot Chat

`lens-copilot` is a Lens-owned chat renderer derived from selected MIT-licensed
CopilotKit chat UI files.

It is not a CopilotKit runtime integration.

Runtime authority remains with:

- Egregore `SessionRunner`
- PACT/display-shape committed transcript
- Lens AG-UI reader and row sink
- Lens `ChatPort` / `ChatContract`
- Egregore tools, scaffolds, and control requests

This module may render state and forward user intents through passed contracts.
It must not own messages, runs, threads, tools, context, transport, or provider
state.

Boundary checks:

```bash
rg -n --glob '!README.md' --glob '!THIRD_PARTY_NOTICES.md' --glob '!upstream/**' "useCopilotKit|useAgent|CopilotKitProvider|AbstractAgent|RunHandler|runtimeUrl|selfManagedAgents|useRenderToolCall|useRenderCustomMessages|useRenderActivityMessage|useCopilotMessagesContext|useCopilotChatConfiguration|CopilotMessagesContext" src/ui/features/chat/lens-copilot
rg -n --glob '!README.md' --glob '!THIRD_PARTY_NOTICES.md' --glob '!upstream/**' "@copilotkit/" src/ui/features/chat/lens-copilot package.json
```

## Current Cutover Status

The main chat transcript is now rendered by `LensChatHistory` (this module's public
export) with no feature flag. It virtualizes the turn list via `@tanstack/react-virtual`,
reuses the Lens `renderCodexTurn` renderers, lands at the bottom on open, and sticks to
bottom while streaming. The existing Lens `Composer`, control-request dock, and readonly
banner remain owned by `ChatSurface`.

Still on the legacy `CodexChatHistory` (future cut): the floating/fleet window, the
floating overlay, archived chats (compact), and the mock. `CodexChatHistory` is deleted
only once those migrate.
