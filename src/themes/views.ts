import type { View } from "@/ui/theme-views/compileView";
import type { Place } from "@/ui/theme-views/themeViews";

/** The places that the themes of Lens draw themselves. Each is loaded when its theme is put on. */
export const SHIPPED_VIEWS: Readonly<Record<string, Partial<Record<Place, () => Promise<View>>>>> = {
  "obsidian-starlight": { picture: async () => (await import("./obsidian-starlight/Picture")).default as View },
  "deep-sea": { picture: async () => (await import("./deep-sea/Picture")).default as View },
  paper: { picture: async () => (await import("./paper/Picture")).default as View },
};
