import { ChevronLeft, ChevronRight, ExternalLink, FileText, Globe, Plus, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button, IconButton } from "@/ui/design/primitives";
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
import {
  browserSurfaceState,
  isAllowedBrowserUrl,
  readBrowserSurfaceState,
} from "./browserSurfaceState";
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
  detachable: true,
  instanceState: browserSurfaceState,
  Render: BrowserSurface,
};

const NEW_TAB_ID = "browser:new-tab";

export function BrowserSurface({
  contract,
  pane,
}: Partial<PaneContributionRenderProps>) {
  const surfaceContract = requireBrowserContract(contract);
  const sectionRef = useRef<HTMLElement>(null);
  const { tabs, activeTabId, draftOpen } = readBrowserSurfaceState(surfaceContract.instanceState);
  const activeTab = draftOpen ? null : tabs.find((tab) => tab.id === activeTabId) ?? tabs[0] ?? null;

  function setActiveBrowserTab(
    id: string,
    nextTabs: readonly BrowserTab[] = tabs,
  ) {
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
    surfaceContract.instanceState.patch({
      tabs: nextTabs,
      activeTabId: activate || current.activeTabId === previousId
        ? nextTab.id : current.activeTabId,
      draftOpen: activate ? false : current.draftOpen,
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
    if (!consumeBrowserUrlOpenRequest(urlOpenRequest.nonce)) return;
    const normalized = normalizeUrl(urlOpenRequest.url);
    if (!normalized) return;
    const current = readBrowserSurfaceState(surfaceContract.instanceState);
    const existing = current.tabs.find((tab) => tab.source.url === normalized);
    const tab = existing ?? browserTabFromSource(normalized);
    setActiveBrowserTab(tab.id, existing ? current.tabs : [...current.tabs, tab]);
  });

  const openUrl = (value: string) => {
    const normalized = normalizeUrl(value);
    if (!normalized) return;
    const tab = browserTabFromSource(normalized);
    if (activeTab) {
      replaceBrowserTab(activeTab.id, tab, true);
      return;
    }
    const nextTabs = tabs.some((existing) => existing.id === tab.id) ? tabs : [...tabs, tab];
    setActiveBrowserTab(tab.id, nextTabs);
  };

  return (
    <section className="browser-surface" ref={sectionRef}>
      <AddressBar
        key={draftOpen ? "new-tab" : "website"}
        ariaLabel="Web URL"
        autoFocus={draftOpen}
        errorMessage="Enter a valid URL."
        initialValue={activeTab?.source.url ?? ""}
        leading={<BrowserNavigationControls activeTabId={activeTab?.id ?? null} />}
        onSubmit={openUrl}
        placeholder="https://example.com"
        submitLabel="Open web URL"
        validate={isValidUrlInput}
      />
      <BrowserMainTabs hasWebTabs={tabs.length > 0 || draftOpen} onSelect={() => {
        if (activeTab) setActiveBrowserTab(activeTab.id);
      }} />
      <BrowserWebsiteTabs
        activeId={draftOpen ? NEW_TAB_ID : activeTab?.id ?? null}
        contract={surfaceContract}
        draftOpen={draftOpen}
        onNewTab={openNewTab}
        onSelect={(id) => id === NEW_TAB_ID ? openNewTab() : setActiveBrowserTab(id)}
        tabs={tabs}
      />
      <div className="browser-content" data-testid="browser-content">
        {tabs.length > 0 ? (
          <BrowserTabContent
            activeTabId={activeTab?.id ?? null}
            onTabChange={updateBrowserTab}
            paneId={pane?.id ?? surfaceContract.identity.surfaceId}
            tabs={tabs}
          />
        ) : null}
        {!activeTab ? <BrowserEmptyState /> : null}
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
  draftOpen,
  onNewTab,
  onSelect,
  activeId,
  tabs,
}: {
  contract?: Partial<PaneContributionRenderProps>["contract"];
  draftOpen: boolean;
  onNewTab: () => void;
  onSelect: (id: string) => void;
  activeId: string | null;
  tabs: readonly BrowserTab[];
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
    title: `${tab.title}\n${tab.source.url}`,
  }));
  if (draftOpen) {
    items.push({
      id: NEW_TAB_ID,
      label: <span>New tab</span>,
      title: "New tab",
      className: "file-preview-web-tab lens-button",
      shellClassName: "file-preview-tab-shell browser-web-tab-shell",
    });
  }
  return (
    <div className="browser-website-tabs">
      <TabStrip
        activeId={activeId}
        ariaLabel="Open websites"
        className="file-preview-web-tabs"
        items={items}
        onSelect={onSelect}
      />
      <IconButton aria-label="New tab" className="browser-new-tab" onClick={onNewTab}
        title="New tab" type="button" variant="ghost">
        <Plus size={13} />
      </IconButton>
    </div>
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
  tabs: readonly BrowserTab[];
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
  const [guestError, setGuestError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const surfaceId = `${paneId ?? "browser"}:${tab.id}`;
  const sourceUrl = tab.source.url;
  const allowlistScope = tab.contentType === "live" ? "browser:live" : "browser:url";
  const agentDrivable = tab.capabilities.agentDrivable;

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
  }, [surfaceId, sourceUrl, allowlistScope, agentDrivable, attempt]);

  useEffect(() => {
    const webview = ref.current;
    if (!guestHandle || !webview) return;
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
  }, [guestHandle, onTabChange, tab]);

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

  return (
    <webview
      allowpopups={false}
      aria-hidden={!active}
      className="browser-webview"
      data-testid="browser-webview"
      partition={guestHandle.partition}
      ref={ref}
      src={tab.source.url}
      tabIndex={active ? 0 : -1}
    />
  );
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
