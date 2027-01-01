import type { JsonObject } from "@/ui/workbench/contracts/surfaceInstanceState";
import type { SurfaceInstance } from "@/ui/workbench/protocol/tiling";

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function mergeStringLists(existing: unknown, incoming: unknown): string[] {
  const out = stringList(existing);
  const seen = new Set(out);
  for (const item of stringList(incoming)) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function mergeFilesSurfaceState(existing: JsonObject, incoming: JsonObject): JsonObject {
  const openPaths = mergeStringLists(existing.openPaths, incoming.openPaths);
  const expandedFolders = mergeStringLists(existing.expandedFolders, incoming.expandedFolders);
  const expandedSet = new Set(expandedFolders);
  const collapsedFolders = mergeStringLists(existing.collapsedFolders, incoming.collapsedFolders).filter(
    (folder) => !expandedSet.has(folder),
  );
  const incomingActive = typeof incoming.activePath === "string" && incoming.activePath ? incoming.activePath : null;
  const existingActive = typeof existing.activePath === "string" && existing.activePath ? existing.activePath : null;
  const incomingFolder =
    typeof incoming.selectedFolder === "string" && incoming.selectedFolder ? incoming.selectedFolder : null;
  const existingFolder =
    typeof existing.selectedFolder === "string" && existing.selectedFolder ? existing.selectedFolder : null;
  return {
    ...existing,
    openPaths,
    activePath: incomingActive ?? existingActive,
    expandedFolders,
    collapsedFolders,
    selectedFolder: incomingFolder ?? existingFolder,
    treeOpen: existing.treeOpen === true || incoming.treeOpen === true,
    newTabOpen: existing.newTabOpen === true,
    // The steps belong to the file that is shown.
    ...(incomingActive && Array.isArray(incoming.visited)
      ? { visited: incoming.visited, visitedAt: incoming.visitedAt ?? -1 } : {}),
  };
}

type BrowserTabLike = Record<string, unknown> & {
  id: string;
  source?: { kind?: unknown; url?: unknown };
};

function readBrowserTabs(value: unknown): BrowserTabLike[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is BrowserTabLike =>
      isRecord(entry) && typeof entry.id === "string" && entry.id.length > 0,
  );
}

function browserTabUrl(tab: BrowserTabLike): string | null {
  return isRecord(tab.source) && tab.source.kind === "url" && typeof tab.source.url === "string"
    ? tab.source.url
    : null;
}

function mergeBrowserSurfaceState(existing: JsonObject, incoming: JsonObject): JsonObject {
  const existingTabs = readBrowserTabs(existing.tabs);
  const incomingTabs = readBrowserTabs(incoming.tabs);
  const mergedTabs: BrowserTabLike[] = [...existingTabs];
  const usedIds = new Set(existingTabs.map((tab) => tab.id));
  const idByUrl = new Map<string, string>();
  for (const tab of existingTabs) {
    const url = browserTabUrl(tab);
    if (url && !idByUrl.has(url)) idByUrl.set(url, tab.id);
  }

  const incomingIdMap = new Map<string, string>();
  let collisionCounter = 1;
  for (const tab of incomingTabs) {
    const url = browserTabUrl(tab);
    if (url && idByUrl.has(url)) {
      incomingIdMap.set(tab.id, idByUrl.get(url)!);
      continue;
    }
    let targetId = tab.id;
    while (usedIds.has(targetId)) {
      targetId = `${tab.id}-moved-${collisionCounter}`;
      collisionCounter += 1;
    }
    usedIds.add(targetId);
    if (url) idByUrl.set(url, targetId);
    incomingIdMap.set(tab.id, targetId);
    mergedTabs.push(targetId === tab.id ? tab : { ...tab, id: targetId });
  }

  const mergedScroll: Record<string, unknown> = isRecord(existing.scrollByTabId)
    ? { ...existing.scrollByTabId }
    : {};
  if (isRecord(incoming.scrollByTabId)) {
    for (const [oldId, pos] of Object.entries(incoming.scrollByTabId)) {
      const mappedId = incomingIdMap.get(oldId);
      if (mappedId && !(mappedId in mergedScroll)) {
        mergedScroll[mappedId] = pos;
      }
    }
  }

  const incomingActive =
    typeof incoming.activeTabId === "string"
      ? incomingIdMap.get(incoming.activeTabId) ?? null
      : null;
  const existingActive =
    typeof existing.activeTabId === "string" && usedIds.has(existing.activeTabId)
      ? existing.activeTabId
      : null;

  return {
    ...existing,
    tabs: mergedTabs as unknown as JsonObject[string],
    activeTabId: incomingActive ?? existingActive ?? (mergedTabs[0]?.id ?? null),
    draftOpen: existing.draftOpen === true,
    ...(Object.keys(mergedScroll).length > 0
      ? { scrollByTabId: mergedScroll as JsonObject[string] }
      : {}),
  };
}

function mergeMockupsSurfaceState(existing: JsonObject, incoming: JsonObject): JsonObject {
  const existingRuns = isRecord(existing.runSelections) ? existing.runSelections : {};
  const incomingRuns = isRecord(incoming.runSelections) ? incoming.runSelections : {};
  const mergedRuns = { ...existingRuns, ...incomingRuns };
  const hasIncomingDoc = isRecord(incoming.doc) && typeof incoming.doc.path === "string" && incoming.doc.path.trim().length > 0;
  if (hasIncomingDoc) {
    return {
      ...existing,
      ...incoming,
      runSelections: mergedRuns as JsonObject[string],
    };
  }
  return {
    ...existing,
    runSelections: mergedRuns as JsonObject[string],
  };
}

/**
 * Merge engine-owned surface state from a moved tab into an existing destination
 * surface of the same kind (e.g. moving a Files, Browser, or Mock-ups tab into a
 * window that already holds one) without discarding either window's open items.
 */
export function mergeTransferredSurfaceState(
  kind: SurfaceInstance["kind"],
  existing: JsonObject,
  incoming: JsonObject,
): JsonObject {
  if (kind === "files") return mergeFilesSurfaceState(existing, incoming);
  if (kind === "browser") return mergeBrowserSurfaceState(existing, incoming);
  if (kind === "mockups") return mergeMockupsSurfaceState(existing, incoming);
  return { ...existing, ...incoming };
}
