import { Ellipsis, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { TabStrip, type TabStripItem } from "@/ui/design/patterns/navigation/TabStrip";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/ui/design/primitives";
import type { BrowserTab } from "@/ui/features/explorer/browserTabs";

export function BrowserDrawerControls({
  activeTab, address, editing, onEdit, onDismissEdit, draftId, tabs, onClose, onCloseTab, onNewTab, onReload, onSelect,
}: {
  activeTab: BrowserTab | null;
  address: ReactNode;
  editing: boolean;
  onEdit: () => void;
  onDismissEdit: () => void;
  draftId: string | null;
  tabs: readonly BrowserTab[];
  onClose: () => void;
  onCloseTab: (id: string) => void;
  onNewTab: () => void;
  onReload: () => void;
  onSelect: (id: string) => void;
}) {
  const url = activeTab?.source.url;
  const activeId = draftId ?? activeTab?.id ?? null;
  const strip = useRef<HTMLDivElement>(null);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    setNotice("");
    strip.current?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeId]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 1500);
    return () => window.clearTimeout(timer);
  }, [notice]);
  async function copy() {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setNotice("URL copied");
    } catch {
      setNotice("Could not copy URL");
    }
  }

  const items: TabStripItem[] = tabs.map(tab => ({
    id: tab.id, label: tab.title, title: tab.title + "\n" + tab.source.url,
  }));
  if (draftId) items.push({ id: draftId, label: "New tab" });
  return <>
    <header data-phone-drawer-header="browser">
      {url && !editing ? (
        <button type="button" className="browser-drawer-url" aria-label={"Copy URL " + url}
          title={url} onClick={copy} aria-live="polite">
          {notice || url.replace(/^https:\/\//, "")}
        </button>
      ) : address}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" aria-label="Browser actions"><Ellipsis size={20} /></button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="browser-drawer-actions">
          {url && <DropdownMenuItem onSelect={editing ? onDismissEdit : onEdit}>{editing ? "Cancel editing" : "Edit address"}</DropdownMenuItem>}
          {url && <DropdownMenuItem onSelect={copy}>Copy URL</DropdownMenuItem>}
          {url?.startsWith("https://") && <>
            <DropdownMenuItem onSelect={onReload}>Reload</DropdownMenuItem>
            <DropdownMenuItem asChild>
              <a href={url} target="_blank" rel="noopener noreferrer">Open in browser</a>
            </DropdownMenuItem>
          </>}
          {!draftId && <DropdownMenuItem onSelect={onNewTab}>New tab</DropdownMenuItem>}
          {activeId && <DropdownMenuItem onSelect={() => onCloseTab(activeId)}>Close tab</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
      <button type="button" aria-label="Close Browser drawer" onClick={onClose}><X size={20} /></button>
    </header>
    <div ref={strip} className="browser-drawer-tabs">
      {items.length > 0 && <TabStrip
        activeId={activeId}
        ariaLabel="Open websites"
        items={items}
        onSelect={id => {
          if (id === activeTab?.id && !editing) return onEdit();
          onDismissEdit();
          if (id === draftId) onNewTab();
          else onSelect(id);
        }}
        onClose={onCloseTab}
      />}
    </div>
  </>;
}
