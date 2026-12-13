import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { AppearancePage } from "./AppearancePage";
import { ArchivedChatsPage } from "./ArchivedChatsPage";
import { JobRolesPage } from "./JobRolesPage";
import { PluginsSettings } from "./PluginsSettings";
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
  "job-roles": JobRolesPage,
  plugins: PluginsSettings,
} as const;

const nativeSettingsContributions: readonly SettingsContribution[] = [
  {
    id: "core.job-roles",
    owner: "core",
    title: "Job roles",
    description:
      "Roles describe what an agent is for. They never limit what it can do.",
    category: "core",
    keywords: ["job roles", "roles", "agents", "metadata"],
    route: { pageId: "job-roles" },
    rail: { label: "Job roles", icon: "job-roles", order: 32 },
    dataBoundary: { kind: "local" },
    render: { componentId: "job-roles" },
  },
  {
    id: "core.plugins",
    owner: "core",
    title: "Plugins",
    description: "Installed plugins, their interfaces, and access decisions.",
    category: "core",
    keywords: ["plugins", "extensions", "permissions", "interfaces"],
    route: { pageId: "plugins" },
    rail: { label: "Plugins", icon: "Puzzle", order: 35 },
    dataBoundary: { kind: "plugin" },
    render: { componentId: "plugins" },
  },
  {
    id: "core.appearance",
    owner: "core",
    title: "Appearance",
    description: "Theme, color, and type for the Lens workbench.",
    category: "core",
    keywords: ["theme", "font", "color"],
    route: { pageId: "appearance" },
    rail: { label: "Appearance", icon: "Palette", glyph: "\u25a6", order: 10 },
    dataBoundary: { kind: "local" },
    render: { componentId: "appearance" },
  },
  {
    id: "core.context",
    owner: "core",
    title: "Context Explorer",
    description: "Control the context budget and what Lens projects into each turn.",
    category: "core",
    keywords: ["context", "inspector"],
    route: { pageId: "context" },
    rail: { label: "Context Explorer", icon: "FileSearch", glyph: "\u2317", order: 20 },
    dataBoundary: { kind: "local" },
    render: { componentId: "context" },
  },
  {
    id: "core.archived",
    owner: "core",
    title: "Archived chats",
    description: "Restore or permanently delete sessions you\u2019ve archived.",
    category: "history",
    keywords: ["archive", "history", "delete"],
    route: { pageId: "archived" },
    rail: { label: "Archived chats", icon: "Archive", glyph: "\u25c7", order: 30 },
    dataBoundary: { kind: "runtime" },
    render: { componentId: "archived" },
  },
  {
    id: "core.experimental",
    owner: "core",
    title: "Experimental",
    description: "Unstable features. Enable at your own risk.",
    category: "core",
    keywords: ["experimental", "labs"],
    route: { pageId: "experimental" },
    rail: { label: "Experimental", icon: "FlaskConical", glyph: "\u2699", order: 40 },
    dataBoundary: { kind: "local" },
    render: { componentId: "experimental" },
  },
];

export function registerNativeSettingsContributions(): void {
  for (const contribution of nativeSettingsContributions) {
    if (!egregoreChatEnabled && contribution.id === "core.archived") continue;
    if (getSettingsContributionById(contribution.id)) continue;
    registerSettingsContribution(contribution);
  }
}
