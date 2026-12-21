import { useState, type ComponentType } from "react";

export type DockItem = {
  id: string;
  label: string;
  Icon: ComponentType<{ className?: string }>;
  unread?: boolean;
  defaultHidden?: boolean;
  /** The plugin or area that supplies the item, shown in the Workspace editor. */
  owner?: string;
};

type Order = { visible: string[]; hidden: string[] };
export type Collection = "tabs" | "sections";
type Preferences = Partial<Record<Collection, Order>>;
const STORAGE_KEY = "lens.workspace-rail.v1";
// Sections that no longer exist. A saved layout that names one loads without it.
const RETIRED: Record<Collection, ReadonlySet<string>> = {
  tabs: new Set(),
  sections: new Set(["open"]),
};

function readPreferences(): Preferences {
  try {
    const raw = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}");
    const result: Preferences = {};
    for (const key of ["tabs", "sections"] as const) {
      const entry = raw?.[key];
      if (Array.isArray(entry?.visible) && Array.isArray(entry?.hidden)) {
        const strings = (list: unknown[]) =>
          list.filter((id): id is string => typeof id === "string" && !RETIRED[key].has(id));
        result[key] = { visible: strings(entry.visible), hidden: strings(entry.hidden) };
      }
    }
    return result;
  } catch {
    return {};
  }
}

function arrange(items: DockItem[], order?: Order): DockItem[] {
  const byId = new Map(items.map(item => [item.id, item]));
  const shown = new Set(order?.visible);
  const hidden = new Set(order?.hidden);
  const ids = new Set([...shown, ...byId.keys()]);
  return Array.from(ids).flatMap(id => {
    const item = byId.get(id);
    if (!item) return [];
    if (id === "workspace") return [item];
    return hidden.has(id) || (item.defaultHidden && !shown.has(id)) ? [] : [item];
  });
}

// Keep temporarily absent plugins and companion tabs in their saved positions.
// Store only stable IDs. Never persist plugin labels, icons or pane parameters.
function updateOrder(old: Order | undefined, items: DockItem[], next: string[]): Order {
  const present = new Set(items.map(item => item.id));
  const selected = new Set(next);
  const hidden = [
    ...(old?.hidden ?? []).filter(id => !present.has(id)),
    ...items.filter(item => !selected.has(item.id)).map(item => item.id),
  ];
  const visible = [...next];
  old?.visible.forEach((id, index) => {
    if (!present.has(id)) visible.splice(index, 0, id);
  });
  return { visible, hidden };
}

export function useDockPreferences(tabs: DockItem[], sections: DockItem[]) {
  const [prefs, setPrefs] = useState(readPreferences);
  const available = { tabs, sections };
  const visible = {
    tabs: arrange(tabs, prefs.tabs),
    sections: arrange(sections, prefs.sections),
  };

  function save(key: Collection, ids?: string[]) {
    const next = {
      ...prefs,
      [key]: ids ? updateOrder(prefs[key], available[key], ids) : undefined,
    };
    setPrefs(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Same session-only fallback as pinned surfaces in a storage-disabled window.
    }
  }
  return { available, visible, save };
}
