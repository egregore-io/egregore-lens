import { egregoreChatEnabled } from "@/lib/buildFeatures";
import type { LineDrawingName } from "@/ui/design/primitives/display/LineDrawing";
import type { RowWords } from "@/ui/design/patterns/settingRows";
import type { SettingsContribution, SettingsRowDef } from "./settingsContribution";
import { PROJECT_JOB_ROLES_PAGE } from "./jobRolesSettingsIds";

/** `into`: the row that has taken this one's place. `in`: the section it stands in now, when that is not the registered one. */
type Row = RowWords & Readonly<{ into?: string; in?: string; keywords?: readonly string[] }>;
type PageWords = Readonly<{
  title?: string;
  say: string;
  drawing?: LineDrawingName;
  /** The page takes all the room and brings its own head. It is the same in every theme, and so are its words. */
  fills?: boolean;
  /** The tabs of the page; `within` names the tab that holds a section without one. */
  tabs?: Readonly<Record<string, string>>;
  within?: Readonly<Record<string, string>>;
  rows?: Readonly<Record<string, Row>>;
  /** Rows that only this look has. */
  more?: readonly SettingsRowDef[];
}>;

const syncRow = (what: string): Row => ({
  label: `Keep ${what} on`, hint: "For all projects.",
  options: {
    local_only: "This computer only",
    ...(egregoreChatEnabled ? { egregore_sync: "Hosted" } : {}),
    self_hosted: "Your own server",
  },
});

/** What the settings pages say in the quiet look, by page and row. The registered names stay findable. */
const PAGES: Readonly<Record<string, PageWords>> = {
  profile: {
    say: "Who you are in Lens, for your agents and for people you work with.",
  },
  appearance: {
    say: "How Lens looks.", fills: true,
    tabs: { themes: "Theme", layout: "Light or dark, and surface", typography: "Text and chat", colors: "Your own colours", movement: "Movement", advanced: "More" },
    within: { layout: "themes" },
    rows: {
      themes: { label: "Theme" },
      palette: { label: "Colours" },
      "import-theme": { label: "Bring in a look", in: "advanced" },
      "copy-theme": { label: "Copy my look", in: "advanced" },
      "reset-appearance": { label: "Set everything back", in: "advanced" },
      "live-preview": { label: "Preview" },
      mode: { label: "Light or dark" },
      "surface-finish": { label: "Surface" },
      density: { label: "Spacing", in: "typography" },
      "chat-detail": { label: "How much of an agent’s work a chat shows", in: "typography" },
      "chat-senders": { label: "Show where messages from agents came in", in: "typography" },
      "translucent-sidebar": { label: "See-through sidebar", in: "colors" },
      contrast: { in: "colors" },
      "opening-animation": { label: "Opening", in: "movement" },
      "sound-when-lens-opens": { label: "Sound of the opening", in: "movement" },
      "play-the-opening-again": { into: "opening-animation" },
      "moving-backgrounds": { label: "Living pictures", in: "movement" },
      "graphics-card": { in: "advanced" },
      "ui-font": { label: "Font" },
      "code-font": { label: "Font for code" },
      "font-size": { label: "Size of the text" },
      "ui-font-size": { into: "font-size" },
      "code-font-size": { label: "Size of code" },
      "chat-width": { label: "Width of a line" },
      "chat-width-presets": { into: "chat-width" },
      accent: { label: "Highlights" },
      foreground: { label: "Words" },
      "custom-themes": { label: "Your own themes" },
      "themes-folder": { label: "My folder" },
    },
  },
  context: {
    say: "What you see when you look into a request.", drawing: "decision",
    rows: {
      "group-inspector": { label: "" },
      "show-context-comparison": { label: "Compare with what was sent", hint: "Your side next to the request, without anything secret." },
      "preview-character-limit": { label: "Longest text shown", hint: "In characters, for each side. 2,000 to 100,000." },
      "show-request-metadata": { label: "Show the details", hint: "Who got it, when, how many messages and tools." },
      "inspector-preview": { label: "Example" },
      "group-inspector-preview": { label: "Example" },
    },
  },
  browser: {
    say: "Where your words are searched, and the sites you visited.", drawing: "watcher",
    rows: {
      "group-search": { label: "" },
      "group-visited-sites": { label: "" },
      "search-engine": { label: "Search with", hint: "Your words are sent when you press Enter, never while you type." },
      "last-visited-sites": { label: "Sites you visited", hint: "Kept only on this computer. Pinned sites stay." },
    },
  },
  [PROJECT_JOB_ROLES_PAGE]: {
    say: "What an agent is for. A role never limits what it can do.", drawing: "task",
    rows: {
      "role-library": { label: "Roles" },
      "group-role-library": { label: "Roles" },
      "reset-to-defaults": { label: "Start over with the first roles" },
    },
  },
  archived: {
    say: "Bring a chat back, or delete it for good.", drawing: "page",
    rows: { conversations: { label: "Chats" }, "search-archived-chats": { label: "Find an archived chat" }, "delete-all": { label: "Delete all archived chats" } },
  },
  experimental: {
    say: "For the editor, and things still being tried.", drawing: "active",
    rows: {
      "group-external-tools": { label: "Other programs" },
      "group-editor-preview": { label: "" },
      "external-editor-command": { label: "Open files with", hint: "Leave it empty for your computer’s own choice. Write {path} where the file goes." },
      "vim-keys-in-the-editor": { label: "Vim keys", hint: "Work in the editor without the mouse, the Vim way." },
      "editor-preview-features": { label: "Try new editor features", hint: "They can still change or go away." },
    },
  },
  "plugin:lens.nexus:settings": {
    say: "This computer, and the agents that run on it.", drawing: "nerve",
    tabs: { general: "General", memory: "Memory", devices: "Devices", gateway: "Connection", voice: "Voice" },
    rows: {
      limits: { label: "Limits for each agent" },
      agents: { label: "Agents and their memory" },
      "remote-access": { label: "Remote access" },
      connection: { label: "Find Nexus" },
      options: { label: "Linked computers and signing in again" },
      dictation: { label: "What you say becomes text" },
    },
    more: [
      { id: "how-they-connect", section: "devices", label: "How they connect", keywords: ["relay", "tunnel", "domain", "self-hosted", "reach"] },
      { id: "your-devices", section: "devices", label: "Your devices", keywords: ["pair device", "phone", "add a device"] },
      { id: "owner", section: "devices", label: "Owner and passkeys", keywords: ["owner identity", "passkey", "linked machines"] },
      { id: "test-connection", section: "gateway", label: "Test the connection", keywords: ["gateway"] },
      { id: "dictation-cleanup", section: "voice", label: "Tidy your words in the message box", keywords: ["clean up dictation"] },
      { id: "read-aloud", section: "voice", label: "Read messages aloud", keywords: ["read replies aloud", "headphones", "skip code blocks", "read link titles"] },
    ],
  },
  "plugin:lens.action-board:settings": {
    say: "How tickets are shown, and where they go.", drawing: "backlog",
    tabs: { views: "Tickets", jira: "Jira", sync: "Sync" },
    rows: {
      "default-view": { label: "Open a board as", hint: "A project’s board has no calendar." },
      "group-by": { label: "Group tickets by", hint: "In the list. Boards without a project group by status only.", options: { flat: "Nothing" } },
      "show-archived": { hint: "Adds them to the board as a view." },
      "jira-connections": { label: "Jira connections" },
      "board-sync": syncRow("the board"),
      "board-sync-replica": { label: "Copy" },
      "board-sync-conflicts": { label: "Changes that clash" },
    },
  },
  "plugin:lens.action-board:jira-routing": { say: "Where this project’s tickets go.", drawing: "backlog" },
  "plugin:lens.projects:preferences": {
    say: "Which projects come first, and how they look.", drawing: "todo",
    tabs: { general: "General", appearance: "Look", sync: "Sync" },
    rows: {
      "pinned-projects": { label: "Your projects" },
      "project-links": { into: "pinned-projects" },
      "overview-width": { label: "Width of the side column", hint: "On overviews that have one." },
      "projects-sync": syncRow("projects"),
    },
  },
  "plugin:lens.video:settings": {
    title: "Video", say: "Cutting, captions, and what agents can do with a clip.", drawing: "script",
    more: [
      { id: "video-loop", section: "video", label: "Repeat the part you select", keywords: ["loop new selections"] },
      { id: "video-captions", section: "video", label: "Captions are made with", keywords: ["speech captions model", "whisper"] },
      { id: "video-skills", section: "video", label: "What agents know about video", keywords: ["curated video skills"] },
      { id: "video-conversation", section: "video", label: "Choose a conversation", keywords: ["agent", "nexus"] },
      { id: "video-access", section: "video", label: "What Video may do", keywords: ["review access", "permissions"] },
    ],
  },
};

/** The words of a page. A page nobody wrote words for keeps its own. */
export function settingsPageWords(pageId: string): PageWords | undefined {
  return PAGES[pageId];
}

/** The tab a section stands in, and the row that took a row's place. */
export function settingsPlace(pageId: string, section?: string, row?: string): { section?: string; row?: string } {
  const words = PAGES[pageId], now = row && (words?.rows?.[row]?.into ?? row);
  return { section: (now && words?.rows?.[now]?.in) ?? (section && (words?.within?.[section] ?? section)), row: now };
}

/** The registered pages as the quiet look names them. Search finds the old names as well. Elsewhere only the pages that are the same in every theme. */
export function inPlainWords(pages: readonly SettingsContribution[], quiet = true): SettingsContribution[] {
  return pages.map((page) => {
    const words = PAGES[page.route.pageId];
    if (!words || (!quiet && !words.fills)) return page;
    const title = words.title ?? page.title;
    const moved = (page.rows ?? []).filter((row) => words.rows?.[row.id]?.into);
    const rows = [...(page.rows ?? []).filter((row) => !moved.includes(row)), ...(words.more ?? [])].map((row) => {
      const taken = moved.filter((old) => words.rows?.[old.id]?.into === row.id).flatMap((old) => [old.label, ...(old.keywords ?? [])]);
      const label = words.rows?.[row.id]?.label ?? row.label;
      return { ...row, label, keywords: [...(row.keywords ?? []), ...taken, ...(label === row.label ? [] : [row.label])] };
    });
    return {
      ...page, title, description: words.say, rows,
      rail: { ...page.rail, label: words.title ?? page.rail.label, icon: page.rail.icon ?? "plugin" },
      keywords: [...(page.keywords ?? []), ...(title === page.title ? [] : [page.title])],
      sections: page.sections?.map((section) => ({
        ...section, title: words.tabs?.[section.key] ?? section.title,
        keywords: [...(section.keywords ?? []), ...(words.tabs?.[section.key] ? [section.title] : [])],
      })),
    };
  });
}
