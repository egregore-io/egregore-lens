import { ChevronLeft, ChevronRight, ExternalLink, Globe, Moon, Pin, PinOff, Plus, RefreshCw, X } from "lucide-react";
import { WaveLines } from "@/ui/design/primitives/WaveLines";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button, IconButton } from "@/ui/design/primitives";
import { TabStrip, type TabStripItem } from "@/ui/design/patterns/navigation/TabStrip";
import { paneTabStripShortcuts } from "@/ui/design/patterns/navigation/tabShortcuts";
import { AddressBar } from "@/ui/features/explorer/AddressBar";
import {
  browserTabFromSource,
  type BrowserTab,
} from "@/ui/features/explorer/browserTabs";
import {
  consumeBrowserUrlOpenRequest,
  useBrowserUrlOpenRequest,
} from "@/stores/workbench/browser";
import type { PaneContribution, PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { usePhoneDrawerClose } from "@/ui/workbench/layout/PhoneDrawerContext";
import { BrowserDrawerControls } from "./BrowserDrawerControls";
import { BROWSER_SURFACE_ID, BROWSER_SURFACE_TITLE } from "./browserSurface";
import {
  browserSurfaceState,
  isAllowedBrowserUrl,
  readBrowserSurfaceState,
  type BrowserTabScrollPosition,
} from "./browserSurfaceState";
import { httpFallbackFor, normalizeBrowserUrl, sameOrigin } from "./browserUrl";
import "@/ui/features/explorer/ExplorerSurface.css";
import "./browser.css";

export const browserPaneContribution: PaneContribution = {
  id: BROWSER_SURFACE_ID,
  kind: "native",
  title: BROWSER_SURFACE_TITLE,
  Icon: Globe,
  defaultPane: {
    active: true,
    chrome: "inspector",
    kind: "browser",
    open: true,
    order: 1,
    pinned: true,
    slot: "right",
  },
  cardinality: 1,
  headerInset: "offset",
  detachable: true,
  instanceState: browserSurfaceState,
  Render: BrowserSurface,
};

const ADDRESS_PIN = "lens.browser.addressPinned";

function readAddressPin() {
  try {
    return window.localStorage.getItem(ADDRESS_PIN) === "true";
  } catch {
    return false;
  }
}

const NEW_TAB_ID = "browser:new-tab";
export const PHONE_MAX_MOUNTED_IFRAMES = 3;

export function BrowserSurface({
  contract,
  pane,
}: Partial<PaneContributionRenderProps>) {
  const surfaceContract = requireBrowserContract(contract);
  const sectionRef = useRef<HTMLElement>(null);
  const { tabs, activeTabId, draftOpen, scrollByTabId = {} } = readBrowserSurfaceState(surfaceContract.instanceState);
  const activeTab = draftOpen ? null : tabs.find((tab) => tab.id === activeTabId) ?? tabs[0] ?? null;
  const paneId = pane?.id ?? surfaceContract.identity.surfaceId;
  // Explicit opt-in suspension for inactive tabs: never silently destroy a
  // stateful background tab on tab-count changes; users can suspend inactive
  // tabs on demand, clearly signalled in the tab strip, and reload on click.
  const [suspendedTabIds, setSuspendedTabIds] = useState<ReadonlySet<string>>(() => new Set());
  // Bounded LRU of mounted phone iframes so switching A -> B -> A preserves
  // guests without keeping unbounded hidden iframes alive on mobile.
  const [phoneLruIds, setPhoneLruIds] = useState<readonly string[]>(() =>
    activeTab ? [activeTab.id] : [],
  );

  useEffect(() => {
    const currentId = activeTab?.id;
    const validIds = new Set(tabs.map((tab) => tab.id));
    setPhoneLruIds((prev) => {
      const filtered = prev.filter((id) => validIds.has(id) && id !== currentId);
      const next = currentId ? [currentId, ...filtered] : filtered;
      const capped = next.slice(0, PHONE_MAX_MOUNTED_IFRAMES);
      if (capped.length === prev.length && capped.every((id, i) => id === prev[i])) {
        return prev;
      }
      return capped;
    });
  }, [activeTab?.id, tabs]);

  const phoneMountedSet = new Set<string>(phoneLruIds.slice(0, PHONE_MAX_MOUNTED_IFRAMES));
  if (activeTab) {
    if (!phoneMountedSet.has(activeTab.id) && phoneMountedSet.size >= PHONE_MAX_MOUNTED_IFRAMES) {
      const last = [...phoneMountedSet].at(-1);
      if (last) phoneMountedSet.delete(last);
    }
    phoneMountedSet.add(activeTab.id);
  }

  const presentTabIds = new Set(tabs.map((tab) => tab.id));
  const effectiveSuspendedTabIds = new Set<string>();
  for (const id of suspendedTabIds) {
    if (presentTabIds.has(id) && id !== activeTab?.id) {
      effectiveSuspendedTabIds.add(id);
    }
  }
  const hasSuspendableInactiveTabs = tabs.some(
    (tab) => tab.id !== activeTab?.id && !effectiveSuspendedTabIds.has(tab.id),
  );

  function suspendInactiveTabs() {
    const next = new Set(effectiveSuspendedTabIds);
    for (const tab of tabs) {
      if (tab.id !== activeTab?.id) next.add(tab.id);
    }
    setSuspendedTabIds(next);
  }

  function clearSuspendedTab(id: string | null | undefined) {
    if (!id) return;
    setSuspendedTabIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }

  // Retire the suspension flag on EVERY activation path (explicit click, closing
  // an active neighbor, URL open request, or external state patch) so a resumed
  // tab never silently re-suspends when switching away later.
  useEffect(() => {
    clearSuspendedTab(activeTab?.id);
  }, [activeTab?.id]);

  function setActiveBrowserTab(
    id: string,
    nextTabs: readonly BrowserTab[] = tabs,
  ) {
    clearSuspendedTab(id);
    surfaceContract.instanceState.patch({
      tabs: nextTabs,
      activeTabId: id,
      draftOpen: false,
    });
  }

  function updateBrowserTab(previousId: string, nextTab: BrowserTab) {
    replaceBrowserTab(previousId, nextTab);
  }

  function replaceBrowserTab(previousId: string, nextTab: BrowserTab, activate = false) {
    const current = readBrowserSurfaceState(surfaceContract.instanceState);
    if (!current.tabs.some((tab) => tab.id === previousId)) return;
    const nextTabs = current.tabs
      .filter((tab) => tab.id === previousId || tab.id !== nextTab.id)
      .map((tab) => tab.id === previousId ? nextTab : tab);
    const nextActiveId =
      activate || current.activeTabId === previousId ? nextTab.id : current.activeTabId;
    clearSuspendedTab(nextActiveId);
    surfaceContract.instanceState.patch({
      tabs: nextTabs,
      activeTabId: nextActiveId,
      draftOpen: activate ? false : current.draftOpen,
    });
  }

  function closeBrowserTab(id: string) {
    const current = readBrowserSurfaceState(surfaceContract.instanceState);
    if (id === NEW_TAB_ID) {
      if (current.draftOpen) surfaceContract.instanceState.patch({ draftOpen: false });
      return;
    }
    const index = current.tabs.findIndex(tab => tab.id === id);
    if (index < 0) return;
    const remaining = current.tabs.filter(tab => tab.id !== id);
    const nextActiveTabId = current.activeTabId === id
      ? remaining[Math.min(index, remaining.length - 1)]?.id ?? null
      : current.activeTabId;
    clearSuspendedTab(id);
    clearSuspendedTab(nextActiveTabId);
    const currentScroll = current.scrollByTabId ?? {};
    const nextScroll = { ...currentScroll };
    delete nextScroll[id];
    surfaceContract.instanceState.patch({
      tabs: remaining,
      activeTabId: nextActiveTabId,
      ...(Object.keys(currentScroll).length > 0 ? { scrollByTabId: nextScroll } : {}),
    });
  }

  function recordTabScroll(tabId: string, position: BrowserTabScrollPosition) {
    const current = readBrowserSurfaceState(surfaceContract.instanceState);
    if (!current.tabs.some((tab) => tab.id === tabId)) return;
    const currentScroll = current.scrollByTabId ?? {};
    const prev = currentScroll[tabId];
    const nextPos = {
      x: Math.max(0, Math.round(position.x)),
      y: Math.max(0, Math.round(position.y)),
    };
    if (prev && prev.x === nextPos.x && prev.y === nextPos.y) return;
    surfaceContract.instanceState.patch({
      scrollByTabId: { ...currentScroll, [tabId]: nextPos },
    });
  }

  function openNewTab() {
    surfaceContract.instanceState.patch({ draftOpen: true });
    if (draftOpen) sectionRef.current?.querySelector<HTMLInputElement>("input")?.focus();
  }

  // Markdown links (and other surfaces) open URLs here via the request
  // store; consume once handled so a remount doesn't replay a stale open.
  const urlOpenRequest = useBrowserUrlOpenRequest();
  useEffect(() => {
    if (!urlOpenRequest) return;
    if (
      urlOpenRequest.targetSurfaceId &&
      urlOpenRequest.targetSurfaceId !== surfaceContract.identity.surfaceId
    ) {
      return;
    }
    if (!consumeBrowserUrlOpenRequest(urlOpenRequest.nonce)) return;
    const normalized = normalizeBrowserUrl(urlOpenRequest.url);
    if (!normalized) return;
    const current = readBrowserSurfaceState(surfaceContract.instanceState);
    const existing = current.tabs.find((tab) => tab.source.url === normalized);
    const tab = existing ?? freshBrowserTab(normalized, current.tabs);
    setActiveBrowserTab(tab.id, existing ? current.tabs : [...current.tabs, tab]);
  });

  // A typed address on the open page's site loads inside its webview (its
  // history and session stay); another site gets a webview of its own.
  const openUrl = (value: string) => {
    const normalized = normalizeBrowserUrl(value);
    if (!normalized) return;
    const current = readBrowserSurfaceState(surfaceContract.instanceState);
    if (activeTab) {
      const navigate = navigators.get(webviewKey(paneId, activeTab.id));
      if (navigate && sameOrigin(activeTab.source.url, normalized) && navigate(normalized)) return;
      replaceBrowserTab(activeTab.id, freshBrowserTab(normalized, current.tabs), true);
      return;
    }
    const existing = current.tabs.find((tab) => tab.source.url === normalized);
    const tab = existing ?? freshBrowserTab(normalized, current.tabs);
    setActiveBrowserTab(tab.id, existing ? current.tabs : [...current.tabs, tab]);
  };

  const mobile = typeof document !== "undefined" && document.documentElement.hasAttribute("data-lens-mobile");
  const closeDrawer = usePhoneDrawerClose();
  const [reload, setReload] = useState(0);
  const [pinned, setPinned] = useState(readAddressPin);
  const [dismissed, setDismissed] = useState(false);
  const [editingDrawer, setEditingDrawer] = useState(false);
  const [resetCount, setResetCount] = useState(0);
  const focusAddress = () => {
    const input = sectionRef.current?.querySelector<HTMLInputElement>(".file-path-bar input");
    input?.focus({ preventScroll: true });
    input?.select();
  };
  useEffect(() => {
    if (!activeTab || mobile || closeDrawer) return;
    return window.lensElectron?.onBrowserAddressShortcut?.((guestId) => {
      const guest = sectionRef.current?.querySelector<BrowserWebviewElement>('webview[aria-hidden="false"]');
      if (!guest?.isConnected) return;
      try {
        if (guest.getWebContentsId?.() === guestId) focusAddress();
      } catch {
        // The guest may have been replaced while the shortcut was in flight.
      }
    });
  }, [activeTab?.id, mobile, closeDrawer]);

  const dismissAddress = () => {
    setDismissed(true);
    setEditingDrawer(false);
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && sectionRef.current?.contains(focused)) focused.blur();
  };
  const togglePin = () => {
    setPinned(!pinned);
    try {
      window.localStorage.setItem(ADDRESS_PIN, String(!pinned));
    } catch {
      // Keep the choice for this mount if storage is unavailable.
    }
    if (pinned) dismissAddress();
  };
  const pinLabel = pinned ? "Unpin address bar" : "Pin address bar";
  const address = (
    <AddressBar
      key={draftOpen ? "new-tab" : `website-${resetCount}`}
      ariaLabel="Web URL"
      autoFocus={draftOpen || (Boolean(closeDrawer) && editingDrawer)}
      errorMessage="Enter a valid URL."
      initialValue={activeTab?.source.url ?? ""}
      leading={mobile || closeDrawer || !activeTab ? null : <BrowserNavigationControls webview={webviewKey(paneId, activeTab.id)} />}
      onSubmit={(value) => {
        openUrl(value);
        dismissAddress();
      }}
      trailing={!closeDrawer && (
        <IconButton type="button" variant="ghost" className="file-path-action"
          aria-label={pinLabel} title={pinLabel} aria-pressed={pinned} onClick={togglePin}>
          {pinned ? <PinOff size={14} /> : <Pin size={14} />}
        </IconButton>
      )}
      placeholder="https://example.com"
      submitLabel="Open web URL"
      validate={isValidUrlInput}
    />
  );
  return (
    <section className={closeDrawer ? "browser-surface browser-drawer" : "browser-surface"} ref={sectionRef}
      onKeyDown={(event) => {
        if (event.defaultPrevented) return;
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "l") {
          event.preventDefault();
          if (closeDrawer && activeTab && !editingDrawer) setEditingDrawer(true);
          else focusAddress();
        } else if (event.key === "Escape" && (event.target as Element).closest(".file-path-bar")) {
          event.preventDefault();
          event.stopPropagation();
          if (draftOpen) closeBrowserTab(NEW_TAB_ID);
          setResetCount(value => value + 1);
          dismissAddress();
        }
      }}
    >
      {closeDrawer ? (
        <BrowserDrawerControls
          address={address}
          editing={editingDrawer}
          onEdit={() => setEditingDrawer(true)}
          onDismissEdit={() => setEditingDrawer(false)}
          activeTab={activeTab}
          draftId={draftOpen ? NEW_TAB_ID : null}
          tabs={tabs}
          onClose={closeDrawer}
          onCloseTab={id => {
            setEditingDrawer(false);
            closeBrowserTab(id);
          }}
          onNewTab={() => {
            setEditingDrawer(false);
            openNewTab();
          }}
          onSelect={setActiveBrowserTab}
          onReload={() => setReload(value => value + 1)}
        />
      ) : (
        <div className="browser-head" data-dismissed={dismissed} onMouseEnter={() => setDismissed(false)}>
          <BrowserWebsiteTabs
            activeId={draftOpen ? NEW_TAB_ID : activeTab?.id ?? null}
            contract={surfaceContract}
            draftOpen={draftOpen}
            hasSuspendableInactiveTabs={hasSuspendableInactiveTabs}
            onClose={closeBrowserTab}
            onNewTab={openNewTab}
            onSelect={(id) => {
              if (id === NEW_TAB_ID) openNewTab();
              else if (id === activeTab?.id) focusAddress();
              else setActiveBrowserTab(id);
            }}
            onSuspendInactive={suspendInactiveTabs}
            suspendedTabIds={effectiveSuspendedTabIds}
            tabs={tabs}
          />
          {activeTab && (
            <div className="browser-address" data-fixed={pinned}>
              {address}
            </div>
          )}
        </div>
      )}
      <div className="browser-content" data-testid="browser-content">
        {mobile || closeDrawer ? (
          tabs.length > 0 ? (
            <>
              {tabs
                .filter(
                  (tab) =>
                    tab.id === activeTab?.id ||
                    (!effectiveSuspendedTabIds.has(tab.id) && phoneMountedSet.has(tab.id)),
                )
                .map((tab) => {
                  const isActive = tab.id === activeTab?.id;
                  const canEmbed = isAllowedBrowserUrl(tab.source.url) && tab.source.url.startsWith("https://");
                  return (
                    <div
                      key={tab.id}
                      className="browser-phone-preview"
                      aria-hidden={!isActive || undefined}
                      hidden={!isActive}
                      style={!isActive ? { display: "none" } : undefined}
                    >
                      {canEmbed && (
                        <iframe
                          key={`${reload}:${tab.id}`}
                          className="browser-webview"
                          title={isActive ? "Linked page" : undefined}
                          sandbox="allow-scripts"
                          referrerPolicy="no-referrer"
                          src={tab.source.url}
                        />
                      )}
                      {isActive && (!closeDrawer || !canEmbed) && (
                        <a href={tab.source.url} target="_blank" rel="noopener noreferrer">
                          Open in browser <ExternalLink size={16} />
                        </a>
                      )}
                    </div>
                  );
                })}
            </>
          ) : null
        ) : tabs.length > 0 ? (
          <BrowserTabContent
            activeTabId={activeTab?.id ?? null}
            onOpenAddress={(previousId, url) => {
              const current = readBrowserSurfaceState(surfaceContract.instanceState);
              replaceBrowserTab(previousId, freshBrowserTab(url, current.tabs));
            }}
            onScrollCapture={recordTabScroll}
            onTabChange={updateBrowserTab}
            paneId={paneId}
            scrollByTabId={scrollByTabId}
            suspendedTabIds={effectiveSuspendedTabIds}
            tabs={tabs}
          />
        ) : null}
        {!activeTab ? <BrowserEmptyState address={closeDrawer ? null : address} /> : null}
      </div>
    </section>
  );
}

function requireBrowserContract(
  contract: PaneContributionRenderProps["contract"] | undefined,
): NonNullable<PaneContributionRenderProps["contract"]> {
  if (!contract) {
    throw new Error("Browser surface requires a reconciled surface contract.");
  }
  return contract;
}

/** This pane's webview for a tab: the same tab can be open in two panes. */
function webviewKey(paneId: string, tabId: string): string {
  return `${paneId}:${tabId}`;
}

/** A tab for `url` whose id no open tab has (ids keep the address a tab was opened with). */
function freshBrowserTab(url: string, tabs: readonly BrowserTab[]): BrowserTab {
  const tab = browserTabFromSource(url);
  let id = tab.id;
  for (let n = 2; tabs.some((existing) => existing.id === id); n += 1) id = `${tab.id}#${n}`;
  return { ...tab, id };
}

function BrowserNavigationControls({ webview }: { webview: string | null }) {
  return (
    <div className="browser-navigation-controls" aria-label="Browser navigation controls">
      <IconButton
        aria-label="Go back"
        className="browser-nav-button"
        disabled={!webview}
        onClick={() => {
          if (webview) window.lensBrowserWebviews?.[webview]?.goBack?.();
        }}
        title="Go back"
        type="button"
        variant="ghost"
      >
        <ChevronLeft size={13} />
      </IconButton>
      <IconButton
        aria-label="Go forward"
        className="browser-nav-button"
        disabled={!webview}
        onClick={() => {
          if (webview) window.lensBrowserWebviews?.[webview]?.goForward?.();
        }}
        title="Go forward"
        type="button"
        variant="ghost"
      >
        <ChevronRight size={13} />
      </IconButton>
      <IconButton
        aria-label="Reload"
        className="browser-nav-button"
        disabled={!webview}
        onClick={() => {
          if (webview) window.lensBrowserWebviews?.[webview]?.reload?.();
        }}
        title="Reload"
        type="button"
        variant="ghost"
      >
        <RefreshCw size={13} />
      </IconButton>
    </div>
  );
}

function BrowserWebsiteTabs({
  contract,
  draftOpen,
  hasSuspendableInactiveTabs,
  onClose,
  onNewTab,
  onSelect,
  onSuspendInactive,
  suspendedTabIds,
  activeId,
  tabs,
}: {
  contract?: Partial<PaneContributionRenderProps>["contract"];
  draftOpen: boolean;
  hasSuspendableInactiveTabs: boolean;
  onClose: (id: string) => void;
  onNewTab: () => void;
  onSelect: (id: string) => void;
  onSuspendInactive: () => void;
  suspendedTabIds: ReadonlySet<string>;
  activeId: string | null;
  tabs: readonly BrowserTab[];
}) {
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const selected = strip.current?.querySelector<HTMLElement>('.browser-web-tab-shell[data-active="true"]');
    const list = selected?.parentElement;
    if (!selected || !list) return;
    const reveal = () => selected.scrollIntoView?.({ inline: "nearest", block: "nearest" });
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    observer.observe(selected);
    return () => observer.disconnect();
  }, [activeId, tabs.length]);

  const closeButton = (id: string, title: string) => (
    <IconButton aria-label={`Close ${title}`} title={`Close ${title}`} type="button"
      className="file-preview-tab-close browser-page-close" variant="ghost" onClick={() => onClose(id)}>
      <X size={12} />
    </IconButton>
  );

  const items: TabStripItem[] = tabs.map((tab) => {
    const suspended = suspendedTabIds.has(tab.id);
    return {
      action: (
        <>
          <IconButton
            aria-label={`Open ${tab.title} in new pane`}
            className="file-preview-tab-close browser-page-promote"
            onClick={(event) => {
              event.stopPropagation();
              promoteTab(tab, contract);
            }}
            title={`Open ${tab.title} in new pane`}
            type="button"
            variant="ghost"
          >
            <ExternalLink size={12} />
          </IconButton>
          {closeButton(tab.id, tab.title)}
        </>
      ),
      className: suspended
        ? "file-preview-web-tab lens-button browser-web-tab-suspended"
        : "file-preview-web-tab lens-button",
      id: tab.id,
      label: <><Globe size={13} aria-hidden="true" /><span>{tab.title}</span></>,
      shellClassName: "file-preview-tab-shell browser-web-tab-shell",
      title: suspended
        ? `${tab.title} (suspended — click to reload)\n${tab.source.url}`
        : `${tab.title}\n${tab.source.url}`,
    };
  });
  if (draftOpen) {
    items.push({
      id: NEW_TAB_ID,
      action: closeButton(NEW_TAB_ID, "new tab"),
      label: <span>New tab</span>,
      title: "New tab",
      className: "file-preview-web-tab lens-button",
      shellClassName: "file-preview-tab-shell browser-web-tab-shell",
    });
  }
  return (
    <div ref={strip} className="browser-website-tabs" {...paneTabStripShortcuts(activeId, onClose)}>
      <TabStrip
        activeId={activeId}
        ariaLabel="Open websites"
        className="file-preview-web-tabs"
        onClose={onClose}
        items={items}
        onSelect={onSelect}
      />
      {hasSuspendableInactiveTabs ? (
        <IconButton
          aria-label="Suspend inactive tabs"
          className="browser-suspend-tabs"
          onClick={onSuspendInactive}
          title="Suspend inactive tabs to free memory"
          type="button"
          variant="ghost"
        >
          <Moon size={12} />
        </IconButton>
      ) : null}
      <IconButton aria-label="New tab" className="browser-new-tab" onClick={onNewTab}
        title="New tab" type="button" variant="ghost">
        <Plus size={13} />
      </IconButton>
    </div>
  );
}

type OpenAddress = (previousId: string, url: string) => void;

function BrowserTabContent({
  activeTabId,
  onOpenAddress,
  onScrollCapture,
  onTabChange,
  paneId,
  scrollByTabId,
  suspendedTabIds,
  tabs,
}: {
  activeTabId: string | null;
  onOpenAddress: OpenAddress;
  onScrollCapture: (tabId: string, position: BrowserTabScrollPosition) => void;
  onTabChange: (previousId: string, tab: BrowserTab) => void;
  paneId?: string;
  scrollByTabId: Readonly<Record<string, BrowserTabScrollPosition>>;
  suspendedTabIds: ReadonlySet<string>;
  tabs: readonly BrowserTab[];
}) {
  return (
    <div className="browser-webview-stack">
      {tabs
        .filter((tab) => !suspendedTabIds.has(tab.id) || tab.id === activeTabId)
        .map((tab) => (
          <BrowserWebView
            active={tab.id === activeTabId}
            key={tab.id}
            onOpenAddress={onOpenAddress}
            onScrollCapture={onScrollCapture}
            onTabChange={onTabChange}
            paneId={paneId}
            savedScroll={scrollByTabId[tab.id]}
            tab={tab}
          />
        ))}
    </div>
  );
}

function BrowserWebView({
  active,
  onOpenAddress,
  onScrollCapture,
  onTabChange,
  paneId,
  savedScroll,
  tab,
}: {
  active: boolean;
  /** Open another site's address in this tab's place (a webview and session of its own). */
  onOpenAddress: OpenAddress;
  onScrollCapture: (tabId: string, position: BrowserTabScrollPosition) => void;
  onTabChange: (previousId: string, tab: BrowserTab) => void;
  paneId?: string;
  savedScroll?: BrowserTabScrollPosition;
  tab: BrowserTab;
}) {
  const ref = useRef<BrowserWebviewElement | null>(null);
  const [guestHandle, setGuestHandle] = useState<{
    identity: string;
    partition: string;
  } | null>(null);
  const [guestError, setGuestError] = useState<string | null>(null);
  const [loadFailure, setLoadFailure] = useState<{ reason: string; url: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  // The guest's current owned load (see `navigate`): a later request or a commit advances it.
  const requestRef = useRef(0);
  // The main-frame address the guest is navigating to or on (did-start, redirect, commit).
  const navigationRef = useRef<string | null>(null);
  // The current owned load (see `navigate`): its request, whether its own
  // main-frame navigation has started, and the address it is on now (its
  // redirects included). A failure of it names that address.
  const ownedRef = useRef<{ request: number; started: boolean; target: string } | null>(null);
  // The request a native main-frame failure (did-fail-load) was shown for:
  // the promise of that same attempt never overwrites it.
  const nativeFailureRef = useRef<number | null>(null);
  const surfaceId = webviewKey(paneId ?? "browser", tab.id);
  // The guest's binding, fixed when this webview mounts: the page it opened
  // on and that page's scope. Later navigations (links, redirects, Back)
  // happen inside the guest, keeping its history and its session (the
  // partition of the site it OPENED on, also for a followed page on another
  // site), and are committed to the tab for the address bar. They never
  // re-bind the guest (that loaded the opening page again, in a loop on a
  // redirect into another scope) and never widen it to the destination's
  // scope. Reopening the tab (a remount) opens the committed page directly,
  // with its own scope and its own site's session.
  const [binding] = useState(() => ({
    sourceUrl: tab.source.url,
    allowlistScope: tab.contentType === "live" ? "browser:live" : "browser:url",
    agentDrivable: tab.capabilities.agentDrivable,
  }));
  const { sourceUrl, allowlistScope, agentDrivable } = binding;

  useEffect(() => {
    let cancelled = false;
    let resolved: { identity: string; partition: string } | null = null;
    const resolveGuest = window.lensElectron?.browserResolveGuest;
    const disposeGuest = window.lensElectron?.browserDisposeGuest;
    const release = (handle: { identity: string }) => {
      void disposeGuest?.({ identity: handle.identity, surfaceId }).catch((error) => {
        console.error("Could not release browser guest", error);
      });
    };
    setGuestHandle(null);
    setGuestError(null);
    if (!resolveGuest) {
      setGuestError("The desktop browser connection is unavailable. Open this page in Lens desktop.");
      return;
    }
    async function resolve() {
      try {
        const handle = await resolveGuest!({
          surfaceId,
          binding: { guest: {
            source: { kind: "url", url: sourceUrl },
            allowlistScope,
            agentDrivable,
          } },
        });
        if (cancelled) {
          release(handle);
          return;
        }
        resolved = handle;
        setGuestHandle(handle);
      } catch (error) {
        if (!cancelled) {
          setGuestError(error instanceof Error ? error.message : "Could not open the browser connection.");
        }
      }
    }
    void resolve();
    return () => {
      cancelled = true;
      if (resolved) release(resolved);
    };
  }, [surfaceId, binding, attempt]);

  useEffect(() => {
    const webview = ref.current;
    if (!guestHandle || !webview) return;
    registerBrowserWebview(surfaceId, webview);
    const commitNavigation = () => {
      const nextUrl = webview.getURL?.();
      if (!nextUrl || !isAllowedBrowserUrl(nextUrl)) return;
      const nextCanonical = browserTabFromSource(nextUrl);
      const nextTitle = webview.getTitle?.() || nextCanonical.title;
      // Same tab (same id): its webview stays mounted.
      onTabChange(tab.id, { ...nextCanonical, id: tab.id, title: nextTitle });
    };
    // A page that cannot load leaves the guest blank: say why instead.
    const failed = (event: Event) => {
      const failure = event as Event & {
        errorCode?: number; errorDescription?: string; validatedURL?: string; isMainFrame?: boolean;
      };
      // -3 is an aborted load (a redirect or a newer navigation), not a failure.
      if (failure.isMainFrame === false || failure.errorCode === -3) return;
      // A failure of an address the guest has since left (another navigation
      // started, redirected or committed) is stale: never shown, never retried.
      const current = navigationRef.current;
      if (current && failure.validatedURL && failure.validatedURL !== current) return;
      setLoadFailure({
        reason: failure.errorDescription || `Error ${failure.errorCode ?? ""}`.trim(),
        url: failure.validatedURL || webview.getURL?.() || tab.source.url,
      });
      nativeFailureRef.current = requestRef.current;
    };
    const started = () => setLoadFailure(null);
    // A load this tab asks for (a typed same-site address, Try again) owns
    // its result: Electron's loadURL rejects on failure, and a newer or
    // redirected navigation aborts it (-3), which is not a failure. Its
    // result counts only while it is still this guest's current request: a
    // later load, a page committing meanwhile, or another main-frame
    // navigation STARTING (a link, a script) makes an earlier request's late
    // rejection stale (never shown, never offered for retry). Its failure
    // names the address the attempt is on (after its redirects), and the
    // native failure of the same attempt, when it came, stands.
    const navigate = (url: string): boolean => {
      if (typeof webview.loadURL !== "function") return false;
      const request = ++requestRef.current;
      ownedRef.current = { request, started: false, target: url };
      nativeFailureRef.current = null;
      setLoadFailure(null);
      let pending: unknown;
      try {
        pending = webview.loadURL(url);
      } catch (error) {
        pending = Promise.reject(error);
      }
      void Promise.resolve(pending).catch((error: unknown) => {
        if (request !== requestRef.current || nativeFailureRef.current === request) return;
        const failure = loadRejection(error, url);
        if (!failure) return;
        const owned = ownedRef.current;
        setLoadFailure(owned?.request === request && owned.started ? { ...failure, url: owned.target } : failure);
      });
      return true;
    };
    // A main-frame page commit, full or in-page (pushState, a hash): every
    // earlier owned load is retired, and it is now the guest's navigation.
    const committed = (event: Event) => {
      const page = event as Event & { url?: string; isMainFrame?: boolean };
      if (page.isMainFrame === false) return;
      requestRef.current += 1;
      if (page.url) navigationRef.current = page.url;
    };
    // The navigation the guest is on now (started, or redirected to): only a
    // failure of that address is current. A start is the owned load's own
    // (the first, of its address) or an independent navigation, which
    // retires every earlier owned load; a redirect stays inside its attempt.
    const navigating = (event: Event) => {
      const start = event as Event & { url?: string; isMainFrame?: boolean; isInPlace?: boolean };
      if (start.isMainFrame === false || !start.url) return;
      navigationRef.current = start.url;
      const owned = ownedRef.current;
      if (owned && owned.request === requestRef.current && !owned.started && sameAddress(start.url, owned.target)) {
        owned.started = true;
        owned.target = start.url;
        return;
      }
      requestRef.current += 1;
      ownedRef.current = null;
    };
    const redirected = (event: Event) => {
      const hop = event as Event & { url?: string; isMainFrame?: boolean };
      if (hop.isMainFrame === false || !hop.url) return;
      navigationRef.current = hop.url;
      const owned = ownedRef.current;
      if (owned && owned.request === requestRef.current && owned.started) owned.target = hop.url;
    };
    // Electron can throw synchronously during attachment or teardown, before
    // there is a promise to reject. Scroll bookkeeping must never block disposal.
    const runScrollScript = async (script: string) => {
      if (!webview.isConnected) return;
      try {
        return await webview.executeJavaScript?.(script);
      } catch {
        return undefined;
      }
    };
    const restoreSavedScroll = () => {
      if (!savedScroll || (savedScroll.x === 0 && savedScroll.y === 0)) return;
      void runScrollScript(`window.scrollTo(${Math.round(savedScroll.x)}, ${Math.round(savedScroll.y)});`);
    };
    const captureScroll = () => {
      void runScrollScript("({ x: window.scrollX || 0, y: window.scrollY || 0 })")
        .then((pos: unknown) => {
          if (
            pos &&
            typeof pos === "object" &&
            typeof (pos as { x?: unknown }).x === "number" &&
            typeof (pos as { y?: unknown }).y === "number"
          ) {
            onScrollCapture(tab.id, {
              x: (pos as { x: number }).x,
              y: (pos as { y: number }).y,
            });
          }
        })
        .catch(() => {});
    };
    navigators.set(surfaceId, navigate);
    webview.addEventListener("did-start-navigation", navigating);
    webview.addEventListener("did-redirect-navigation", redirected);
    webview.addEventListener("did-navigate", committed);
    webview.addEventListener("did-navigate-in-page", committed);
    webview.addEventListener("did-navigate", commitNavigation);
    webview.addEventListener("did-navigate-in-page", commitNavigation);
    webview.addEventListener("page-title-updated", commitNavigation);
    webview.addEventListener("did-fail-load", failed);
    webview.addEventListener("did-start-loading", started);
    webview.addEventListener("dom-ready", restoreSavedScroll);
    webview.addEventListener("did-stop-loading", restoreSavedScroll);
    return () => {
      captureScroll();
      if (navigators.get(surfaceId) === navigate) navigators.delete(surfaceId);
      unregisterBrowserWebview(surfaceId, webview);
      webview.removeEventListener("did-start-navigation", navigating);
      webview.removeEventListener("did-redirect-navigation", redirected);
      webview.removeEventListener("did-navigate-in-page", committed);
      webview.removeEventListener("did-navigate", committed);
      webview.removeEventListener("did-navigate", commitNavigation);
      webview.removeEventListener("did-navigate-in-page", commitNavigation);
      webview.removeEventListener("page-title-updated", commitNavigation);
      webview.removeEventListener("did-fail-load", failed);
      webview.removeEventListener("did-start-loading", started);
      webview.removeEventListener("dom-ready", restoreSavedScroll);
      webview.removeEventListener("did-stop-loading", restoreSavedScroll);
    };
  }, [guestHandle, onScrollCapture, onTabChange, savedScroll, surfaceId, tab]);

  // Electron fixes a webview's partition at first navigation. Mounting it
  // before host authorization creates a rejected guest that cannot recover
  // when the asynchronous partition arrives.
  if (!guestHandle) {
    return (
      <div
        aria-hidden={!active}
        className="browser-webview-state routed-preview-stub browser-placeholder"
        role={guestError ? "alert" : "status"}
      >
        <strong>{guestError ? "Browser could not open" : "Opening browser…"}</strong>
        {guestError ? <>
          <span>{guestError}</span>
          <Button onClick={() => setAttempt((value) => value + 1)} type="button" variant="ghost">
            Retry browser
          </Button>
        </> : null}
      </div>
    );
  }

  const httpFallback = loadFailure ? httpFallbackFor(loadFailure.url) : null;
  return (
    <>
      <webview
        allowpopups={false}
        aria-hidden={!active}
        className="browser-webview"
        data-testid="browser-webview"
        partition={guestHandle.partition}
        ref={ref}
        src={sourceUrl}
        tabIndex={active ? 0 : -1}
      />
      {loadFailure ? (
        <div
          aria-hidden={!active}
          className="browser-webview-state routed-preview-stub browser-placeholder browser-load-failure"
          role="alert"
        >
          <strong>Page did not load</strong>
          <span title={loadFailure.url}>{loadFailure.reason}</span>
          <span className="browser-load-failure-actions">
            <Button
              onClick={() => {
                // Retry the address that failed (reload would repeat the last page that committed).
                if (!navigators.get(surfaceId)?.(loadFailure.url)) ref.current?.reload?.();
              }}
              type="button"
              variant="ghost"
            >
              Try again
            </Button>
            {httpFallback ? (
              <Button onClick={() => onOpenAddress(tab.id, httpFallback)} title={httpFallback} type="button" variant="ghost">
                Open over http
              </Button>
            ) : null}
          </span>
        </div>
      ) : null}
    </>
  );
}

function BrowserEmptyState({ address }: { address: React.ReactNode }) {
  return (
    <div className="browser-start">
      <div className="browser-start-card">
        <WaveLines className="browser-start-wave" />
        <div className="browser-start-mark"><Globe size={22} aria-hidden="true" /></div>
        <strong>Open a website</strong>
        <span>Enter a URL to open a Web tab.</span>
        {address && <div className="browser-address" data-fixed="true">{address}</div>}
      </div>
    </div>
  );
}

function promoteTab(tab: BrowserTab, contract?: Partial<PaneContributionRenderProps>["contract"]) {
  if (contract?.capabilities.layout.available !== true) return;
  contract.capabilities.layout.openSurface({
    kind: BROWSER_SURFACE_ID,
    title: tab.title,
    placement: "split",
    regionAffinity: "right",
    params: {
      tabs: [tab],
      activeTabId: tab.id,
    },
  });
}

function isValidUrlInput(value: string): boolean {
  return normalizeBrowserUrl(value) != null;
}

/** Each mounted webview's owned load, by `<pane id>:<tab id>` (false: it cannot load an address). */
const navigators = new Map<string, (url: string) => boolean>();

/**
 * A rejected loadURL as a failure to show, or null when the load was only
 * aborted or superseded (ERR_ABORTED, -3: a redirect or a newer navigation).
 */
function loadRejection(error: unknown, url: string): { reason: string; url: string } | null {
  const fields = (error && typeof error === "object" ? error : {}) as { code?: unknown; errno?: unknown; message?: unknown; url?: unknown };
  const message = typeof fields.message === "string" ? fields.message : String(error);
  const code = typeof fields.code === "string" ? fields.code : /\b(ERR_[A-Z_]+)\b/.exec(message)?.[1] ?? null;
  if (code === "ERR_ABORTED" || fields.errno === -3 || /\(-3\)/.test(message)) return null;
  return { reason: code ?? message, url: typeof fields.url === "string" && fields.url ? fields.url : url };
}

/** The same address, written either way (`https://a.test` and `https://a.test/`). */
function sameAddress(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

function registerBrowserWebview(id: string, webview: BrowserWebviewElement) {
  window.lensBrowserWebviews = {
    ...(window.lensBrowserWebviews ?? {}),
    [id]: webview,
  };
}

function unregisterBrowserWebview(id: string, webview: BrowserWebviewElement) {
  if (window.lensBrowserWebviews?.[id] !== webview) return;
  const next = { ...window.lensBrowserWebviews };
  delete next[id];
  window.lensBrowserWebviews = next;
}

type BrowserWebviewElement = HTMLElement & {
  getWebContentsId?: () => number;
  executeJavaScript?: (code: string) => Promise<unknown>;
  getTitle?: () => string;
  getURL?: () => string;
  goBack?: () => void;
  goForward?: () => void;
  loadURL?: (url: string) => Promise<void>;
  reload?: () => void;
};
