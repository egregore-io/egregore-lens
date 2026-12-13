import type { BrowserTab } from "@/ui/features/explorer/browserTabs";
import type {
  SurfaceInstanceStateContract,
  SurfaceInstanceStateDefinition,
} from "@/ui/workbench/contracts";

export type BrowserTabScrollPosition = {
  x: number;
  y: number;
};

export type BrowserSurfaceState = {
  tabs: readonly BrowserTab[];
  activeTabId: string | null;
  draftOpen: boolean;
  scrollByTabId?: Readonly<Record<string, BrowserTabScrollPosition>>;
};

export const browserSurfaceState: SurfaceInstanceStateDefinition = {
  create({ surface }) {
    const tabs = browserTabsFromParams(surface.params);
    const requested = surface.params?.activeTabId;
    const activeTabId =
      typeof requested === "string" && tabs.some((tab) => tab.id === requested)
        ? requested
        : (tabs[0]?.id ?? null);
    const scrollByTabId = browserScrollMapFromParams(surface.params, tabs);
    const initial: Record<string, unknown> = { tabs, activeTabId };
    if (Object.keys(scrollByTabId).length > 0) {
      initial.scrollByTabId = scrollByTabId;
    }
    return initial as { tabs: BrowserTab[]; activeTabId: string | null };
  },
};

export function readBrowserSurfaceState(
  contract: SurfaceInstanceStateContract,
): BrowserSurfaceState {
  const tabs = browserTabsFromParams(contract.snapshot);
  const requested = contract.snapshot.activeTabId;
  const scrollByTabId = browserScrollMapFromParams(contract.snapshot, tabs);
  return {
    tabs,
    draftOpen: contract.snapshot.draftOpen === true,
    activeTabId:
      typeof requested === "string" && tabs.some((tab) => tab.id === requested)
        ? requested
        : (tabs[0]?.id ?? null),
    ...(Object.keys(scrollByTabId).length > 0 ? { scrollByTabId } : {}),
  };
}

function browserScrollMapFromParams(
  params: Readonly<Record<string, unknown>> | undefined,
  tabs: readonly BrowserTab[],
): Record<string, BrowserTabScrollPosition> {
  const raw = params?.scrollByTabId;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const validIds = new Set(tabs.map((tab) => tab.id));
  const out: Record<string, BrowserTabScrollPosition> = {};
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!validIds.has(id) || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const x = (entry as { x?: unknown }).x;
    const y = (entry as { y?: unknown }).y;
    if (typeof x === "number" && Number.isFinite(x) && x >= 0 && typeof y === "number" && Number.isFinite(y) && y >= 0) {
      out[id] = { x: Math.round(x), y: Math.round(y) };
    }
  }
  return out;
}

export function browserTabsFromParams(
  params: Readonly<Record<string, unknown>> | undefined,
): BrowserTab[] {
  if (!params || !Array.isArray(params.tabs)) return [];
  return params.tabs.filter(isBrowserTab);
}

export function isBrowserTab(value: unknown): value is BrowserTab {
  if (!value || typeof value !== "object") return false;
  const tab = value as Partial<BrowserTab>;
  const source = tab.source;
  return (
    typeof tab.id === "string" &&
    typeof tab.title === "string" &&
    (tab.contentType === "url" || tab.contentType === "live") &&
    source?.kind === "url" &&
    typeof source.url === "string" &&
    isAllowedBrowserUrl(source.url) &&
    typeof tab.mode === "string" &&
    typeof tab.dirty === "boolean" &&
    Boolean(tab.capabilities)
  );
}

export function isAllowedBrowserUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.href === value
    );
  } catch {
    return false;
  }
}
