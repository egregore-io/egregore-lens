import { ExternalLink, FileText, Globe } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { IconButton } from "@/ui/design/primitives";
import { TabStrip, type TabStripItem } from "@/ui/design/patterns/navigation/TabStrip";
import { AddressBar } from "@/ui/features/explorer/AddressBar";
import {
  browserTabFromSource,
  type BrowserTab,
} from "@/ui/features/explorer/browserTabs";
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
  const tabs = useMemo(() => mergeTabs(paneTabs, localTabs), [paneTabs, localTabs]);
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

  const openUrl = (value: string) => {
    const normalized = normalizeUrl(value);
    if (!normalized) return;
    const tab = browserTabFromSource(normalized);
    const nextTabs = tabs.some((existing) => existing.id === tab.id) ? tabs : [...tabs, tab];
    setLocalTabs((current) =>
      current.some((existing) => existing.id === tab.id) ? current : [...current, tab],
    );
    setActiveBrowserTab(tab.id, nextTabs);
  };

  return (
    <section className="browser-surface">
      <AddressBar
        ariaLabel="Web URL"
        errorMessage="Enter a valid URL."
        initialValue={activeTab?.source.url ?? ""}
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
      <div className="browser-content">
        {activeTab ? <BrowserTabContent tab={activeTab} /> : <BrowserEmptyState />}
      </div>
    </section>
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

function BrowserTabContent({ tab }: { tab: BrowserTab }) {
  void tab;
  return (
    <div className="routed-preview-stub browser-placeholder">
      <Globe size={18} />
      <strong>URL tab shell</strong>
      <span>Native web guest rendering lands in the WebContentsView slice.</span>
    </div>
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
    typeof tab.mode === "string" &&
    typeof tab.dirty === "boolean" &&
    Boolean(tab.capabilities)
  );
}

function mergeTabs(first: BrowserTab[], second: BrowserTab[]): BrowserTab[] {
  const byId = new Map<string, BrowserTab>();
  for (const tab of first) byId.set(tab.id, tab);
  for (const tab of second) byId.set(tab.id, tab);
  return [...byId.values()];
}

function isValidUrlInput(value: string): boolean {
  return normalizeUrl(value) != null;
}

function normalizeUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.href;
  } catch {
    return null;
  }
}
