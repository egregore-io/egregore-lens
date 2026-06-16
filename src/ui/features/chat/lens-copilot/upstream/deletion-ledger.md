# Deletion Ledger

Classifications:

- `KEEP_AS_IS`: pure renderer/helper with no runtime/provider authority.
- `ADAPT`: useful renderer/helper that needs Lens names, types, or styling.
- `HEAVY_ADAPT`: useful structure but provider/runtime coupling must be removed.
- `REFERENCE_ONLY`: copied for context and excluded from shipped exports.
- `DELETE`: removed from the Lens-owned module.

| Local file | Classification | Provider/runtime coupling removed | Lens replacement |
|---|---|---|---|
| `upstream/reference-only/CopilotChat.tsx.txt` | `REFERENCE_ONLY` | `useAgent`, `useCopilotKit`, run/connect/stop, suggestions, attachments runtime | `ChatContract` + existing `ChatPort` |
| `upstream/reference-only/CopilotPopup.tsx.txt` | `REFERENCE_ONLY` | Copilot shell ownership | Lens floating surfaces |
| `upstream/reference-only/CopilotSidebar.tsx.txt` | `REFERENCE_ONLY` | Copilot shell ownership | Lens workbench regions |
| `components/LensMessageView.tsx` | `HEAVY_ADAPT` | provider custom/activity hooks | Lens row renderer and registry |
| `components/LensToolCallsView.tsx` | `HEAVY_ADAPT` | `useRenderToolCall` | Lens render registry |
