import type { NerveSectionId } from "../sections";

/** What somebody wants to know. Without a `page` nobody has written the answer yet. */
export type Question = Readonly<{ label: string; note?: string; page?: string; /** Leads to a guide of its own. */ guide?: string }>;
export type Chapter = Readonly<{ id: string; name: string; /** What it really is, in brackets, where the name is a picture for it. */ means?: string; say: string; questions: readonly Question[] }>;
export type Guide = Readonly<{
  id: string;
  name: string;
  /** The project it belongs to. Each project shows only its own guides. */
  project: string;
  say: string;
  /** The drawing on its card, one of those the sections have. */
  art: NerveSectionId;
  /** Products with a mark of their own. */
  mark?: "lens" | "nexus";
  chapters: readonly Chapter[];
  /** A guide inside a guide: reached from this chapter of that one, and not in the hand. */
  within?: Readonly<{ guide: string; chapter: string }>;
}>;

const asked = (...labels: string[]): Question[] => labels.map(label => ({ label }));

/** In the order of the hand: the guide a project is named after comes first. */
export const GUIDES: readonly Guide[] = [
  { id: "browser-tools", name: "Browser tools", project: "Browser tools", art: "reports", say: "Your agents work in your own browser.", chapters: [
    { id: "start", name: "Start", say: "Connect the browser once.", questions: asked("Connect the browser") },
  ] },
  { id: "lens", name: "Lens", project: "Lens", art: "plans", mark: "lens", say: "The window you work in: chats, projects, files and everything your agents do.", chapters: [
    { id: "start", name: "Start", say: "From the installer to your first answer.", questions: asked("Install Lens", "Sign in with the account you have", "Talk to your first agent") },
    { id: "chats", name: "Chats", say: "Ask, read along, and step in when it goes the wrong way.", questions: asked("Send a picture or a file", "Stop an agent", "Find what was said before") },
    { id: "projects", name: "Projects", say: "One piece of work, with everything that belongs to it.", questions: asked("Make a project", "Write a ticket", "See what waits for you") },
    { id: "themes", name: "Themes", say: "A folder with two files, and Lens looks like yours.", questions: [
      { label: "Create a theme", note: "Folder, manifest, style sheet.", page: "create-a-theme" },
      { label: "Colours and light", note: "Three colours, and the rest mixed from them.", page: "colours-and-light" },
      { label: "Beyond tokens", note: "Own rules, fonts, snippets and presets.", page: "beyond-tokens" },
      { label: "Token reference", note: "Every token, in dark and in light.", page: "token-reference" },
    ] },
    { id: "computers", name: "Computers", say: "Your agents stay with you, on every machine and on your phone.", questions: asked("Use Lens on your phone", "Open a second window") },
    { id: "trouble", name: "Trouble", say: "Start with what you see on the screen.", questions: asked("Lens does not start", "A chat stays empty") },
    { id: "developers", name: "Developers", say: "How it is built, and how to build on it.", questions: [
      { label: "Inside Lens", note: "Lens, Nexus and what goes between them.", guide: "inside-lens" },
      { label: "Token reference", note: "Every token a theme can set.", page: "token-reference" },
    ] },
  ] },
  { id: "inside-lens", name: "Inside Lens", project: "Lens", art: "plans", say: "How Lens and Nexus divide the work, how a message travels between them, and how to build on both.", within: { guide: "lens", chapter: "developers" }, chapters: [
    { id: "overview", name: "Vantage point", means: "Overview", say: "Lens shows your work, and Nexus runs your agents. Start here to see how the parts fit together.", questions: [{ label: "Open the overview", page: "overview" }, { label: "The agents underneath", page: "agents" }, { label: "Architecture", page: "architecture" }, { label: "What Nexus makes possible", page: "together" }] },
    { id: "transport", name: "Aperture", means: "Transport", say: "A message has to reach the right agent exactly once, and the answer has to come back without gaps. This chapter follows both, step by step.", questions: [{ label: "Follow a message", note: "Step by step, function by function.", page: "follow-a-message" }, ...asked("The three lines to Nexus")] },
    { id: "lens-and-nexus", name: "Lens groups", means: "Lens and Nexus", say: "The interface and the agents run in two programs, so that a reload never ends any work. Read which program owns what, and how Nexus knows it is you.", questions: asked("Who decides what", "How Nexus knows it is you", "When Nexus is off") },
    { id: "bridge", name: "Mount", means: "The bridge", say: "A live answer must survive closing Lens. The bridge holds on to an unfinished answer, keeps commands in order and passes them on unchanged.", questions: asked("What it passes on", "What it keeps", "Why it decides nothing") },
    { id: "plugins", name: "Turret", means: "Plugins", say: "Lens and Nexus can both be extended without changing their core. Read which plugins run in Nexus, which bring screens to Lens, and how they work together.", questions: asked("Plugins of Nexus", "Plugins of Lens", "How both work together") },
    { id: "write-a-plugin", name: "Empty socket", means: "Write a plugin", say: "You can add your own screen to Lens without changing its core. This chapter leads from an empty folder to a plugin that keeps data.", questions: asked("Start with a folder", "Bring a screen", "Keep data") },
    { id: "devices", name: "Camera body", means: "Devices", say: "Your agents run on this computer, but you may want to reach them from your phone or another one. Read how the Gateway and the relays make that possible.", questions: asked("Connect a device", "The relay", "Lens on the phone") },
  ] },
  { id: "video-editor", name: "Video editor", project: "Lens", art: "briefs", say: "Cut a film with your agents, inside Lens.", chapters: [
    { id: "start", name: "Start", say: "Bring in a film and make the first cut.", questions: asked("Bring in a film", "Make a cut") },
    { id: "developers", name: "Developers", say: "How the plugin is built.", questions: asked("The parts of it") },
  ] },
  { id: "nexus", name: "Nexus", project: "Nexus", art: "specs", mark: "nexus", say: "The part underneath: it runs your agents and lets them talk to each other.", chapters: [
    { id: "start", name: "Start", say: "Install it once, then forget it is there.", questions: asked("Install Nexus", "Start your first agent") },
    { id: "messages", name: "Messages", say: "How one agent reaches another, and how you know it arrived.", questions: asked("Did it arrive?", "What if Nexus crashes?", "The agent is busy", "What does the word mean?") },
    { id: "computers", name: "Computers", say: "Two machines, one set of agents.", questions: asked("Link two computers", "Use several accounts") },
    { id: "trouble", name: "Trouble", say: "Start with what you see on the screen.", questions: asked("An agent does not answer", "An older Nexus is running") },
    { id: "developers", name: "Developers", say: "The parts, and how to extend them.", questions: asked("The parts of Nexus", "Add an agent program", "Write a script") },
  ] },
  { id: "accounts", name: "Accounts", project: "Nexus", art: "documents", say: "Several sign-ins, and which agent uses which.", chapters: [
    { id: "start", name: "Start", say: "Add a sign-in and give it to an agent.", questions: asked("Add an account", "Give it an agent") },
    { id: "developers", name: "Developers", say: "How it chooses an account.", questions: asked("The rules") },
  ] },
  { id: "proxy", name: "Proxy", project: "Nexus", art: "rcas", say: "Stands between agents and models. You do not need it to use Nexus.", chapters: [
    { id: "developers", name: "Developers", say: "What passes through it, and who may change it.", questions: asked("What it is for", "Reference") },
  ] },
  { id: "pactree", name: "Pactree", project: "Pactree", art: "decisions", say: "Keeps conversations as a tree one can go back in.", chapters: [
    { id: "developers", name: "Developers", say: "How the tree is built.", questions: asked("What it is for", "Reference") },
  ] },
];

const plain = (name: string) => name.trim().toLowerCase().replace(/^egregore[\s-]+/, "").replace(/[\s_-]+/g, " ");
/** The guides of one project, told by its name: "Lens" and "Egregore Lens" are the same. Most projects have none. */
export const guidesOf = (projectName: string | null | undefined): readonly Guide[] =>
  projectName ? GUIDES.filter(guide => plain(guide.project) === plain(projectName)) : [];

/** A section of the project is named with letters, digits and dashes only. The slash keeps a section called "Knowledge Base" apart from the guides. */
const ROOT = "knowledge-base/";
export type KnowledgePlace = Readonly<{ guide: Guide | null; chapter: number; page: string | null }>;

/** The place in the Nerve Center's own address, so Back and a restart find it again. */
export const isKnowledgePlace = (section: string | null | undefined): boolean =>
  Boolean(section?.startsWith(ROOT));
export const knowledgeSection = (guide?: string, chapter?: string, page?: string): string =>
  ROOT + [guide, chapter, page].filter(Boolean).join("/");
export function knowledgePlace(section: string, guides: readonly Guide[] = GUIDES): KnowledgePlace {
  const [, guideId, chapterId, page] = section.split("/");
  const guide = guides.find(entry => entry.id === guideId) ?? null;
  const chapter = Math.max(0, guide?.chapters.findIndex(entry => entry.id === chapterId) ?? 0);
  return { guide, chapter, page: (guide && page) || null };
}
/** The page a chapter opens with, or null while none is written. */
export const pageOfChapter = (chapter: Chapter): string | null => chapter.questions.find(question => question.page)?.page ?? null;
