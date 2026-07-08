import { ExternalLink, FileText, Globe } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Button, IconButton } from "@/ui/design/primitives";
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

export function BrowserSurface({ contract, pane }: Partial<PaneContributionRenderProps>) {
  const paneTabs = browserTabsFromPane(pane?.params);
  const [localTabs, setLocalTabs] = useState<BrowserTab[]>([]);
  const [activeLocalTabId, setActiveLocalTabId] = useState<string | null>(null);
  const tabs = useMemo(() => mergeTabs(paneTabs, localTabs), [paneTabs, localTabs]);
  const activeTabId =
    typeof pane?.params?.activeTabId === "string"
      ? pane.params.activeTabId
      : activeLocalTabId ?? tabs[0]?.id ?? null;
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0] ?? null;

  useEffect(() => {
    if (!activeTab && activeLocalTabId) setActiveLocalTabId(null);
  }, [activeLocalTabId, activeTab]);

  const openUrl = (value: string) => {
    const normalized = normalizeUrl(value);
    if (!normalized) return;
    const tab = browserTabFromSource(normalized);
    setLocalTabs((current) =>
      current.some((existing) => existing.id === tab.id) ? current : [...current, tab],
    );
    setActiveLocalTabId(tab.id);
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
      <BrowserMainTabs hasWebTabs={tabs.length > 0} />
      {tabs.length > 0 ? (
        <div className="file-preview-web-tabs" role="tablist" aria-label="Open websites">
          {tabs.map((tab) => (
            <BrowserItemTab
              active={tab.id === activeTab?.id}
              contract={contract}
              key={tab.id}
              onSelect={() => setActiveLocalTabId(tab.id)}
              tab={tab}
            />
          ))}
        </div>
      ) : null}
      <div className="browser-content">
        {activeTab ? <BrowserTabContent tab={activeTab} /> : <BrowserEmptyState />}
      </div>
    </section>
  );
}

function BrowserMainTabs({ hasWebTabs }: { hasWebTabs: boolean }) {
  return (
    <div className="file-preview-tabs lens-tab-strip" aria-label="Browser items">
      <div className="file-preview-tab-list" role="tablist" aria-label="Browser items">
        {hasWebTabs ? (
          <div className="file-preview-tab-shell">
            <Button
              aria-selected="true"
              className="file-preview-tab lens-button"
              data-active="true"
              role="tab"
              title="Web"
              type="button"
              variant="ghost"
            >
              <Globe size={13} />
              <span>Web</span>
            </Button>
          </div>
        ) : (
          <span className="browser-tab-empty">No website open</span>
        )}
      </div>
    </div>
  );
}

function BrowserItemTab({
  active,
  contract,
  onSelect,
  tab,
}: {
  active: boolean;
  contract?: Partial<PaneContributionRenderProps>["contract"];
  onSelect: () => void;
  tab: BrowserTab;
}) {
  return (
    <div className="file-preview-tab-shell browser-web-tab-shell">
      <Button
        aria-selected={active}
        className="file-preview-web-tab lens-button"
        data-active={active}
        onClick={onSelect}
        role="tab"
        title={tab.source.url}
        type="button"
        variant="ghost"
      >
        <span>{tab.title}</span>
      </Button>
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
    </div>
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
