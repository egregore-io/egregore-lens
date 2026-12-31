import type { View } from "@/ui/theme-views/lens";
import type { Place } from "@/ui/theme-views/themeViews";

/** The places that the themes of Lens draw themselves. Each is loaded when its theme is put on. */
export const SHIPPED_VIEWS: Readonly<Record<string, Partial<Record<Place, () => Promise<View>>>>> = {
  "obsidian-starlight": {
    picture: async () => (await import("./obsidian-starlight/Picture")).default as View,
    board: async () => (await import("./obsidian-starlight/views/board")).default as View,
    projects: async () => (await import("./obsidian-starlight/views/projects")).default as View,
    "project.overview": async () => (await import("./obsidian-starlight/views/overview")).default as View,
    ticket: async () => (await import("./obsidian-starlight/views/ticket")).default as View,
    threads: async () => (await import("./obsidian-starlight/views/threads")).default as View,
    pages: async () => (await import("./obsidian-starlight/views/pages")).default as View,
    agents: async () => (await import("./obsidian-starlight/views/agents")).default as View,
    "chat.beside": async () => (await import("./obsidian-starlight/views/beside")).default as View,
    start: async () => (await import("./obsidian-starlight/views/start")).default as View,
    "peek.ticket": async () => (await import("./obsidian-starlight/views/peek-ticket")).default as View,
    "peek.agent": async () => (await import("./obsidian-starlight/views/peek-agent")).default as View,
    "peek.channel": async () => (await import("./obsidian-starlight/views/peek-channel")).default as View,
    "peek.decision": async () => (await import("./obsidian-starlight/views/peek-decision")).default as View,
    "peek.file": async () => (await import("./obsidian-starlight/views/peek-file")).default as View,
    window: async () => (await import("./obsidian-starlight/views/window")).default as View,
  },
  "deep-sea": { picture: async () => (await import("./deep-sea/Picture")).default as View },
  paper: { picture: async () => (await import("./paper/Picture")).default as View },
};
