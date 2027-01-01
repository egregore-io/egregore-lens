import { useRef, useState, type ButtonHTMLAttributes, type FocusEvent } from "react";
import { ArrowLeft, ArrowRight, Ellipsis, ExternalLink, PanelLeft, Pin, PinOff, RotateCw, Smartphone, X, type LucideIcon } from "lucide-react";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/ui/design/primitives";
import type { BrowserTab } from "@/ui/features/explorer/browserTabs";
import { NEW_PANE_LABEL } from "./openInNewPane";
import { AddressField } from "./AddressField";
import type { PageStatus } from "./browserGuests";
import { isNotSecure } from "./browserUrl";
import { hostOf, SiteHost } from "./SiteHost";
import { SiteMark } from "./SiteMark";

/** What the bar can ask of the page. A side without a step to go is null. */
export type PageControls = Readonly<{
  back: (() => void) | null;
  forward: (() => void) | null;
  reload(): void;
  stop(): void;
  zoom(by: 1 | -1 | 0): void;
}>;

function BarButton({ icon: Icon, label, title = label, ...button }: {
  icon: LucideIcon;
  label: string;
  title?: string;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" className="browser-bar-icon" aria-label={label} title={title} {...button}><Icon aria-hidden="true" /></button>;
}

function ListButton({ wide, shown, onToggle }: { wide: boolean; shown: boolean; onToggle: () => void }) {
  return (
    <BarButton icon={PanelLeft} label="Sites" data-list-toggle="" aria-expanded={shown} onClick={onToggle}
      title={shown ? "Hide the sites" : wide ? "Show the sites, Ctrl+P" : "Sites, Ctrl+P"} />
  );
}

/** The bar of a pane with no page in it: its name, and the list. */
export function StartBar({ hosted, ...list }: { hosted: boolean; wide: boolean; shown: boolean; onToggle: () => void }) {
  return (
    <div className="browser-bar" data-shown="">
      {hosted ? null : <ListButton {...list} />}
      <strong>Browser</strong>
    </div>
  );
}

export function BrowserBar({ tab, status, controls, wide, listHosted, listShown, shown, pinned, sitePinned, editing, asPhone, othersAwake, focus, ...on }: {
  tab: BrowserTab;
  status: PageStatus;
  controls: PageControls;
  wide: boolean;
  /** The list stands in the left rail, which has its own button. */
  listHosted: boolean;
  listShown: boolean;
  shown: boolean;
  /** The bar stands above the page and stays. */
  pinned: boolean;
  sitePinned: boolean;
  /** The address is being typed. */
  editing: boolean;
  /** The page is shown as narrow as on a phone. */
  asPhone: boolean;
  othersAwake: boolean;
  focus: { onFocus: (event: FocusEvent<HTMLElement>) => void; onBlur: (event: FocusEvent<HTMLElement>) => void };
  onToggleList: () => void;
  onEdit: (editing: boolean, byKey?: boolean) => void;
  onGo: (url: string) => void;
  onPinBar: () => void;
  onPinSite: () => void;
  onAsPhone: () => void;
  onCopy: () => void;
  onOutside?: () => void;
  onNewPane?: () => void;
  onSleepOthers: () => void;
  onClose: () => void;
  onMenu: (open: boolean) => void;
  /** The keys need a place that does not hold the bar. */
  onRest: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const byKeys = useRef(false);
  const { url } = tab.source;
  const notSecure = !status.failed && isNotSecure(url);
  const { back, forward, reload, stop, zoom } = controls;
  return (
    <div className="browser-bar" role="toolbar" aria-label="Address and controls" data-shown={shown ? "" : undefined}
      {...(shown ? {} : { inert: "" })} {...focus}>
      {listHosted ? null : <ListButton wide={wide} shown={listShown} onToggle={on.onToggleList} />}
      <BarButton icon={ArrowLeft} label="Back" title="Back, Alt+Left" disabled={!back} onClick={back ?? undefined} />
      {wide || forward ? (
        <BarButton icon={ArrowRight} label="Forward" title="Forward, Alt+Right" disabled={!forward} onClick={forward ?? undefined} />
      ) : null}
      {editing ? (
        <AddressField label="Address" address={url} focused className="browser-address-field"
          onGo={on.onGo} onLeave={(byKey) => on.onEdit(false, byKey)} />
      ) : (
        <div className="browser-address-field">
          <button type="button" className="browser-address-show" aria-label={`Address of ${hostOf(url)}${notSecure ? ", not secure" : ""}`}
            aria-keyshortcuts="Control+L Meta+L" title={`${tab.title}\n${url}\nCtrl+L`} onClick={() => on.onEdit(true)}>
            <SiteMark url={url} />
            <span className="browser-address-who">
              <SiteHost url={url} />
              {notSecure ? <small>Not secure</small> : null}
            </span>
            {wide ? <span className="browser-address-title">{tab.title}</span> : null}
          </button>
          {status.loading
            ? <BarButton icon={X} label="Stop" onClick={stop} />
            : <BarButton icon={RotateCw} label="Reload" onClick={reload} />}
          {status.loading ? <i className="browser-loading" /> : null}
        </div>
      )}
      {wide && !status.failed ? (
        <BarButton icon={Smartphone} label="As on a phone" aria-pressed={asPhone}
          title={asPhone ? "Full width" : "As narrow as on a phone"} onClick={on.onAsPhone} />
      ) : null}
      {wide && on.onOutside ? <BarButton icon={ExternalLink} label="Open in your own browser" onClick={on.onOutside} /> : null}
      <BarButton icon={pinned ? PinOff : Pin} label="Keep the bar open" aria-pressed={pinned}
        title={pinned ? "Let the bar hide" : "Keep the bar open"} onClick={on.onPinBar} />
      <DropdownMenu modal={false} open={menuOpen} onOpenChange={(open) => {
        setMenuOpen(open);
        on.onMenu(open);
      }}>
        <DropdownMenuTrigger asChild>
          <button ref={more} type="button" className="browser-bar-icon" aria-label="More" title="More"><Ellipsis aria-hidden="true" /></button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="browser-menu" aria-label="More for this site" collisionPadding={8}
          onKeyDownCapture={() => { byKeys.current = true; }}
          onPointerMoveCapture={() => { byKeys.current = false; }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            // A press in the page took the keys there already.
            if (document.activeElement?.localName === "webview") return;
            if (byKeys.current) more.current?.focus();
            else on.onRest();
          }}>
          <DropdownMenuItem onSelect={on.onPinSite}>{sitePinned ? "Unpin this site" : "Pin this site"}</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => zoom(1)}>Larger</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => zoom(-1)}>Smaller</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => zoom(0)}>Usual size</DropdownMenuItem>
          {status.failed ? null : <DropdownMenuItem onSelect={on.onAsPhone}>{asPhone ? "Full width" : "As on a phone"}</DropdownMenuItem>}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={on.onCopy}>Copy the address</DropdownMenuItem>
          {on.onOutside ? <DropdownMenuItem onSelect={on.onOutside}>Open in your own browser</DropdownMenuItem> : null}
          {on.onNewPane ? <DropdownMenuItem onSelect={on.onNewPane}>{NEW_PANE_LABEL}</DropdownMenuItem> : null}
          <DropdownMenuSeparator />
          {othersAwake ? <DropdownMenuItem onSelect={on.onSleepOthers}>Put the other sites to sleep</DropdownMenuItem> : null}
          <DropdownMenuItem onSelect={on.onClose}>Close this site</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
