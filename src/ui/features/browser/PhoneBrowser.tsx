import { ExternalLink, Globe, Moon, Pin, PinOff, Plus, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Picture } from "@/ui/theme-views/Picture";
import { WaveLines } from "@/ui/design/primitives/WaveLines";
import { IconButton } from "@/ui/design/primitives";
import { TabStrip, type TabStripItem } from "@/ui/design/patterns/navigation/TabStrip";
import { paneTabStripShortcuts } from "@/ui/design/patterns/navigation/tabShortcuts";
import { AddressBar } from "@/ui/features/explorer/AddressBar";
import type { BrowserTab } from "@/ui/features/explorer/browserTabs";
import type { SurfaceContract } from "@/ui/workbench/contracts";
import { readAddressPin, writeAddressPin } from "./addressPin";
import { BrowserDrawerControls } from "./BrowserDrawerControls";
import { isAllowedBrowserUrl } from "./browserSurfaceState";
import { normalizeBrowserUrl } from "./browserUrl";
import { openInNewPane } from "./openInNewPane";
import type { BrowserSites } from "./useBrowserSites";

const NEW_TAB_ID = "browser:new-tab";
export const PHONE_MAX_MOUNTED_IFRAMES = 3;

/** The Browser on a phone: its own drawer or page, with sandboxed previews. */
export function PhoneBrowser({ sites, contract, closeDrawer }: {
  sites: BrowserSites;
  contract: SurfaceContract;
  /** Absent when the Browser is a page of its own. */
  closeDrawer: (() => void) | null;
}) {
  const sectionRef = useRef<HTMLElement>(null);
  const { tabs, activeTab, draftOpen, asleep } = sites;
  // Bounded LRU of mounted phone iframes so switching A -> B -> A preserves
  // guests without keeping unbounded hidden iframes alive on mobile.
  const [lastShown, setLastShown] = useState<readonly string[]>(() => activeTab ? [activeTab.id] : []);
  useEffect(() => {
    const currentId = activeTab?.id;
    const validIds = new Set(tabs.map((tab) => tab.id));
    setLastShown((before) => {
      const rest = before.filter((id) => validIds.has(id) && id !== currentId);
      const next = (currentId ? [currentId, ...rest] : rest).slice(0, PHONE_MAX_MOUNTED_IFRAMES);
      return next.length === before.length && next.every((id, at) => id === before[at]) ? before : next;
    });
  }, [activeTab?.id, tabs]);
  const mounted = new Set<string>(lastShown.slice(0, PHONE_MAX_MOUNTED_IFRAMES));
  if (activeTab) {
    if (!mounted.has(activeTab.id) && mounted.size >= PHONE_MAX_MOUNTED_IFRAMES) {
      const last = [...mounted].at(-1);
      if (last) mounted.delete(last);
    }
    mounted.add(activeTab.id);
  }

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
  const openNewTab = () => {
    sites.openNew();
    if (draftOpen) sectionRef.current?.querySelector<HTMLInputElement>("input")?.focus();
  };
  const closeTab = (id: string) => id === NEW_TAB_ID ? sites.closeNew() : sites.close(id);
  const dismissAddress = () => {
    setDismissed(true);
    setEditingDrawer(false);
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && sectionRef.current?.contains(focused)) focused.blur();
  };
  const togglePin = () => {
    setPinned(!pinned);
    writeAddressPin(!pinned);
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
      onSubmit={(value) => {
        const url = normalizeBrowserUrl(value);
        if (url) sites.goTo(url);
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
      validate={(value) => normalizeBrowserUrl(value) != null}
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
          if (draftOpen) sites.closeNew();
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
            closeTab(id);
          }}
          onNewTab={() => {
            setEditingDrawer(false);
            openNewTab();
          }}
          onSelect={(id) => sites.select(id)}
          onReload={() => setReload(value => value + 1)}
        />
      ) : (
        <div className="browser-head" data-dismissed={dismissed} onMouseEnter={() => setDismissed(false)}>
          <BrowserWebsiteTabs
            activeId={draftOpen ? NEW_TAB_ID : activeTab?.id ?? null}
            contract={contract}
            draftOpen={draftOpen}
            hasSuspendableInactiveTabs={sites.othersAwake}
            onClose={closeTab}
            onNewTab={openNewTab}
            onSelect={(id) => {
              if (id === NEW_TAB_ID) openNewTab();
              else if (id === activeTab?.id) focusAddress();
              else sites.select(id);
            }}
            onSuspendInactive={sites.sleepOthers}
            suspendedTabIds={asleep}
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
        {tabs
                .filter(
                  (tab) =>
                    tab.id === activeTab?.id ||
                    (!asleep.has(tab.id) && mounted.has(tab.id)),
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
        {!activeTab ? <BrowserEmptyState address={closeDrawer ? null : address} /> : null}
      </div>
    </section>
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
  contract: SurfaceContract;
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
              openInNewPane(tab, contract);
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

function BrowserEmptyState({ address }: { address: React.ReactNode }) {
  return (
    <div className="browser-start">
      <div className="browser-start-card">
        <Picture kind="backdrop" name="start" calm className="browser-start-wave"><WaveLines className="browser-start-wave" /></Picture>
        <div className="browser-start-mark"><Globe size={22} aria-hidden="true" /></div>
        <strong>Open a website</strong>
        <span>Enter a URL to open a Web tab.</span>
        {address && <div className="browser-address" data-fixed="true">{address}</div>}
      </div>
    </div>
  );
}
