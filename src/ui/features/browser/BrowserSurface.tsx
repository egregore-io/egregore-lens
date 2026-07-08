import { ExternalLink, FileText, Globe } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { Button, IconButton, Input } from "@/ui/design/primitives";
import type { PaneContribution, PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { browserTabFromSource, type BrowserContentType, type BrowserTab } from "@/ui/features/explorer/browserTabs";
import "./browser.css";

const EMPTY_TABS: BrowserTab[] = [];

export const browserPaneContribution: PaneContribution = {
  id: "browser",
  kind: "native",
  title: "Browser",
  Icon: FileText,
  defaultPane: {
    slot: "right",
    chrome: "inspector",
    kind: "tool-detail",
  },
  detachable: true,
  Render: BrowserSurface,
};

export function BrowserSurface({ contract, pane }: Partial<PaneContributionRenderProps>) {
  const paneTabs = browserTabsFromPane(pane?.params);
  const [localTabs, setLocalTabs] = useState<BrowserTab[]>([]);
  const [activeLocalTabId, setActiveLocalTabId] = useState<string | null>(null);
  const [urlDraft, setUrlDraft] = useState("");
  const [urlError, setUrlError] = useState<string | null>(null);
  const tabs = useMemo(() => mergeTabs(paneTabs, localTabs), [paneTabs, localTabs]);
  const activeTabId = typeof pane?.params?.activeTabId === "string"
    ? pane.params.activeTabId
    : activeLocalTabId ?? tabs[0]?.id;
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0] ?? null;
  const submitUrl = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalized = normalizeUrl(urlDraft);
    if (!normalized) {
      setUrlError("Enter a valid URL.");
      return;
    }
    const tab = browserTabFromSource(normalized);
    setLocalTabs((current) =>
      current.some((existing) => existing.id === tab.id) ? current : [...current, tab],
    );
    setActiveLocalTabId(tab.id);
    setUrlDraft(normalized);
    setUrlError(null);
  };

  return (
    <section className="browser-surface">
      <form className="browser-url-bar" onSubmit={submitUrl}>
        <Input
          aria-label="Web URL"
          value={urlDraft}
          onChange={(event) => setUrlDraft(event.target.value)}
          placeholder="https://example.com"
        />
        <Button type="submit" variant="ghost">Open URL</Button>
        {urlError ? <span className="browser-url-error">{urlError}</span> : null}
      </form>
      <div className="browser-page-tabs" role="tablist" aria-label="Browser items">
        {tabs.length === 0 ? (
          <span className="browser-page-tab-empty">No websites</span>
        ) : (
          <div
            aria-selected="true"
            className="lens-button browser-page-tab"
            data-active="true"
            role="tab"
          >
            <span>Web</span>
          </div>
        )}
      </div>
      {tabs.length > 0 ? (
        <div className="browser-page-tabs" role="tablist" aria-label="Open websites">
          {tabs.map((tab) => (
            <BrowserItemTab
              active={tab.id === activeTab?.id}
              contract={contract}
              key={tab.id}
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

function BrowserItemTab({
  active,
  contract,
  tab,
}: {
  active: boolean;
  contract?: Partial<PaneContributionRenderProps>["contract"];
  tab: BrowserTab;
}) {
  return (
    <div
      className="lens-button browser-page-tab"
      data-active={active}
      role="tab"
      aria-selected={active}
    >
      <span>{tab.title}</span>
      <IconButton
        aria-label={`Open ${tab.title} in new pane`}
        className="browser-page-promote"
        onClick={() => promoteTab(tab, contract)}
        title={`Open ${tab.title} in new pane`}
        type="button"
        variant="ghost"
      >
        <ExternalLink size={13} />
      </IconButton>
    </div>
  );
}

function BrowserTabContent({ tab }: { tab: BrowserTab }) {
  return (
    <div className="browser-placeholder">
      <Globe size={18} />
      <strong>{capabilityLabel(tab.contentType)} preview</strong>
      <span>{tab.title}</span>
    </div>
  );
}

function BrowserEmptyState() {
  return (
    <div className="browser-placeholder">
      <FileText size={18} />
      <strong>No website open</strong>
      <span>Enter a URL to open a Web tab.</span>
    </div>
  );
}

function promoteTab(tab: BrowserTab, contract?: Partial<PaneContributionRenderProps>["contract"]) {
  if (contract?.capabilities.layout.available !== true) return;
  contract.capabilities.layout.openSurface({
    kind: "browser",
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

function capabilityLabel(contentType: BrowserContentType): string {
  switch (contentType) {
    case "url":
      return "URL";
    case "live":
      return "Live";
  }
}
