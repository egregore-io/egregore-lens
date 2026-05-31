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

| Current file                                    | Current responsibility                                                     | Target owner                                                        | Gate                                                                                                  |
| ----------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `src/ui/features/app-pages/MarketplacePage.tsx` | profile/scaffold marketplace page state, filters, editors, and chrome      | `features/app-pages/marketplace/*` plus `ProfileManagerPort`        | split into page shell, catalog views, profile editor, scaffold editor, filters; no raw bridge imports |
| `src/ui/features/app-pages/SettingsPage.tsx`    | settings routes, archive views, agent profile editing, appearance controls | `features/app-pages/settings/*` plus settings/session/profile ports | split into route shell and focused panels; appearance writes through foundation variables             |

## Workbench Rails And Inspectors

| Current file                                                          | Current responsibility                                                      | Target owner                                                                   | Gate                                                                                |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `src/ui/features/projects/ProjectsRail.tsx`                           | sessions/projects rail, rail menus, project tree, extension rail resolution | `features/projects/*` plus generic rail contribution primitives                | rail is contribution-driven; project/session tree and menus split                   |
| `src/ui/features/context-explorer/ContextExplorerSurface.tsx`         | PACT/context explorer shell, filtering, virtual display, inspector actions  | `features/context-explorer/*` plus context explorer port                       | shell, selectors, tree rows, detail panes, and actions split                        |
| `src/ui/features/context-explorer/ContextExplorerSurface.helpers.tsx` | helper renderers and tree row utilities for context explorer                | `features/context-explorer/rendering/*` and `features/context-explorer/tree/*` | helpers are grouped by display concern and no longer act as a second component file |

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

## Active Extractions

| Original file                                                         | Extracted owners                                                                                                                                                                                                                                                                                                                    | Remaining gate                                                                                                                        |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `src/ui/features/app-pages/MarketplacePage.tsx`                       | `marketplace/constants.ts`, `navigation.ts`, `profileHelpers.ts`, `selectors.ts`, `CatalogWidgets.tsx`, `overseerTemplates.ts`, `ProfilesCatalog.tsx`, `ScaffoldsMarketplace.tsx`, `editors/AuxiliaryRows.tsx`, `editors/OverseerRuntimePage.tsx`, `editors/OverseerProfilePage.tsx`, `editors/ScaffoldProfilePage.tsx`, `types.ts` | extract remaining page-shell state/actions; app-page raw interactive controls have moved to Lens primitives |
| `src/ui/features/app-pages/SettingsPage.tsx`                          | `settings/AppearancePage.tsx`, `ArchivedChatsPage.tsx`, `SettingsPanels.tsx`, `AgentProfilePage.tsx`, `controls.tsx`, `settings/profile/*` including `profile/cache.ts`                                                                                                                                                             | split remaining agent profile actions into focused owners; app-page raw interactive controls have moved to Lens primitives |
| `src/ui/features/context-explorer/ContextExplorerSurface.tsx`         | `context-explorer/runtimeViews.tsx`, `debugViews.tsx`, `dashboardViews.tsx`, `ContextExplorerSurface/header.tsx`, `ContextExplorerSurface/tabs.tsx`                                                                                                                                                                                 | split remaining surface state/actions; header/tab/copy controls now use Lens primitives                                               |
| `src/ui/features/context-explorer/ContextExplorerSurface.helpers.tsx` | `context-explorer/jsonTree.tsx`, `pactTree.tsx`, `overseerViews.tsx`, `analysis/contextComparison.ts`, `analysis/pactFormatting.ts`, `analysis/tokenAccounting.ts`                                                                                                                                                                  | split remaining utility helpers by concern                                                                                            |
| `src/ui/features/projects/ProjectsRail.tsx`                           | `projects/CreateProjectModal.tsx`, `ProjectRailNav.tsx`, `projectRailData.ts`, `projectRailSlots.tsx`, `projectRailFolders.ts`, `projectRailUtils.ts`, `usePinnedSessions.ts`, `projects/rail/*`, including `ProjectsRailSections.tsx`                                                                                             | move remaining rail actions into slot-owned action ports                                                                              |
