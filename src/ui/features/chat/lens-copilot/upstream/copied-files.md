# Copied Files Ledger

| Upstream file | Local file | Classification | Notes |
|---|---|---|---|
| `packages/react-core/src/v2/components/chat/CopilotChatView.tsx` | `components/LensChatView.tsx` | `ADAPT` | shell layout and slots |
| `packages/react-core/src/v2/components/chat/CopilotChatInput.tsx` | `components/LensChatInput.tsx` | `ADAPT` | composer ergonomics |
| `packages/react-core/src/v2/components/chat/CopilotChatMessageView.tsx` | `components/LensMessageView.tsx` | `HEAVY_ADAPT` | provider hooks removed in Task 5 |
| `packages/react-core/src/v2/components/chat/CopilotChatAssistantMessage.tsx` | `components/LensAssistantMessage.tsx` | `ADAPT` | tool view replaced |
| `packages/react-core/src/v2/components/chat/CopilotChatUserMessage.tsx` | `components/LensUserMessage.tsx` | `ADAPT` | attachment types replaced |
| `packages/react-core/src/v2/components/chat/CopilotChatReasoningMessage.tsx` | `components/LensReasoningMessage.tsx` | `ADAPT` | Lens reasoning row support |
| `packages/react-core/src/v2/components/chat/CopilotChatToolCallsView.tsx` | `components/LensToolCallsView.tsx` | `HEAVY_ADAPT` | `useRenderToolCall` removed in Task 6 |
| `packages/react-core/src/v2/components/chat/CopilotChatSuggestionView.tsx` | `components/LensSuggestionView.tsx` | `ADAPT` | suggestion type replaced |
| `packages/react-core/src/v2/components/chat/CopilotChatSuggestionPill.tsx` | `components/LensSuggestionPill.tsx` | `ADAPT` | styling replaced |
| `packages/react-core/src/v2/components/chat/CopilotChatAttachmentQueue.tsx` | `components/LensAttachmentQueue.tsx` | `ADAPT` | visual queue only |
| `packages/react-core/src/v2/components/chat/CopilotChatAttachmentRenderer.tsx` | `components/LensAttachmentRenderer.tsx` | `ADAPT` | Lens artifact types |
| `packages/react-core/src/v2/components/chat/normalize-auto-scroll.ts` | `components/normalize-auto-scroll.ts` | `KEEP_AS_IS` | pure helper |
| `packages/react-core/src/v2/components/chat/scroll-element-context.ts` | `components/scroll-element-context.ts` | `KEEP_AS_IS` | React context only |
| `packages/react-core/src/v2/components/chat/last-user-message-context.ts` | `components/last-user-message-context.ts` | `KEEP_AS_IS` | React context only |
| `packages/react-core/src/v2/components/chat/CopilotChat.tsx` | `upstream/reference-only/CopilotChat.tsx.txt` | `REFERENCE_ONLY` | runtime controller, not compiled |
| `packages/react-core/src/v2/components/chat/CopilotPopup.tsx` | `upstream/reference-only/CopilotPopup.tsx.txt` | `REFERENCE_ONLY` | shell owned by Lens, not compiled |
| `packages/react-core/src/v2/components/chat/CopilotSidebar.tsx` | `upstream/reference-only/CopilotSidebar.tsx.txt` | `REFERENCE_ONLY` | shell owned by Lens, not compiled |
