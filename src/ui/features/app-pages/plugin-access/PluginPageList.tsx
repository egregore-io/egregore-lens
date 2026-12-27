// The list of the Plugins pages. It stands in the rail; the page opens it from its bar while the rail does not show it.
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { BookOpen, Network, Puzzle } from "lucide-react";
import { getRegisteredExtension } from "@/stores/extensions";
import { BundledMark, hasBundledMark } from "../frame/BundledMark";
import { PageList, type PageListProps } from "../frame/PageList";
import { usePublishedPagePart } from "../frame/pagePart";
import { pluginWords } from "./pluginWords";
import { openPluginPage, openPluginsPagePart, usePluginAccessState, type PluginsPagePart } from "./pluginAccessStore";

/** Pages about the tools of agents. Nexus fills them in, for it knows who has what. */
export const PLUGIN_PARTS: readonly Readonly<{ id: PluginsPagePart; label: string; icon: ReactNode; surface: string }>[] = [
  { id: "mcps", label: "MCPs", icon: <Network aria-hidden="true" />, surface: "extension:lens.nexus:nexus-mcps" },
  { id: "skills", label: "Skills", icon: <BookOpen aria-hidden="true" />, surface: "extension:lens.nexus:nexus-skills" },
];

export function PluginIcon({ id }: { id: string }) {
  if (hasBundledMark(id)) return <BundledMark id={id} />;
  const Icon = pluginWords(id)?.icon ?? getRegisteredExtension(id)?.Icon ?? Puzzle;
  return <Icon aria-hidden="true" />;
}

/** Always the same three. The lit one says what one sees: this page, or a plugin without a list of its own. `reveal` brings the page there after a choice. */
export function usePluginPageList({ sees, reveal }: { sees: "page" | "plugin" | null; reveal?: () => void }): PageListProps {
  const { part } = usePluginAccessState();
  const shown = usePublishedPagePart();
  const go = (run: () => void) => () => { run(); reveal?.(); };
  return { title: "Plugins", groups: [{ id: "all", items: [
    { id: "all", label: "Plugins", icon: <Puzzle aria-hidden="true" />, current: sees === "plugin" || (sees === "page" && !part), onOpen: go(() => openPluginPage(null)) },
    ...PLUGIN_PARTS.map(({ id, label, icon }) => (
      { id, label, icon, current: sees === "page" && id === part, testid: `plugins-${id}`, onOpen: go(() => { openPluginsPagePart(id); if (id === part) shown?.home(); }) })),
  ] }] };
}

const openers = new Set<(id: string) => void>();
/** A plugin was opened from its page: the rail shows its section, as if its icon there had been pressed. */
export const pluginOpened = (id: string) => { for (const opened of [...openers]) opened(id); };
export function useOnPluginOpened(opened: (id: string) => void) {
  const latest = useRef(opened);
  latest.current = opened;
  useEffect(() => {
    const run = (id: string) => latest.current(id);
    openers.add(run);
    return () => { openers.delete(run); };
  }, []);
}

let standing = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const count = (by: number) => { standing += by; for (const listener of [...listeners]) listener(); };
/** The rail shows the list, so the page needs no way of its own to it. */
export const usePluginListStands = () => useSyncExternalStore(subscribe, () => standing > 0, () => standing > 0);

/** The list in the rail. `stands`: it stays there, and is not only laid over the page for a moment. */
export function PluginRailList({ sees, stands, reveal }: { sees: "page" | "plugin" | null; stands: boolean; reveal: () => void }) {
  // Before anything is painted: the page never shows a bar that goes away again.
  useLayoutEffect(() => {
    if (!stands) return;
    count(1);
    return () => count(-1);
  }, [stands]);
  return <PageList {...usePluginPageList({ sees, reveal })} />;
}
