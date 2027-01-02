import { GitBranch, Presentation } from "lucide-react";
import type { LineDrawingName } from "@/ui/design/primitives/display/LineDrawing";

type Words = Readonly<{
  displayName?: string;
  say: string;
  drawing: LineDrawingName;
  /** For one without a logo of its own. */
  icon?: typeof Presentation;
  does: readonly string[];
  may: readonly string[];
  /** What it asks of another plugin, and how each thing is called. */
  asks?: Readonly<{ title: string; say: string; without: string; things: Readonly<Record<string, readonly [name: string, says: string]>> }>;
}>;

/** Every plugin that comes with Lens, in the order of the page. Another one speaks through its own manifest. */
const PLUGINS: Readonly<Record<string, Words>> = {
  "lens.wander": {
    say: "Build and change 3D models.", drawing: "active",
    does: ["Shape a model by hand or in Sculta code.", "Open OBJ and STL files and export your work."],
    may: ["Keep your models on this computer.", "Read 3D files you open or drop into Wander.", "Run in the Lens window with the same access as built-in plugins."],
  },
  "lens.projects": {
    displayName: "Project Management",
    say: "All your work, sorted by project.", drawing: "todo",
    does: ["Keeps the pages, folders, tickets and agents of a project in one place.", "Shows what needs you, and what is going on."],
    may: ["Read and change the projects you make in Lens.", "Read the folders you add to a project.", "Show the agents that work in a project."],
  },
  "lens.action-board": {
    say: "Tickets for you and your agents.", drawing: "backlog",
    does: ["Plans work as a list, a board or a calendar.", "Follows who does what, and what waits for you.", "Sends tickets to Jira when you connect it."],
    may: ["Keep tickets, comments and links on this computer.", "Let agents read, make and change tickets.", "Let agents delete a ticket. It shows who did it.", "Let agents ask for your attention."],
  },
  "lens.activity": {
    say: "Changes, commits, reviews and builds.", drawing: "todo", icon: GitBranch,
    does: [
      "Shows the changes, branches, merges and commits of a project.",
      "Tracks review gates, explanations, proof and comments on code.",
      "Shows builds and changes on each ticket in its Activity tab.",
    ],
    may: [
      "Keep explanations, proof, review verdicts and ticket activity on this computer.",
      "Read the history of the repositories you added to a project.",
      "Let agents record builds, explanations, proof and review verdicts.",
    ],
  },
  "lens.nexus": {
    say: "Talk to your agents, and see what they do.", drawing: "nerve",
    does: ["Starts agents and keeps them running.", "Carries every message between you and them.", "Lets you reach them from your phone."],
    may: ["Start and stop agents on this computer.", "Send and receive messages, and open their terminals.", "Keep chats and what you allowed on this computer.", "Open tickets on the Action Board."],
  },
  "lens.video": {
    displayName: "Dwell",
    say: "Cut clips and review what an agent suggests.", drawing: "script",
    does: ["Cuts, captions and exports a clip.", "Lets an agent suggest a change to the part you select."],
    may: ["Keep films and settings on this computer."],
    asks: {
      title: "May Dwell work with your agents?", say: "It wants to send an agent your instruction for a clip, and show you how far it is.",
      without: "You decide. Dwell works without it, only without agents.",
      things: {
        open: ["Open your chats", "So you can pick an agent to talk to. It can’t write to anyone."],
        editors: ["See which agents can edit", "Only the ones running on this computer."],
        prepare: ["Show which agent you picked", "So you can check it before you send."],
        dispatch: ["Send an agent your instruction", "One text at a time, to the agent you picked."],
        proposal: ["Follow the agent’s work", "How far it is, and what it suggests."],
      },
    },
  },
  "lens.slides": {
    say: "Open and change presentations.", drawing: "page", icon: Presentation,
    does: ["Opens presentation files in Lens (.pptx and .ppt).", "Changes one thing and leaves the rest of the file alone."],
    may: ["Read and change the presentation files you open, up to 50 MB."],
  },
};

export const pluginWords = (id: string): Words | undefined => PLUGINS[id];

/** Known plugins first, in their order, and then the others by name. */
export function inPluginOrder<T extends { id: string; name: string }>(plugins: readonly T[]): T[] {
  const order = Object.keys(PLUGINS);
  const place = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  return [...plugins].sort((a, b) => place(a.id) - place(b.id) || a.name.localeCompare(b.name));
}
