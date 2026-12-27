import { browserTabFromSource, type BrowserTab } from "@/ui/features/explorer/browserTabs";

export type BrowserWebviewElement = HTMLElement & {
  canGoBack?: () => boolean;
  canGoForward?: () => boolean;
  executeJavaScript?: (code: string) => Promise<unknown>;
  getTitle?: () => string;
  getURL?: () => string;
  getWebContentsId?: () => number;
  getZoomFactor?: () => number;
  goBack?: () => void;
  goForward?: () => void;
  loadURL?: (url: string) => Promise<void>;
  reload?: () => void;
  setZoomFactor?: (factor: number) => void;
  stop?: () => void;
};

/** What the page is doing now. `failed`: it could not be opened, and says so. */
export type PageStatus = Readonly<{ loading: boolean; back: boolean; forward: boolean; failed: boolean }>;
export const PAGE_AT_REST: PageStatus = { loading: false, back: false, forward: false, failed: false };

/** This pane's webview for a tab: the same tab can be open in two panes. */
export function webviewKey(paneId: string, tabId: string): string {
  return `${paneId}:${tabId}`;
}

/** A tab for `url` whose id no open tab has (ids keep the address a tab was opened with). */
export function freshBrowserTab(url: string, tabs: readonly BrowserTab[]): BrowserTab {
  const tab = browserTabFromSource(url);
  let id = tab.id;
  for (let n = 2; tabs.some((existing) => existing.id === id); n += 1) id = `${tab.id}#${n}`;
  return { ...tab, id };
}

/** Each mounted webview's owned load, by `<pane id>:<tab id>` (false: it cannot load an address). */
export const navigators = new Map<string, (url: string) => boolean>();

/** How a page that did not open is asked for again, by the same key. */
export const retries = new Map<string, () => void>();

/** The last address the person gave to each mounted webview, and those still to
 *  mount. Kept in memory only: a site that was open at the start was not typed. */
const typed = new Map<string, string>();
const typedToMount = new Set<string>();

/** The person gave `url` to a webview: it may answer with a file, once. */
export function typedInto(id: string, url: string): void {
  typed.set(id, url);
  const webview = window.lensBrowserWebviews?.[id] as BrowserWebviewElement | undefined;
  if (!webview) return void typedToMount.add(id);
  sayTyped(webview, url);
}

/** The person asked for the same address again. */
export function typedAgain(id: string, url: string | undefined): void {
  if (url && typed.get(id) === url) typedInto(id, url);
}

/** Said before the webview is mounted, which starts its first load. */
export async function sayTypedBeforeMount(id: string, partition: string): Promise<void> {
  const url = typedToMount.delete(id) ? typed.get(id) : undefined;
  if (url) await window.lensElectron?.browserTypedAddress?.({ url, partition }).catch(() => undefined);
}

export function forgetTyped(id: string): void {
  if (!typedToMount.has(id)) typed.delete(id);
}

function sayTyped(webview: BrowserWebviewElement, url: string): void {
  try {
    const guestId = webview.getWebContentsId?.();
    if (guestId !== undefined) void window.lensElectron?.browserTypedAddress?.({ url, guestId }).catch(() => undefined);
  } catch {
    // The guest is just coming or going.
  }
}

export function registerBrowserWebview(id: string, webview: BrowserWebviewElement) {
  window.lensBrowserWebviews = {
    ...(window.lensBrowserWebviews ?? {}),
    [id]: webview,
  };
}

export function unregisterBrowserWebview(id: string, webview: BrowserWebviewElement) {
  if (window.lensBrowserWebviews?.[id] !== webview) return;
  const next = { ...window.lensBrowserWebviews };
  delete next[id];
  window.lensBrowserWebviews = next;
}
