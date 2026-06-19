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

## Cutover Status

`LensChatHistory` is the only chat renderer. All surfaces (main docked chat,
floating overlay, floating fleet window, archived chats) render through it.
The legacy renderer and height-estimation machinery have been deleted. The
existing Lens `Composer`, control-request dock, and readonly banner remain owned
by `ChatSurface`.
