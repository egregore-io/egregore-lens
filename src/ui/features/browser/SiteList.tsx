import { useImperativeHandle, useRef, useState, type ReactNode, type Ref } from "react";
import { Globe, Moon, Plus, Search, X } from "lucide-react";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/ui/design/primitives";
import { paneTabShortcutTarget, paneTabStripShortcuts } from "@/ui/design/patterns/navigation/tabShortcuts";
import type { BrowserTab } from "@/ui/features/explorer/browserTabs";
import { whenOpened } from "@/ui/features/explorer/list/recentFiles";
import { ListRow, RowEnd } from "@/ui/workbench/listPane/ListRow";
import { PaneList } from "@/ui/workbench/listPane/PaneList";
import type { PaneListHandle } from "@/ui/workbench/listPane/useListPane";
import { NEW_PANE_LABEL } from "./openInNewPane";
import { askedAddress } from "./askedAddress";
import { useSearchEngine } from "./searchEngine";
import { SiteMark } from "./SiteMark";
import { isPinnedSite, togglePinnedSite, useSitePlaces } from "./sitePlaces";
import type { BrowserSites } from "./useBrowserSites";
import type { LocalSite } from "./useLocalSites";

const VISITED_FOUND = 8;
/** The new page, for Ctrl+W; every site has an id of another form. */
const NEW = "new";

export type SiteActions = Readonly<{
  /** Shows an open site. */
  select(id: string): void;
  /** Opens the address beside the others. */
  open(url: string): void;
  openNew(): void;
  copy(url: string): void;
  openOutside?(url: string): void;
  openInNewPane?(tab: BrowserTab): void;
}>;

/** One list: a search or an address, the open sites, the pinned ones, and those on this computer. */
export function SiteList({ handle, sites, local, actions }: {
  handle?: Ref<PaneListHandle>;
  sites: BrowserSites;
  local: readonly LocalSite[];
  actions: SiteActions;
}) {
  const inner = useRef<PaneListHandle>(null);
  useImperativeHandle(handle, () => ({ find: (goOn) => inner.current?.find(goOn), focus: () => inner.current?.focus() }), []);
  const [query, setQuery] = useState("");
  const engine = useSearchEngine();
  const places = useSitePlaces();
  const { tabs, activeTab, asleep, draftOpen } = sites;

  const words = query.trim().toLowerCase();
  const found = (title: string, url: string) => !words || `${title} ${url}`.toLowerCase().includes(words);
  const open = tabs.filter((tab) => found(tab.title, tab.source.url));
  const pinned = places.pinned.filter(({ title, url }) => found(title, url));
  const here = local.filter(({ title, url }) => found(title, url));
  const visited = words
    ? places.visited.filter(({ title, url }) => found(title, url) && !tabs.some((tab) => tab.source.url === url)).slice(0, VISITED_FOUND)
    : [];

  const asked = askedAddress(query, engine);
  const go = (run: () => void) => () => {
    setQuery("");
    run();
  };
  // Words first mean a site that is here already; an address means itself.
  const nearest = !asked || asked.kind === "open" ? null
    : open[0] ? go(() => actions.select(open[0]!.id))
      : [...pinned, ...here, ...visited][0] ? go(() => actions.open([...pinned, ...here, ...visited][0]!.url)) : null;
  const wanted = asked && asked.kind !== "refused" ? asked : null;
  const ask = wanted ? go(() => actions.open(wanted.url)) : null;
  const enter = nearest ?? ask;
  const onEnter = <small aria-hidden="true">Enter</small>;
  const askRow = wanted && ask ? (
    <ListRow icon={wanted.kind === "search" ? <Search aria-hidden="true" /> : <Globe aria-hidden="true" />}
      name={wanted.kind === "search" ? `Search for ${wanted.words}` : `Open ${query.trim()}`}
      notes={enter === ask ? onEnter : null}
      button={{ title: wanted.url, onClick: ask }} />
  ) : null;
  const siteRow = ({ url, title }: { url: string; title: string }, notes?: ReactNode, end?: ReactNode) => (
    <SiteMenu key={url} url={url} title={title} actions={actions} onOpen={go(() => actions.open(url))}>
      <ListRow icon={<SiteMark url={url} title={title} />} name={title} notes={notes} end={end}
        button={{ title: `${title}\n${url}`, onClick: go(() => actions.open(url)) }} />
    </SiteMenu>
  );

  return (
    <div className="site-list" {...paneTabStripShortcuts(draftOpen ? NEW : activeTab?.id ?? null, (id) => id === NEW ? sites.closeNew() : sites.close(id))}>
      <PaneList
        handle={inner}
        label="Sites"
        searchLabel="Address or search"
        query={query}
        onQuery={setQuery}
        onEnter={() => {
          enter?.();
          return query.trim() !== "";
        }}
        foot={
          <button type="button" title="New site, Ctrl+T" aria-keyshortcuts="Control+T Meta+T" onClick={go(actions.openNew)}>
            <Plus aria-hidden="true" />New
          </button>
        }
      >
        {enter === ask ? askRow : null}
        {asked?.kind === "refused" && !nearest ? <p role="status">{asked.why}</p> : null}
        {open.length ? (
          <section aria-label="Open sites">
            <h2>
              Open
              {sites.othersAwake && !words ? (
                <button type="button" className="site-list-act" aria-label="Put the other sites to sleep"
                  title="Put the other sites to sleep, to free memory" onClick={sites.sleepOthers}>
                  <Moon aria-hidden="true" />
                </button>
              ) : null}
            </h2>
            {open.map((tab) => {
              const sleeps = asleep.has(tab.id);
              const { url } = tab.source;
              return (
                <SiteMenu key={tab.id} url={url} title={tab.title} actions={actions} tab={tab}
                  onOpen={go(() => actions.select(tab.id))} onClose={() => sites.close(tab.id)}>
                  <ListRow
                    {...paneTabShortcutTarget(tab.id)}
                    {...(sleeps ? { "data-asleep": "" } : {})}
                    onAuxClick={(event) => {
                      if (event.button !== 1) return;
                      event.preventDefault();
                      sites.close(tab.id);
                    }}
                    icon={<SiteMark url={url} title={tab.title} />}
                    name={tab.title}
                    current={tab.id === activeTab?.id}
                    end={<RowEnd label={`Close ${tab.title}`} always onClick={() => sites.close(tab.id)}><X aria-hidden="true" /></RowEnd>}
                    button={{
                      title: `${tab.title}\n${url}${sleeps ? "\nAsleep. It loads again when you open it" : ""}`,
                      onClick: go(() => actions.select(tab.id)),
                    }}
                  />
                </SiteMenu>
              );
            })}
          </section>
        ) : null}
        {pinned.length ? (
          <section aria-label="Pinned sites">
            <h2>Pinned</h2>
            {pinned.map((site) => siteRow(site, null, (
              <RowEnd label={`Unpin ${site.title}`} onClick={() => togglePinnedSite(site.url, site.title)}><X aria-hidden="true" /></RowEnd>
            )))}
          </section>
        ) : null}
        {here.length ? (
          <section aria-label="Sites on this computer">
            <h2>On this computer</h2>
            {here.map((site) => siteRow(site, <small title={`Started by ${site.by}`}>{site.port}</small>))}
          </section>
        ) : null}
        {visited.length ? (
          <section aria-label="Visited sites">
            <h2>Visited</h2>
            {visited.map((site) => siteRow(site, <small>{whenOpened(site.at)}</small>))}
          </section>
        ) : null}
        {enter === ask ? null : askRow}
      </PaneList>
    </div>
  );
}

/** What can be done with a site, on its row. */
function SiteMenu({ url, title, tab, actions, onOpen, onClose, children }: {
  url: string;
  title: string;
  tab?: BrowserTab;
  actions: SiteActions;
  onOpen: () => void;
  onClose?: () => void;
  children: ReactNode;
}) {
  const pinned = isPinnedSite(useSitePlaces(), url);
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={onOpen}>Open</ContextMenuItem>
        {tab && actions.openInNewPane ? <ContextMenuItem onSelect={() => actions.openInNewPane?.(tab)}>{NEW_PANE_LABEL}</ContextMenuItem> : null}
        {actions.openOutside ? <ContextMenuItem onSelect={() => actions.openOutside?.(url)}>Open in your own browser</ContextMenuItem> : null}
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => togglePinnedSite(url, title)}>{pinned ? "Unpin this site" : "Pin this site"}</ContextMenuItem>
        <ContextMenuItem onSelect={() => actions.copy(url)}>Copy the address</ContextMenuItem>
        {onClose ? <><ContextMenuSeparator /><ContextMenuItem onSelect={onClose}>Close</ContextMenuItem></> : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}
