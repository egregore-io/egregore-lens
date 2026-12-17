import type { ComponentType } from "react";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { PREVIEW_BUILD } from "@/ui/features/editor/vimSettings";
import { settingsRowId } from "./controls";
import type { NativeSettingsRenderProps } from "./nativeSettingsTypes";
import { AppearancePage } from "./AppearancePage";
import { ArchivedChatsPage } from "./ArchivedChatsPage";
import { JobRolesPage } from "./JobRolesPage";
import {
  ContextExplorerSettingsPage,
  ExperimentalPage,
} from "./SettingsPanels";
import {
  getSettingsContributionById,
  registerSettingsContribution,
  type SettingsContribution,
  type SettingsRowDef,
} from "./settingsContribution";

export type { NativeSettingsRenderProps } from "./nativeSettingsTypes";

export const nativeSettingsRenderers: Readonly<
  Record<string, ComponentType<NativeSettingsRenderProps>>
> = {
  appearance: AppearancePage,
  archived: ArchivedChatsPage,
  context: ContextExplorerSettingsPage,
  experimental: ExperimentalPage,
  "job-roles": JobRolesPage,
};

/** A searchable native row whose id is the slug its SettingRow renders. */
function row(
  label: string,
  section: string,
  keywords?: readonly string[],
  id = settingsRowId(label),
): SettingsRowDef {
  return { id, label, section, ...(keywords ? { keywords } : {}) };
}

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
    sections: [{ key: "roles", title: "Role library" }],
    rows: [
      row("Job roles", "roles", ["role library", "labels"]),
      row("New role", "roles", ["add role", "create role"]),
      row("Reset defaults", "roles", ["reset roles", "restore roles"]),
    ],
  },
  {
    id: "core.appearance",
    owner: "core",
    title: "Appearance",
    description: "Choose your theme, layout and typography.",
    category: "core",
    keywords: ["theme", "font", "color"],
    route: { pageId: "appearance" },
    rail: { label: "Appearance", icon: "Palette", glyph: "\u25a6", order: 10 },
    dataBoundary: { kind: "local" },
    render: { componentId: "appearance" },
    sections: [
      { key: "themes", title: "Themes" },
      { key: "layout", title: "Layout" },
      { key: "typography", title: "Typography" },
      { key: "colors", title: "Colors" },
      { key: "advanced", title: "Advanced · Custom themes" },
    ],
    rows: [
      row("Themes", "themes", ["theme presets", "more presets"]),
      row("Import theme", "themes", ["paste theme"]),
      row("Copy theme", "themes", ["export theme", "copy colors"]),
      row("Reset appearance", "themes", ["defaults"]),
      row("Live preview", "themes", ["preview"]),
      row("Mode", "layout", ["dark", "light", "system"]),
      row("Surface finish", "layout", ["matte", "glass"]),
      row("Density", "layout", ["compact", "comfortable"]),
      row("Translucent sidebar", "layout", ["transparency"]),
      row("Contrast", "layout"),
      row("UI font", "typography", ["typeface", "font family"]),
      row("Code font", "typography", ["monospace", "font family"]),
      row("Font size", "typography", ["text size"]),
      row("UI font size", "typography"),
      row("Code font size", "typography"),
      row("Chat width presets", "typography", ["line length"]),
      row("Chat width", "typography", ["line length"]),
      row("Accent", "colors", ["accent color"]),
      row("Background", "colors", ["background color"]),
      row("Foreground", "colors", ["text color"]),
      row("Advanced · Custom themes", "advanced", ["css snippets", "custom themes"], "custom-themes"),
      row("Themes folder", "advanced", ["open themes folder", "reload themes"]),
    ],
  },
  {
    id: "core.context",
    owner: "core",
    title: "Context Explorer",
    description: "Control what appears in the request inspector.",
    category: "core",
    keywords: ["context", "inspector"],
    route: { pageId: "context" },
    rail: { label: "Context Explorer", icon: "FileSearch", glyph: "\u2317", order: 20 },
    dataBoundary: { kind: "local" },
    render: { componentId: "context" },
    sections: [
      { key: "inspector", title: "Inspector" },
      { key: "preview", title: "Inspector preview" },
    ],
    rows: [
      row("Show context comparison", "inspector", ["context comparison", "redacted"]),
      row("Preview character limit", "inspector", ["characters", "limit"]),
      row("Show request metadata", "inspector", ["request metadata", "provider"]),
      row("Inspector preview", "preview", ["sample"]),
    ],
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
    sections: [{ key: "conversations", title: "Conversations" }],
    rows: [
      row("Conversations", "conversations", ["archived chats"]),
      row("Search archived chats", "conversations", ["find chat"]),
      row("Delete all", "conversations", ["delete archived", "permanently delete"]),
    ],
  },
  {
    id: "core.experimental",
    owner: "core",
    title: "Experimental",
    description: "Editor shortcuts, external tools and preview features.",
    category: "core",
    keywords: ["experimental", "labs"],
    route: { pageId: "experimental" },
    rail: { label: "Experimental", icon: "FlaskConical", glyph: "\u2699", order: 40 },
    dataBoundary: { kind: "local" },
    render: { componentId: "experimental" },
    sections: [
      { key: "external", title: "External tools" },
      { key: "editor", title: "Editor" },
      ...(PREVIEW_BUILD ? [{ key: "preview", title: "Editor preview" }] : []),
    ],
    rows: [
      row("External editor command", "external", ["xdg-open", "open with"]),
      row("Vim keys in the editor", "editor", ["vim", "modal editing"]),
      ...(PREVIEW_BUILD
        ? [row("Editor preview features", "preview", ["prealpha"])]
        : []),
    ],
  },
];

export function registerNativeSettingsContributions(): void {
  for (const contribution of nativeSettingsContributions) {
    if (!egregoreChatEnabled && contribution.id === "core.archived") continue;
    if (getSettingsContributionById(contribution.id)) continue;
    registerSettingsContribution(contribution);
  }
}
