---
date: 2026-05-31
status: active
topic: Owner index for remaining large UI islands
---

# 10 - UI Owner Index

This index records the remaining large UI files, their current responsibility,
their target owner, and the removal/split gate. It exists so large files are
not treated as permanent compatibility zones.

## App Pages

No active app-page UI islands remain after the Phase 9 split cleanup.

## Workbench Rails And Inspectors

No active rail or inspector UI islands remain after the Phase 9 split cleanup.

## Chat

| Current file                                | Current responsibility                                                   | Target owner                                         | Gate                                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `src/ui/features/chat/CodexChatHistory.tsx` | transcript virtualization, scroll state, row rendering, live row effects | `features/chat/history/*` and `features/chat/rows/*` | transcript shell, virtualization, scroll manager, and row composition split; no duplicate row modes |
| `src/ui/features/chat/rows/ToolCallRow.tsx` | tool row display, expandable body, command output rendering, tool menus  | `features/chat/rows/tool-call/*`                     | header, body, command output, and menu controls split; collapsed body remains virtual               |

## Shared Rendering

| Current file                            | Current responsibility                           | Target owner                                            | Gate                                                                                 |
| --------------------------------------- | ------------------------------------------------ | ------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `src/ui/components/PretextMarkdown.tsx` | markdown/pretext frame rendering and decorations | `ui/components/pretext/*` or design rendering primitive | frame layout, block decorations, and markdown renderer split without feature imports |

## Completed Splits

| Original file                                           | Extracted owners                                                                                                                                                                                          | Evidence                                                                                                                                                        |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/ui/workbench/chrome/AppHeader.tsx`                 | `chrome/header/HeaderIcons.tsx`, `HeaderNavigationControls.tsx`, `HeaderModelControls.tsx`, `HeaderSideControls.tsx`, `HeaderScaffoldControls.tsx`, `MarketplaceHeaderControls.tsx`, `SessionDetailsModal.tsx`, `useHeaderNavigation.ts`, `useSessionDetailsModal.tsx` | `AppHeader.tsx` is under the large-file threshold and header submodules own navigation, model/profile, side-panel, scaffold, marketplace, and session-detail concerns |
| `src/ui/features/chat/CodexChatHistory.tsx`             | `history/CodexTurnRenderer.tsx`, `MeasuredCodexTurn.tsx`, `AuxiliaryBubbleRow.tsx`, `EmptyState.tsx`, `ThinkingDots.tsx`, `layoutEstimates.ts`, `turnBuilder.ts`, `types.ts`, `viewport.ts`               | `CodexChatHistory.tsx` is under the large-file threshold; row rendering, measurement, layout estimates, turn shaping, and viewport helpers have separate owners |
| `src/ui/features/chat/rows/ToolCallRow.tsx`             | `rows/tool-call/DisclosureBody.tsx`, `FriendlyView.tsx`, `RawView.tsx`, `RawViewMenu.tsx`, `ShellView.tsx`, `toolKinds.ts`, `toolTargets.ts`, `types.ts`, `values.ts`, `xml.ts`                           | `ToolCallRow.tsx` is under the large-file threshold; collapsed bodies are owned by `DisclosureBody` and return `null` when unmounted                            |
| `src/ui/extensions/action-board/ActionBoardSurface.tsx` | `ActionBoardAssistantBar.tsx`, `ActionBoardDetail.tsx`, `ActionBoardShared.tsx`, `ActionBoardViews.tsx`, `actionBoardModel.ts`, `actionBoardStore.ts`, `actionBoardAssistant.ts`, `ui/extensions/host.ts` | Action Board surface is split; runtime and storage access route through extension host APIs                                                                     |
| `src/ui/features/projects/ProjectsRail.tsx`             | `projects/CreateProjectModal.tsx`, `ProjectRailNav.tsx`, `projectRailData.ts`, `projectRailSlots.tsx`, `projectRailFolders.ts`, `projectRailUtils.ts`, `usePinnedSessions.ts`, `projects/rail/*`, including `ProjectsRailSections.tsx`, `useProjectsRailModel.ts`, and `useProjectRailData.ts` | `ProjectsRail.tsx` is under the large-file threshold; data/actions, archive loading, rail sections, nav groups, and contribution routing have focused owners |
| `src/ui/features/app-pages/MarketplacePage.tsx`         | `marketplace/model/constants.ts`, `model/navigation.ts`, `model/profileHelpers.ts`, `model/selectors.ts`, `model/types.ts`, `model/useMarketplacePageModel.ts`, `model/actions.ts`, `model/agentActions.ts`, `model/overseerActions.ts`, `model/scaffoldActions.ts`, `CatalogWidgets.tsx`, `overseerTemplates.ts`, `ProfilesCatalog.tsx`, `ScaffoldsMarketplace.tsx`, `editors/AuxiliaryRows.tsx`, `editors/OverseerRuntimePage.tsx`, `editors/OverseerProfilePage.tsx`, `editors/ScaffoldProfilePage.tsx` | Marketplace render shell is under the large-file threshold; page model, navigation, selectors, and domain actions now have focused owners |
| `src/ui/features/app-pages/SettingsPage.tsx`            | `settings/AppearancePage.tsx`, `ArchivedChatsPage.tsx`, `SettingsPanels.tsx`, `AgentProfilePage.tsx`, `agent-profile/useAgentProfilePageModel.ts`, `agent-profile/types.ts`, `controls.tsx`, `settings/profile/*` including `profile/cache.ts` | Settings and agent profile render shells are under the large-file threshold; state/actions, profile sections, cache, and utilities have focused owners |
| `src/ui/features/context-explorer/ContextExplorerSurface.helpers.tsx` | `context-explorer/helpers/dashboard.ts`, `debug.ts`, `overseer.ts`, `payloads.ts`, `tokenStats.ts`, `traces.ts`, `types.ts`, `values.ts`, plus `helpers/index.ts` | The catch-all helper file was deleted; helper contracts are grouped by concern under `context-explorer/helpers` |

## Active Extractions

Only shared rendering extraction remains active.
