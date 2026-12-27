import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { consumeBrowserUrlOpenRequest, useBrowserUrlOpenRequest } from "@/stores/workbench/browser";
import type { BrowserTab } from "@/ui/features/explorer/browserTabs";
import type { SurfaceContract } from "@/ui/workbench/contracts";
import { freshBrowserTab, navigators, typedInto, webviewKey } from "./browserGuests";
import { readBrowserSurfaceState, type BrowserTabScrollPosition } from "./browserSurfaceState";
import { normalizeBrowserUrl, sameOrigin } from "./browserUrl";

const NO_SCROLL: Readonly<Record<string, BrowserTabScrollPosition>> = {};

/** The same function in every render, always with the latest body. */
function useSteady<Args extends unknown[], Result>(body: (...args: Args) => Result): (...args: Args) => Result {
  const latest = useRef(body);
  latest.current = body;
  return useCallback((...args: Args) => latest.current(...args), []);
}

/** The sites of one Browser: what is open, which one is in front, which ones sleep. */
export function useBrowserSites(contract: SurfaceContract, paneId: string) {
  const { snapshot } = contract.instanceState;
  const state = useMemo(() => readBrowserSurfaceState(contract.instanceState), [contract.instanceState, snapshot]);
  const { tabs, activeTabId, draftOpen, scrollByTabId = NO_SCROLL } = state;
  const activeTab = draftOpen ? null : tabs.find((tab) => tab.id === activeTabId) ?? tabs[0] ?? null;
  const activeId = activeTab?.id ?? null;
  // Explicit opt-in suspension for inactive tabs: never silently destroy a
  // stateful background tab on tab-count changes; the person puts sites to
  // sleep, sees which ones sleep, and opening one loads it again.
  const [putToSleep, setPutToSleep] = useState<ReadonlySet<string>>(() => new Set());
  const asleep = useMemo(
    () => new Set(tabs.filter((tab) => putToSleep.has(tab.id) && tab.id !== activeId).map((tab) => tab.id)),
    [activeId, putToSleep, tabs],
  );
  const read = () => readBrowserSurfaceState(contract.instanceState);

  function wake(id: string | null | undefined) {
    if (!id) return;
    setPutToSleep((before) => {
      if (!before.has(id)) return before;
      const next = new Set(before);
      next.delete(id);
      return next;
    });
  }
  // Retire the suspension flag on EVERY activation path (explicit click, closing
  // an active neighbor, URL open request, or external state patch) so a resumed
  // tab never silently re-suspends when switching away later.
  useEffect(() => wake(activeId), [activeId]);

  const select = (id: string, nextTabs: readonly BrowserTab[] = tabs) => {
    wake(id);
    contract.instanceState.patch({ tabs: nextTabs, activeTabId: id, draftOpen: false });
  };
  const replace = (previousId: string, nextTab: BrowserTab, activate = false) => {
    const current = read();
    if (!current.tabs.some((tab) => tab.id === previousId)) return;
    const nextTabs = current.tabs
      .filter((tab) => tab.id === previousId || tab.id !== nextTab.id)
      .map((tab) => (tab.id === previousId ? nextTab : tab));
    const nextActiveId = activate || current.activeTabId === previousId ? nextTab.id : current.activeTabId;
    wake(nextActiveId);
    contract.instanceState.patch({
      tabs: nextTabs,
      activeTabId: nextActiveId,
      draftOpen: activate ? false : current.draftOpen,
    });
  };
  const close = (id: string) => {
    const current = read();
    const index = current.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return;
    const remaining = current.tabs.filter((tab) => tab.id !== id);
    const nextActiveId = current.activeTabId === id
      ? remaining[Math.min(index, remaining.length - 1)]?.id ?? null
      : current.activeTabId;
    wake(id);
    wake(nextActiveId);
    const { [id]: gone, ...scroll } = current.scrollByTabId ?? {};
    contract.instanceState.patch({
      tabs: remaining,
      activeTabId: nextActiveId,
      ...(gone ? { scrollByTabId: scroll } : {}),
    });
  };
  const openInOwnTab = (url: string, given = false) => {
    const current = read();
    const existing = current.tabs.find((tab) => tab.source.url === url);
    const tab = existing ?? freshBrowserTab(url, current.tabs);
    if (given && !existing) typedInto(webviewKey(paneId, tab.id), url);
    select(tab.id, existing ? current.tabs : [...current.tabs, tab]);
  };

  // Markdown links (and other surfaces) open URLs here via the request
  // store; consume once handled so a remount doesn't replay a stale open.
  const request = useBrowserUrlOpenRequest();
  useEffect(() => {
    if (!request) return;
    if (request.targetSurfaceId && request.targetSurfaceId !== contract.identity.surfaceId) return;
    if (!consumeBrowserUrlOpenRequest(request.nonce)) return;
    const url = normalizeBrowserUrl(request.url);
    if (url) openInOwnTab(url);
  });

  return {
    tabs, activeTab, draftOpen, asleep, scrollByTabId, select, close,
    /** An address or a site the person chose. */
    openChosen: (url: string) => openInOwnTab(url, true),
    othersAwake: tabs.some((tab) => tab.id !== activeId && !asleep.has(tab.id)),
    sleepOthers: () => setPutToSleep(new Set(tabs.filter((tab) => tab.id !== activeId).map((tab) => tab.id))),
    openNew: () => contract.instanceState.patch({ draftOpen: true }),
    closeNew: () => {
      if (read().draftOpen) contract.instanceState.patch({ draftOpen: false });
    },
    /** A typed address on the open page's site loads inside its webview (its
     *  history and session stay); another site gets a webview of its own. */
    goTo: (url: string) => {
      if (!activeTab) return openInOwnTab(url, true);
      const key = webviewKey(paneId, activeTab.id);
      const navigate = navigators.get(key);
      if (navigate && sameOrigin(activeTab.source.url, url)) {
        typedInto(key, url);
        if (navigate(url)) return;
      }
      const next = freshBrowserTab(url, read().tabs);
      typedInto(webviewKey(paneId, next.id), url);
      replace(activeTab.id, next, true);
    },
    onOpenAddress: useSteady((previousId: string, url: string) => replace(previousId, freshBrowserTab(url, read().tabs))),
    onTabChange: useSteady((previousId: string, tab: BrowserTab) => replace(previousId, tab)),
    onScrollCapture: useSteady((tabId: string, { x, y }: BrowserTabScrollPosition) => {
      const current = read();
      if (!current.tabs.some((tab) => tab.id === tabId)) return;
      const before = current.scrollByTabId ?? NO_SCROLL;
      const next = { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) };
      const was = before[tabId] ?? { x: 0, y: 0 };
      if (was.x === next.x && was.y === next.y) return;
      contract.instanceState.patch({ scrollByTabId: { ...before, [tabId]: next } });
    }),
  };
}

export type BrowserSites = ReturnType<typeof useBrowserSites>;
