import { ChevronLeft, ChevronRight, ExternalLink, FileText, Globe, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { IconButton } from "@/ui/design/primitives";
import { TabStrip, type TabStripItem } from "@/ui/design/patterns/navigation/TabStrip";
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
import { BROWSER_SURFACE_ID, BROWSER_SURFACE_TITLE } from "./browserSurface";
import "@/ui/features/explorer/ExplorerSurface.css";
import "./browser.css";

const EMPTY_TABS: BrowserTab[] = [];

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
  detachable: true,
  Render: BrowserSurface,
};

export function BrowserSurface({
  contract,
  pane,
  updatePaneParams,
}: Partial<PaneContributionRenderProps>) {
  const paneTabs = browserTabsFromPane(pane?.params);
  const [localTabs, setLocalTabs] = useState<BrowserTab[]>([]);
  const tabs = useMemo(
    () => (localTabs.length > 0 ? localTabs : paneTabs),
    [paneTabs, localTabs],
  );
  const [activeTabId, setActiveTabId] = useState<string | null>(() =>
    typeof pane?.params?.activeTabId === "string" ? pane.params.activeTabId : null,
  );
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0] ?? null;

  function setActiveBrowserTab(
    id: string,
    nextTabs: BrowserTab[] = tabs,
    target: {
      contract?: Partial<PaneContributionRenderProps>["contract"];
      pane?: Partial<PaneContributionRenderProps>["pane"];
      updatePaneParams?: Partial<PaneContributionRenderProps>["updatePaneParams"];
    } = { contract, pane, updatePaneParams },
  ) {
    setActiveTabId(id);
    const params = {
      ...(target.pane?.params ?? {}),
      tabs: nextTabs,
      activeTabId: id,
    };
    target.contract?.actions?.updateParams(params);
    if (target.pane?.id) {
      target.updatePaneParams?.(target.pane.id, params);
    }
  }

  function updateBrowserTab(previousId: string, nextTab: BrowserTab) {
    replaceBrowserTab(previousId, nextTab);
  }

  function replaceBrowserTab(previousId: string, nextTab: BrowserTab) {
    const withoutPrevious = tabs.filter((tab) => tab.id !== previousId);
    const existingIndex = withoutPrevious.findIndex((tab) => tab.id === nextTab.id);
    const nextTabs =
      existingIndex >= 0
        ? withoutPrevious.map((tab, index) => (index === existingIndex ? nextTab : tab))
        : [...withoutPrevious, nextTab];
    setLocalTabs(nextTabs);
    setActiveBrowserTab(nextTab.id, nextTabs);
  }

  useEffect(() => {
    if (tabs.length === 0) {
      if (activeTabId) setActiveTabId(null);
      return;
    }
    if (!activeTabId || !tabs.some((tab) => tab.id === activeTabId)) {
      const nextActiveId =
        typeof pane?.params?.activeTabId === "string" &&
        tabs.some((tab) => tab.id === pane.params?.activeTabId)
          ? pane.params.activeTabId
          : tabs[0]?.id ?? null;
      if (nextActiveId) setActiveBrowserTab(nextActiveId, tabs, { contract, pane, updatePaneParams });
    }
  }, [activeTabId, contract, pane, tabs, updatePaneParams]);

  // Markdown links (and other surfaces) open URLs here via the request
  // store; consume once handled so a remount doesn't replay a stale open.
  const urlOpenRequest = useBrowserUrlOpenRequest();
  useEffect(() => {
    if (!urlOpenRequest) return;
    if (!consumeBrowserUrlOpenRequest(urlOpenRequest.nonce)) return;
    openUrl(urlOpenRequest.url);
  });

  const openUrl = (value: string) => {
    const normalized = normalizeUrl(value);
    if (!normalized) return;
    const tab = browserTabFromSource(normalized);
    if (activeTab) {
      replaceBrowserTab(activeTab.id, tab);
      return;
    }
    const nextTabs = tabs.some((existing) => existing.id === tab.id) ? tabs : [...tabs, tab];
    setLocalTabs(nextTabs);
    setActiveBrowserTab(tab.id, nextTabs);
  };

  return (
    <section className="browser-surface">
      <AddressBar
        ariaLabel="Web URL"
        errorMessage="Enter a valid URL."
        initialValue={activeTab?.source.url ?? ""}
        leading={<BrowserNavigationControls activeTabId={activeTab?.id ?? null} />}
        onSubmit={openUrl}
        placeholder="https://example.com"
        submitLabel="Open web URL"
        validate={isValidUrlInput}
      />
      <BrowserMainTabs hasWebTabs={tabs.length > 0} onSelect={() => {
        if (activeTab) setActiveBrowserTab(activeTab.id);
      }} />
      {tabs.length > 0 ? (
        <BrowserWebsiteTabs
          activeId={activeTab?.id ?? null}
          contract={contract}
          onSelect={(id) => setActiveBrowserTab(id)}
          tabs={tabs}
        />
      ) : null}
      <div className="browser-content" data-testid="browser-content">
        {tabs.length > 0 ? (
          <BrowserTabContent
            activeTabId={activeTab?.id ?? null}
            onTabChange={updateBrowserTab}
            paneId={pane?.id}
            tabs={tabs}
          />
        ) : (
          <BrowserEmptyState />
        )}
      </div>
    </section>
  );
}

function BrowserNavigationControls({ activeTabId }: { activeTabId: string | null }) {
  return (
    <div className="browser-navigation-controls" aria-label="Browser navigation controls">
      <IconButton
        aria-label="Go back"
        className="browser-nav-button"
        disabled={!activeTabId}
        onClick={() => {
          if (activeTabId) window.lensBrowserWebviews?.[activeTabId]?.goBack?.();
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
        disabled={!activeTabId}
        onClick={() => {
          if (activeTabId) window.lensBrowserWebviews?.[activeTabId]?.goForward?.();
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
        disabled={!activeTabId}
        onClick={() => {
          if (activeTabId) window.lensBrowserWebviews?.[activeTabId]?.reload?.();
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

function BrowserMainTabs({
  hasWebTabs,
  onSelect,
}: {
  hasWebTabs: boolean;
  onSelect: () => void;
}) {
  const items: TabStripItem[] = hasWebTabs
    ? [
        {
          className: "file-preview-tab lens-button",
          id: "web",
          label: (
            <>
              <Globe size={13} />
              <span>Web</span>
            </>
          ),
          shellClassName: "file-preview-tab-shell",
          title: "Web",
        },
      ]
    : [];
  return (
    <div className="file-preview-tabs lens-tab-strip" aria-label="Browser items">
      {hasWebTabs ? (
        <TabStrip
          activeId="web"
          ariaLabel="Browser items"
          className="file-preview-tab-list"
          items={items}
          onSelect={onSelect}
        />
      ) : (
        <span className="browser-tab-empty">No website open</span>
      )}
    </div>
  );
}

function BrowserWebsiteTabs({
  contract,
  onSelect,
  activeId,
  tabs,
}: {
  contract?: Partial<PaneContributionRenderProps>["contract"];
  onSelect: (id: string) => void;
  activeId: string | null;
  tabs: BrowserTab[];
}) {
  const items: TabStripItem[] = tabs.map((tab) => ({
    action: (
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
    ),
    className: "file-preview-web-tab lens-button",
    id: tab.id,
    label: <span>{tab.title}</span>,
    shellClassName: "file-preview-tab-shell browser-web-tab-shell",
    title: tab.source.url,
  }));
  return (
    <TabStrip
      activeId={activeId}
      ariaLabel="Open websites"
      className="file-preview-web-tabs"
      items={items}
      onSelect={onSelect}
    />
  );
}

function BrowserTabContent({
  activeTabId,
  onTabChange,
  paneId,
  tabs,
}: {
  activeTabId: string | null;
  onTabChange: (previousId: string, tab: BrowserTab) => void;
  paneId?: string;
  tabs: BrowserTab[];
}) {
  return (
    <div className="browser-webview-stack">
      {tabs.map((tab) => (
        <BrowserWebView
          active={tab.id === activeTabId}
          key={tab.id}
          onTabChange={onTabChange}
          paneId={paneId}
          tab={tab}
        />
      ))}
    </div>
  );
}

function BrowserWebView({
  active,
  onTabChange,
  paneId,
  tab,
}: {
  active: boolean;
  onTabChange: (previousId: string, tab: BrowserTab) => void;
  paneId?: string;
  tab: BrowserTab;
}) {
  const ref = useRef<BrowserWebviewElement | null>(null);
  const [guestHandle, setGuestHandle] = useState<{
    identity: string;
    partition: string;
  } | null>(null);
  const surfaceId = `${paneId ?? "browser"}:${tab.id}`;

  useEffect(() => {
    let cancelled = false;
    const binding = browserGuestBindingForTab(tab);
    const resolveGuest = window.lensElectron?.browserResolveGuest;
    if (!resolveGuest) {
      setGuestHandle(null);
      return;
    }
    void resolveGuest({ surfaceId, binding }).then((handle) => {
      if (cancelled) {
        void window.lensElectron?.browserDisposeGuest?.({
          identity: handle.identity,
          surfaceId,
        });
        return;
      }
      setGuestHandle(handle);
    });
    return () => {
      cancelled = true;
    };
  }, [surfaceId, tab]);

  useEffect(() => {
    const webview = ref.current;
    if (!webview) return;
    registerBrowserWebview(tab.id, webview);
    const commitNavigation = () => {
      const nextUrl = webview.getURL?.();
      if (!nextUrl || !isAllowedBrowserUrl(nextUrl)) return;
      const nextCanonical = browserTabFromSource(nextUrl);
      const nextTitle = webview.getTitle?.() || nextCanonical.title;
      onTabChange(tab.id, { ...nextCanonical, title: nextTitle });
    };
    webview.addEventListener("did-navigate", commitNavigation);
    webview.addEventListener("did-navigate-in-page", commitNavigation);
    webview.addEventListener("page-title-updated", commitNavigation);
    return () => {
      unregisterBrowserWebview(tab.id, webview);
      webview.removeEventListener("did-navigate", commitNavigation);
      webview.removeEventListener("did-navigate-in-page", commitNavigation);
      webview.removeEventListener("page-title-updated", commitNavigation);
    };
  }, [onTabChange, tab]);

  useEffect(() => {
    if (!guestHandle) return;
    return () => {
      void window.lensElectron?.browserDisposeGuest?.({
        identity: guestHandle.identity,
        surfaceId,
      });
    };
  }, [guestHandle, surfaceId]);

  return (
    <webview
      allowpopups={false}
      aria-hidden={!active}
      className="browser-webview"
      data-testid="browser-webview"
      partition={guestHandle?.partition}
      ref={ref}
      src={tab.source.url}
      tabIndex={active ? 0 : -1}
    />
  );
}

function browserGuestBindingForTab(tab: BrowserTab) {
  return {
    guest: {
      source: tab.source,
      allowlistScope: tab.contentType === "live" ? "browser:live" : "browser:url",
      agentDrivable: tab.capabilities.agentDrivable,
    },
  };
}

function BrowserEmptyState() {
  return (
    <div className="routed-preview-stub browser-placeholder">
      <FileText size={18} />
      <strong>Open a website</strong>
      <span>Enter a URL to open a Web tab.</span>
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

function browserTabsFromPane(params: Record<string, unknown> | undefined): BrowserTab[] {
  if (!params || !Array.isArray(params.tabs)) return EMPTY_TABS;
  return params.tabs.filter(isBrowserTab);
}

function isBrowserTab(value: unknown): value is BrowserTab {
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

function isValidUrlInput(value: string): boolean {
  return normalizeUrl(value) != null;
}

function normalizeUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^[a-z][a-z\d+.-]*:/i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.href;
  } catch {
    return null;
  }
}

function isAllowedBrowserUrl(value: string): boolean {
  return normalizeUrl(value) === value;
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
  getTitle?: () => string;
  getURL?: () => string;
  goBack?: () => void;
  goForward?: () => void;
  reload?: () => void;
};
