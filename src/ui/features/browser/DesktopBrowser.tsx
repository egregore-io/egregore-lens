import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, Globe, LockOpen } from "lucide-react";
import type { SurfaceContract } from "@/ui/workbench/contracts";
import { useSurfaceHeader, type SurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import { ListPane } from "@/ui/workbench/listPane/ListPane";
import { useListPane, type PaneListHandle } from "@/ui/workbench/listPane/useListPane";
import { WalkButtons } from "@/ui/workbench/listPane/PaneWalk";
import { usePaneAtLeast } from "@/ui/workbench/listPane/usePaneAtLeast";
import { readAddressPin, writeAddressPin } from "./addressPin";
import { BrowserBar, StartBar, type PageControls } from "./BrowserBar";
import { PAGE_AT_REST, retries, typedAgain, webviewKey, type BrowserWebviewElement, type PageStatus } from "./browserGuests";
import { BrowserPages } from "./BrowserPages";
import { BrowserStart } from "./BrowserStart";
import { openInNewPane } from "./openInNewPane";
import { SiteList, type SiteActions } from "./SiteList";
import { isNotSecure } from "./browserUrl";
import { hostOf, SiteHost } from "./SiteHost";
import { SiteMark } from "./SiteMark";
import { isPinnedSite, togglePinnedSite, useSitePlaces } from "./sitePlaces";
import type { BrowserSites } from "./useBrowserSites";
import { useLocalSites } from "./useLocalSites";
import { useQuietBar } from "./useQuietBar";

/** Ctrl+L alone shows the address for this long, unless it is used. */
const GLIMPSE_MS = 900;
/** From here the tab row has room for more of the site than its address. */
const ROOMY_PX = 480;
const ZOOM_STEP = 1.15;
const TWO_SIZES: SurfaceHeaderDeclaration = {growsInPlace: true};
const SITES_TAB = { id: "sites", label: "Sites", Icon: Globe };
const copy = (url: string) => void navigator.clipboard?.writeText(url).catch(() => undefined);

/** The Browser in its two sizes: the page has the pane, the bar and the sites come when wanted. */
export function DesktopBrowser({ sites, contract, paneId, active }: {
  sites: BrowserSites;
  contract: SurfaceContract;
  paneId: string;
  active: boolean;
}) {
  const root = useRef<HTMLElement>(null);
  const list = useRef<PaneListHandle>(null);
  const { tabs, activeTab, draftOpen, asleep } = sites;
  const activeId = activeTab?.id ?? null;
  const pane = useListPane({ name: "browser", tab: SITES_TAB, root, list, active, nothingOpen: false });
  const roomy = usePaneAtLeast(root, ROOMY_PX);
  const local = useLocalSites(active && (pane.shown || !activeTab));
  const places = useSitePlaces();

  const [statuses, setStatuses] = useState<Readonly<Record<string, PageStatus>>>({});
  const onStatus = useCallback((id: string, change: Partial<PageStatus>) => setStatuses((before) => {
    const was = before[id] ?? PAGE_AT_REST;
    const next = { ...was, ...change };
    return (Object.keys(next) as (keyof PageStatus)[]).every((key) => next[key] === was[key]) ? before : { ...before, [id]: next };
  }), []);
  const status = (activeId && statuses[activeId]) || PAGE_AT_REST;

  const [pinned, setPinned] = useState(readAddressPin);
  const [editing, setEditing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [asPhone, setAsPhone] = useState<string | null>(null);
  /** Above the page: chosen so, or there is no page to look at. */
  const stays = pinned || status.failed;
  const bar = useQuietBar(root, contract.identity.surfaceId, stays || editing || menuOpen || pane.place === "drawer");
  useEffect(() => {
    setEditing(false);
    setMenuOpen(false);
  }, [activeId]);

  // The keys need a place to be: without one Alt+Left would leave the Browser.
  const rest = () => root.current?.focus({ preventScroll: true });
  useLayoutEffect(() => {
    if (!bar.shown && document.activeElement?.closest(".browser-bar") && root.current?.contains(document.activeElement)) rest();
  }, [bar.shown]);
  const askAddress = (glimpse?: number) => {
    pane.leave();
    if (!activeTab) {
      root.current?.querySelector<HTMLInputElement>(".browser-start-field input")?.select();
      return;
    }
    bar.call(glimpse);
    setEditing(true);
  };
  const guest = (): BrowserWebviewElement | null =>
    (activeId && window.lensBrowserWebviews?.[webviewKey(paneId, activeId)] as BrowserWebviewElement | undefined) || null;
  const inPage = (run: (page: BrowserWebviewElement) => void) => () => {
    const page = guest();
    try {
      if (page) run(page);
    } catch {
      // The page is just coming or going.
    }
  };
  const back = inPage((page) => page.goBack?.());
  const forward = inPage((page) => page.goForward?.());
  const controls: PageControls = {
    back: status.back ? back : null,
    forward: status.forward ? forward : null,
    reload: inPage((page) => {
      const key = webviewKey(paneId, activeId!);
      const again = retries.get(key);
      if (again) return again();
      typedAgain(key, activeTab?.source.url);
      page.reload?.();
    }),
    stop: inPage((page) => page.stop?.()),
    zoom: (by) => inPage((page) => {
      const factor = by === 0 ? 1 : (page.getZoomFactor?.() ?? 1) * ZOOM_STEP ** by;
      page.setZoomFactor?.(Math.min(3, Math.max(0.3, factor)));
    })(),
  };

  // The same keys pressed inside the page. Electron names the guest; only the one in front answers.
  const fromPage = useRef({ askAddress, back, forward });
  fromPage.current = { askAddress, back, forward };
  useEffect(() => {
    const mine = (guestId: number) => {
      const front = root.current?.querySelector<BrowserWebviewElement>('webview[aria-hidden="false"]');
      try {
        return Boolean(front?.isConnected) && front?.getWebContentsId?.() === guestId;
      } catch {
        // The guest may have been replaced while the key was in flight.
        return false;
      }
    };
    const offAddress = window.lensElectron?.onBrowserAddressShortcut?.((guestId) => {
      if (mine(guestId)) fromPage.current.askAddress(GLIMPSE_MS);
    });
    const offWalk = window.lensElectron?.onBrowserWalkShortcut?.((guestId, direction) => {
      if (mine(guestId)) fromPage.current[direction === "back" ? "back" : "forward"]();
    });
    return () => {
      offAddress?.();
      offWalk?.();
    };
  }, []);

  // A page keeps its presses to itself. Whatever stands open over it is shut by
  // them all the same: Lens only sees that the keys went into the page.
  useEffect(() => {
    const pressed = () => {
      const page = document.activeElement;
      if (page?.localName !== "webview" || !root.current?.contains(page)) return;
      page.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    };
    window.addEventListener("blur", pressed);
    return () => window.removeEventListener("blur", pressed);
  }, []);

  const openNew = () => {
    pane.leave();
    sites.openNew();
    if (!activeTab) askAddress();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.shiftKey) return;
    const key = event.key.toLowerCase();
    const command = event.ctrlKey || event.metaKey;
    const typing = (event.target as Element).closest?.("input, textarea");
    if (command && !event.altKey && key === "l") askAddress(GLIMPSE_MS);
    else if (command && !event.altKey && key === "p") pane.show("find");
    else if (command && !event.altKey && key === "t") openNew();
    else if (event.altKey && !command && !typing && activeTab && (key === "arrowleft" || key === "arrowright")) {
      // Also with no step left: the key was meant for the site, not for Lens.
      if (key === "arrowleft") controls.back?.();
      else controls.forward?.();
    } else if (key === "escape" && !command && !event.altKey && bar.shown && !stays) {
      bar.dismiss();
      rest();
    } else return;
    event.preventDefault();
  };

  const canOutside = typeof window.lensElectron?.openExternal === "function";
  const outside = (url: string) => void window.lensElectron?.openExternal?.(url)?.catch(() => undefined);
  const canSplit = contract.capabilities.layout.available === true;
  const actions: SiteActions = {
    select: (id) => {
      pane.leave();
      sites.select(id);
      rest();
    },
    open: (url) => {
      pane.leave();
      sites.openChosen(url);
      rest();
    },
    openNew,
    copy,
    openOutside: canOutside ? outside : undefined,
    openInNewPane: canSplit ? (tab) => openInNewPane(tab, contract) : undefined,
  };

  const press = useRef(askAddress);
  press.current = askAddress;
  const fromRow = useRef<(way: "back" | "forward") => void>(() => {});
  fromRow.current = (way) => {
    controls[way]?.();
    rest();
  };
  const site = activeTab && !pinned ? activeTab : null;
  const url = site?.source.url;
  const title = site?.title;
  // Above the page the bar has them.
  const walkable = !stays;
  const { back: canBack, forward: canForward } = status;
  const notSecure = Boolean(url) && !status.failed && isNotSecure(url!);
  const header = useMemo<SurfaceHeaderDeclaration>(() => (url && title ? {
    ...TWO_SIZES,
    link: url,
    items: [{
      id: "site",
      label: hostOf(url),
      kind: "tool",
      content: (
        <span className="browser-row">
          {walkable ? (
            <WalkButtons className="browser-row-walk" walk={{
              back: canBack ? () => fromRow.current("back") : null,
              forward: canForward ? () => fromRow.current("forward") : null,
            }} />
          ) : null}
          <button type="button" className="browser-where" aria-expanded={bar.shown} aria-label={`${hostOf(url)}${notSecure ? ", not secure" : ""}, address and controls`}
            title={`${title}\n${url}\nAddress and controls, Ctrl+L`} onClick={() => press.current()}>
            {roomy ? <SiteMark url={url} /> : null}
            {notSecure ? <small title="Not secure">{roomy ? "Not secure" : <LockOpen aria-hidden="true" />}</small> : null}
            <SiteHost url={url} /><ChevronDown aria-hidden="true" />
          </button>
        </span>
      ),
    }],
  } : TWO_SIZES), [bar.shown, canBack, canForward, notSecure, roomy, title, url, walkable]);
  useSurfaceHeader(header);

  const toggleList = { wide: pane.wide, onToggle: pane.toggle };
  return (
    <section ref={root} tabIndex={-1} className="browser-surface browser-pane" aria-label="Browser" onKeyDown={onKeyDown}
      data-roomy={roomy ? "" : undefined}
      data-bar={!activeTab || stays ? "stays" : bar.shown ? "over" : "away"}>
      <ListPane
        pane={pane}
        listName="the sites"
        list={<SiteList handle={list} sites={sites} local={local} actions={actions} />}
        bar={activeTab ? (
          <BrowserBar
            key={activeTab.id}
            tab={activeTab}
            status={status}
            controls={controls}
            wide={pane.wide}
            listHosted={pane.hosted}
            listShown={pane.shown}
            shown={bar.shown}
            pinned={pinned}
            sitePinned={isPinnedSite(places, activeTab.source.url)}
            editing={editing}
            asPhone={asPhone === activeTab.id}
            othersAwake={sites.othersAwake}
            focus={bar.focus}
            onToggleList={pane.toggle}
            onEdit={(next, byKey) => {
              setEditing(next);
              if (!next && byKey) rest();
            }}
            onGo={(address) => {
              setEditing(false);
              sites.goTo(address);
              rest();
            }}
            onPinBar={() => {
              setPinned(!pinned);
              writeAddressPin(!pinned);
            }}
            onAsPhone={() => setAsPhone(asPhone === activeTab.id ? null : activeTab.id)}
            onPinSite={() => togglePinnedSite(activeTab.source.url, activeTab.title)}
            onCopy={() => copy(activeTab.source.url)}
            onOutside={canOutside ? () => outside(activeTab.source.url) : undefined}
            onNewPane={canSplit ? () => openInNewPane(activeTab, contract) : undefined}
            onSleepOthers={sites.sleepOthers}
            onClose={() => sites.close(activeTab.id)}
            onMenu={setMenuOpen}
            onRest={rest}
          />
        ) : <StartBar {...toggleList} hosted={pane.hosted} shown={pane.shown} />}
      >
        <div className="browser-content" data-testid="browser-content" data-as-phone={activeId && asPhone === activeId ? "" : undefined}>
          {tabs.length > 0 ? (
            <BrowserPages
              activeTabId={activeId}
              onOpenAddress={sites.onOpenAddress}
              onScrollCapture={sites.onScrollCapture}
              onStatus={onStatus}
              onTabChange={sites.onTabChange}
              paneId={paneId}
              scrollByTabId={sites.scrollByTabId}
              suspendedTabIds={asleep}
              tabs={tabs}
            />
          ) : null}
          {activeTab ? (
            <>
              {stays ? null : <div className="browser-lip" title="Address and controls" onClick={() => bar.call()} />}
              {status.loading ? <i className="browser-loading" role="progressbar" aria-label={`Loading ${activeTab.title}`} /> : null}
            </>
          ) : (
            <BrowserStart
              key={draftOpen ? "new" : "empty"}
              focused={draftOpen}
              local={local}
              onGo={actions.open}
              onLeave={draftOpen && tabs.length ? () => {
                sites.closeNew();
                rest();
              } : undefined}
            />
          )}
        </div>
      </ListPane>
    </section>
  );
}
