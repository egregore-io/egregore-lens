import { CopyPlus, ExternalLink, FileText } from "lucide-react";
import type { PaneContribution, PaneContributionRenderProps } from "@/ui/workbench/protocol";
import type { BrowserContentType, BrowserTab } from "@/ui/features/explorer/browserTabs";
import { PdfViewer } from "./PdfViewer";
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
  const tabs = browserTabsFromPane(pane?.params);
  const activeTabId = typeof pane?.params?.activeTabId === "string"
    ? pane.params.activeTabId
    : tabs[0]?.id;
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0] ?? null;
  const activeCapability = activeTab?.contentType ?? "pdf";

  return (
    <section className="browser-surface">
      <div className="browser-capability-tabs" role="tablist" aria-label="Browser capabilities">
        {capabilitiesForTabs(tabs).map((capability) => (
          <button
            aria-selected={capability === activeCapability}
            className="browser-capability-tab"
            data-active={capability === activeCapability}
            key={capability}
            role="tab"
            type="button"
          >
            {capabilityLabel(capability)}
          </button>
        ))}
      </div>
      <div className="browser-page-tabs" role="tablist" aria-label="Open browser pages">
        {tabs.length === 0 ? (
          <span className="browser-page-tab-empty">No browser tabs</span>
        ) : (
          tabs.map((tab) => (
            <div
              className="browser-page-tab"
              data-active={tab.id === activeTab?.id}
              key={tab.id}
              role="tab"
              aria-selected={tab.id === activeTab?.id}
            >
              <span>{tab.title}</span>
              <button
                aria-label={`Open ${tab.title} in new pane`}
                className="browser-page-promote"
                onClick={() => promoteTab(tab, contract)}
                title={`Open ${tab.title} in new pane`}
                type="button"
              >
                <ExternalLink size={13} />
              </button>
            </div>
          ))
        )}
      </div>
      <div className="browser-content">
        {activeTab ? <BrowserTabContent tab={activeTab} /> : <BrowserEmptyState />}
      </div>
    </section>
  );
}

function BrowserTabContent({ tab }: { tab: BrowserTab }) {
  if (tab.contentType === "pdf") return <PdfViewer tab={tab} />;
  return (
    <div className="browser-placeholder">
      <CopyPlus size={18} />
      <strong>{capabilityLabel(tab.contentType)} preview</strong>
      <span>{tab.title}</span>
    </div>
  );
}

function BrowserEmptyState() {
  return (
    <div className="browser-placeholder">
      <FileText size={18} />
      <strong>No browser tab open</strong>
      <span>Open browser-owned files from Explorer.</span>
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
  return (
    typeof tab.id === "string" &&
    typeof tab.title === "string" &&
    typeof tab.contentType === "string" &&
    Boolean(tab.source) &&
    typeof tab.mode === "string" &&
    typeof tab.dirty === "boolean" &&
    Boolean(tab.capabilities)
  );
}

function capabilitiesForTabs(tabs: BrowserTab[]): BrowserContentType[] {
  const values = tabs.map((tab) => tab.contentType);
  return values.length > 0 ? Array.from(new Set(values)) : ["pdf"];
}

function capabilityLabel(contentType: BrowserContentType): string {
  switch (contentType) {
    case "html":
      return "HTML";
    case "pdf":
      return "PDF";
    case "document":
      return "Docs";
    case "spreadsheet":
      return "Sheets";
    case "presentation":
      return "Slides";
    case "image":
      return "Image";
    case "url":
      return "URL";
    case "live":
      return "Live";
  }
}
