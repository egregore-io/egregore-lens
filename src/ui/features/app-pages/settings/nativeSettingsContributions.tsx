import { SurfacePending } from "@/ui/design/primitives/display/SurfacePending";
import { createElement, lazy, Suspense, type ComponentType } from "react";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { PREVIEW_BUILD } from "@/ui/features/editor/vimSettings";
import { settingsRowId } from "./controls";
import type { NativeSettingsRenderProps } from "./nativeSettingsTypes";
import {
  readProjectJobRoles,
  subscribeProjectJobRoles,
  type JobRoleDefinition,
} from "@/stores/workbench/appChrome/jobRolesSettings";
import { ProjectJobRolesPage } from "./JobRolesPage";
import {
  JOB_ROLES_ROWS,
  JOB_ROLES_SECTION,
  PROJECT_JOB_ROLES_CONTRIBUTION,
  PROJECT_JOB_ROLES_PAGE,
  jobRoleRowId,
} from "./jobRolesSettingsIds";
import {
  readSettingsProjectId,
  subscribeSettingsShellState,
} from "./settingsShellStore";
import {
  getSettingsContributionById,
  registerSettingsContribution,
  unregisterSettingsContribution,
  type SettingsContribution,
  type SettingsRowDef,
} from "./settingsContribution";

export type { NativeSettingsRenderProps } from "./nativeSettingsTypes";

function lazySettingsPage(
  loader: () => Promise<{ default: ComponentType<NativeSettingsRenderProps> }>,
): ComponentType<NativeSettingsRenderProps> {
  const Lazy = lazy(loader);
  return function LazySettingsPage(props: NativeSettingsRenderProps) {
    return createElement(Suspense, { fallback: <SurfacePending /> }, createElement(Lazy, props));
  };
}

const YourProfilePage = lazySettingsPage(() =>
  import("./YourProfilePage").then((m) => ({ default: m.YourProfilePage })),
);
const AppearancePage = lazySettingsPage(() =>
  import("./AppearancePage").then((m) => ({ default: m.AppearancePage })),
);
const ArchivedChatsPage = lazySettingsPage(() =>
  import("./ArchivedChatsPage").then((m) => ({ default: m.ArchivedChatsPage })),
);
const StoragePage = lazySettingsPage(() =>
  import("./StoragePage").then((m) => ({ default: m.StoragePage })),
);
const BrowserPage = lazySettingsPage(() =>
  import("./BrowserPage").then((m) => ({ default: m.BrowserPage })),
);
const CommentsSettingsPage = lazySettingsPage(() =>
  import("./CommentsSettingsPage").then((m) => ({ default: m.CommentsSettingsPage })),
);
const ContextExplorerSettingsPage = lazySettingsPage(() =>
  import("./SettingsPanels").then((m) => ({ default: m.ContextExplorerSettingsPage })),
);
const ExperimentalPage = lazySettingsPage(() =>
  import("./SettingsPanels").then((m) => ({ default: m.ExperimentalPage })),
);

export const nativeSettingsRenderers: Readonly<
  Record<string, ComponentType<NativeSettingsRenderProps>>
> = {
  profile: YourProfilePage,
  appearance: AppearancePage,
  archived: ArchivedChatsPage,
  browser: BrowserPage,
  storage: StoragePage,
  comments: CommentsSettingsPage,
  context: ContextExplorerSettingsPage,
  experimental: ExperimentalPage,
  [PROJECT_JOB_ROLES_PAGE]: ProjectJobRolesPage,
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
    id: "core.profile",
    owner: "core",
    title: "Your profile",
    description: "Who you are in Lens, for your agents and for people you work with.",
    category: "core",
    keywords: ["profile", "your profile", "name", "picture", "avatar", "email", "passkey", "devices", "accounts"],
    route: { pageId: "profile" },
    rail: { label: "You", icon: "UserRound", glyph: "\u25c9", order: 0 },
    dataBoundary: { kind: "runtime" },
    render: { componentId: "profile" },
    sections: [
      { key: "identity", title: "Identity" },
      { key: "email", title: "Email" },
      { key: "signing-in", title: "Signing in" },
      { key: "devices", title: "Where you are signed in" },
    ],
    rows: [
      row("Your name", "identity", ["display name", "rename"]),
      row("Your picture", "identity", ["avatar", "photo", "identicon"]),
      row("Your email", "email", ["email address"]),
      row("Your passkeys", "signing-in", ["passkey", "machines and devices"]),
      row("Where you are signed in", "devices", ["devices", "sign out", "sessions"]),
    ],
  },
  {
    id: "core.appearance",
    owner: "core",
    title: "Appearance",
    description: "Choose your theme, layout and typography.",
    category: "core",
    keywords: ["theme", "font", "color", "look"],
    route: { pageId: "appearance" },
    rail: { label: "Appearance", icon: "Palette", glyph: "\u25a6", order: 10 },
    dataBoundary: { kind: "local" },
    render: { componentId: "appearance" },
    sections: [
      { key: "themes", title: "Themes" },
      { key: "layout", title: "Layout" },
      { key: "typography", title: "Typography" },
      { key: "colors", title: "Colors" },
      { key: "movement", title: "Movement" },
      { key: "advanced", title: "Advanced · Custom themes" },
    ],
    rows: [
      row("Themes", "themes", ["theme presets", "more presets"]),
      row("Palette", "themes", ["color palette", "colors"]),
      row("Import theme", "themes", ["paste theme"]),
      row("Copy theme", "themes", ["export theme", "copy colors"]),
      row("Reset appearance", "themes", ["defaults"]),
      row("Live preview", "themes", ["preview"]),
      row("Mode", "layout", ["dark", "light", "system"]),
      row("Surface finish", "layout", ["matte", "glass"]),
      row("Density", "layout", ["compact", "comfortable"]),
      row("Chat in Obsidian Deco", "layout", ["sleek", "detailed", "tool calls", "chat"], "chat-detail"),
      row("Show where messages from agents came in", "layout", ["senders", "faces", "agents", "markers", "chat"], "chat-senders"),
      row("Translucent sidebar", "layout", ["transparency"]),
      row("Contrast", "layout"),
      row("Sound when Lens opens", "layout", ["opening", "startup", "mute", "audio"]),
      row("Play the opening again", "layout", ["replay", "startup", "animation", "motion"]),
      row("Opening animation", "layout", ["startup", "motion"]),
      row("Moving backgrounds", "layout", ["background animation", "motion", "drawings"]),
      row("Graphics card", "layout", ["graphics", "gpu", "video", "card", "memory"]),
      row("UI font", "typography", ["typeface", "font family", "add a font file"]),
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
    id: "core.browser",
    owner: "core",
    title: "Browser",
    description: "Choose where words are searched, and clear the sites you visited.",
    category: "core",
    keywords: ["browser", "web", "search engine"],
    route: { pageId: "browser" },
    rail: { label: "Browser", icon: "Globe", glyph: "\u25cd", order: 25 },
    dataBoundary: { kind: "local" },
    render: { componentId: "browser" },
    sections: [
      { key: "search", title: "Search" },
      { key: "visited", title: "Visited sites" },
    ],
    rows: [
      row("Search engine", "search", ["duckduckgo", "brave search", "address bar"]),
      row("Last visited sites", "visited", ["history", "clear", "privacy"]),
    ],
  },
  {
    id: "core.storage",
    owner: "core",
    title: "Storage",
    description: "What Lens, Nexus and your agents keep on this computer.",
    category: "core",
    keywords: ["disk", "space", "recordings", "files", "cache", "logs"],
    route: { pageId: "storage" },
    rail: { label: "Storage", icon: "HardDrive", glyph: "▤", order: 26 },
    dataBoundary: { kind: "local" },
    render: { componentId: "storage" },
    sections: [{ key: "usage", title: "Disk usage" }],
    rows: [row("Storage overview", "usage", ["disk", "space", "recordings", "cache"], "storage-overview")],
  },
  {
    id: "core.comments",
    owner: "core",
    title: "Comments",
    description: "Edit the reply command and instruction line sent with comments.",
    category: "core",
    keywords: ["comments", "reply", "instruction", "envelope", "tool"],
    route: { pageId: "comments" },
    rail: { label: "Comments", icon: "MessageSquare", glyph: "\u25cb", order: 28 },
    dataBoundary: { kind: "local" },
    render: { componentId: "comments" },
    sections: [{ key: "comment-replies", title: "Comment replies" }],
    rows: [
      row("Reply command or tool", "comment-replies", ["lens thread reply", "tool", "command"]),
      row("Reply instruction line", "comment-replies", ["answer", "envelope", "address"]),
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

// A role id becomes a deep-link path segment.
const ROLE_ROW_SEGMENT = /^[^/\s?#]+$/;

/**
 * Job roles belong to each project. The page is project-scoped;
 * the host Project picker chooses the project. Its rows list the picked
 * project's roles (`role-<id>`), so search finds a role by name and its deep
 * link lands on it.
 */
export function projectJobRolesContribution(
  roles: readonly JobRoleDefinition[],
): SettingsContribution {
  const roleRows = roles
    .map((role) => ({ role, id: jobRoleRowId(role.id) }))
    .filter(({ id }) => ROLE_ROW_SEGMENT.test(id))
    .map(({ role, id }) => row(role.label, JOB_ROLES_SECTION, ["job role", "role"], id));
  return {
    id: PROJECT_JOB_ROLES_CONTRIBUTION,
    owner: "core",
    title: "Job roles",
    description:
      "Each project keeps its own roles. Roles describe what an agent is for; they never limit what it can do.",
    category: "core",
    keywords: ["job roles", "roles", "agents", "project roles"],
    route: { pageId: PROJECT_JOB_ROLES_PAGE },
    rail: { label: "Job roles", icon: "job-roles", order: 32 },
    dataBoundary: { kind: "runtime" },
    render: { componentId: PROJECT_JOB_ROLES_PAGE },
    scope: "project",
    sections: [{ key: JOB_ROLES_SECTION, title: "Role library", keywords: ["job roles"] }],
    rows: [
      row("Role library", JOB_ROLES_SECTION, ["job roles", "labels"], JOB_ROLES_ROWS.library),
      row("New role", JOB_ROLES_SECTION, ["add role", "create role"], JOB_ROLES_ROWS.add),
      row("Reset to defaults", JOB_ROLES_SECTION, ["reset roles", "restore roles"], JOB_ROLES_ROWS.reset),
      ...roleRows,
    ],
  };
}

let jobRolesRowsKey: string | null = null;
let jobRolesSyncBound = false;

/** Re-register the Job roles page when the picked project or its roles change.
 * Reads only the picked project's cached roles; never loads other projects. */
function syncProjectJobRolesContribution(): void {
  const roles = readProjectJobRoles(readSettingsProjectId());
  const key = roles.map((role) => `${role.id}\u0000${role.label}`).join("\u0001");
  if (key === jobRolesRowsKey && getSettingsContributionById(PROJECT_JOB_ROLES_CONTRIBUTION)) {
    return;
  }
  jobRolesRowsKey = key;
  unregisterSettingsContribution(PROJECT_JOB_ROLES_CONTRIBUTION);
  registerSettingsContribution(projectJobRolesContribution(roles));
}

export function registerNativeSettingsContributions(): void {
  for (const contribution of nativeSettingsContributions) {
    if (!egregoreChatEnabled && contribution.id === "core.archived") continue;
    if (getSettingsContributionById(contribution.id)) continue;
    registerSettingsContribution(contribution);
  }
  syncProjectJobRolesContribution();
  if (!jobRolesSyncBound) {
    jobRolesSyncBound = true;
    subscribeProjectJobRoles(syncProjectJobRolesContribution);
    subscribeSettingsShellState(syncProjectJobRolesContribution);
  }
}
