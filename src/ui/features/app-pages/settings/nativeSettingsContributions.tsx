import { AppearancePage } from "./AppearancePage";
import { ArchivedChatsPage } from "./ArchivedChatsPage";
import {
  ContextExplorerSettingsPage,
  ExperimentalPage,
} from "./SettingsPanels";
import {
  getSettingsContributionById,
  registerSettingsContribution,
  type SettingsContribution,
} from "./settingsContribution";

export const nativeSettingsRenderers = {
  appearance: AppearancePage,
  archived: ArchivedChatsPage,
  context: ContextExplorerSettingsPage,
  experimental: ExperimentalPage,
} as const;

const nativeSettingsContributions: readonly SettingsContribution[] = [
  {
    id: "core.appearance",
    owner: "core",
    title: "Appearance",
    category: "core",
    keywords: ["theme", "font", "color"],
    route: { pageId: "appearance" },
    rail: { label: "Appearance", icon: "Palette", order: 10 },
    dataBoundary: { kind: "local" },
    render: { componentId: "appearance" },
  },
  {
    id: "core.context",
    owner: "core",
    title: "Context Explorer",
    category: "core",
    keywords: ["context", "inspector"],
    route: { pageId: "context" },
    rail: { label: "Context Explorer", icon: "FileSearch", order: 20 },
    dataBoundary: { kind: "local" },
    render: { componentId: "context" },
  },
  {
    id: "core.archived",
    owner: "core",
    title: "Archived chats",
    category: "history",
    keywords: ["archive", "history", "delete"],
    route: { pageId: "archived" },
    rail: { label: "Archived chats", icon: "Archive", order: 30 },
    dataBoundary: { kind: "runtime" },
    render: { componentId: "archived" },
  },
  {
    id: "core.experimental",
    owner: "core",
    title: "Experimental",
    category: "core",
    keywords: ["experimental", "labs"],
    route: { pageId: "experimental" },
    rail: { label: "Experimental", icon: "FlaskConical", order: 40 },
    dataBoundary: { kind: "local" },
    render: { componentId: "experimental" },
  },
];

export function registerNativeSettingsContributions(): void {
  for (const contribution of nativeSettingsContributions) {
    if (getSettingsContributionById(contribution.id)) continue;
    registerSettingsContribution(contribution);
  }
}
