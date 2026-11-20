import type { BrowserTab } from "@/ui/features/explorer/browserTabs";
import type {
  SurfaceInstanceStateContract,
  SurfaceInstanceStateDefinition,
} from "@/ui/workbench/contracts";

export type BrowserSurfaceState = {
  tabs: readonly BrowserTab[];
  activeTabId: string | null;
  draftOpen: boolean;
};

export const browserSurfaceState: SurfaceInstanceStateDefinition = {
  create({ surface }) {
    const tabs = browserTabsFromParams(surface.params);
    const requested = surface.params?.activeTabId;
    const activeTabId =
      typeof requested === "string" && tabs.some((tab) => tab.id === requested)
        ? requested
        : (tabs[0]?.id ?? null);
    return { tabs, activeTabId };
  },
};

export function readBrowserSurfaceState(
  contract: SurfaceInstanceStateContract,
): BrowserSurfaceState {
  const tabs = browserTabsFromParams(contract.snapshot);
  const requested = contract.snapshot.activeTabId;
  return {
    tabs,
    draftOpen: contract.snapshot.draftOpen === true,
    activeTabId:
      typeof requested === "string" && tabs.some((tab) => tab.id === requested)
        ? requested
        : (tabs[0]?.id ?? null),
  };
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
