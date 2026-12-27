import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/ui/design/primitives";
import { browserTabFromSource, type BrowserTab } from "@/ui/features/explorer/browserTabs";
import {
  forgetTyped, navigators, PAGE_AT_REST, registerBrowserWebview, retries, sayTypedBeforeMount, typedAgain, unregisterBrowserWebview, webviewKey,
  type BrowserWebviewElement, type PageStatus,
} from "./browserGuests";
import { isAllowedBrowserUrl, type BrowserTabScrollPosition } from "./browserSurfaceState";
import { httpFallbackFor, isLocalHost, signsInElsewhere } from "./browserUrl";
import { hostOf } from "./SiteHost";
import { nameSite, rememberSite } from "./sitePlaces";

type OpenAddress = (previousId: string, url: string) => void;

/** Every open page that is awake, one over the other. The callbacks must stay the same between renders. */
export const BrowserPages = memo(function BrowserPages({
  activeTabId,
  onOpenAddress,
  onScrollCapture,
  onStatus,
  onTabChange,
  paneId,
  scrollByTabId,
  suspendedTabIds,
  tabs,
}: {
  activeTabId: string | null;
  onOpenAddress: OpenAddress;
  onScrollCapture: (tabId: string, position: BrowserTabScrollPosition) => void;
  onStatus: (tabId: string, change: Partial<PageStatus>) => void;
  onTabChange: (previousId: string, tab: BrowserTab) => void;
  paneId?: string;
  scrollByTabId: Readonly<Record<string, BrowserTabScrollPosition>>;
  suspendedTabIds: ReadonlySet<string>;
  tabs: readonly BrowserTab[];
}) {
  return (
    <div className="browser-webview-stack">
      {tabs
        .filter((tab) => !suspendedTabIds.has(tab.id) || tab.id === activeTabId)
        .map((tab) => (
          <BrowserWebView
            active={tab.id === activeTabId}
            key={tab.id}
            onOpenAddress={onOpenAddress}
            onScrollCapture={onScrollCapture}
            onStatus={onStatus}
            onTabChange={onTabChange}
            paneId={paneId}
            savedScroll={scrollByTabId[tab.id]}
            tab={tab}
          />
        ))}
    </div>
  );
});

function BrowserWebView({
  active,
  onOpenAddress,
  onScrollCapture,
  onStatus,
  onTabChange,
  paneId,
  savedScroll,
  tab,
}: {
  active: boolean;
  /** Open another site's address in this tab's place (a webview and session of its own). */
  onOpenAddress: OpenAddress;
  onScrollCapture: (tabId: string, position: BrowserTabScrollPosition) => void;
  onStatus: (tabId: string, change: Partial<PageStatus>) => void;
  onTabChange: (previousId: string, tab: BrowserTab) => void;
  paneId?: string;
  savedScroll?: BrowserTabScrollPosition;
  tab: BrowserTab;
}) {
  const ref = useRef<BrowserWebviewElement | null>(null);
  const [guestHandle, setGuestHandle] = useState<{
    identity: string;
    partition: string;
  } | null>(null);
  const [guestError, setGuestError] = useState<string | null>(null);
  const [loadFailure, setLoadFailure] = useState<{ reason: string; url: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  // The guest's current owned load (see `navigate`): a later request or a commit advances it.
  const requestRef = useRef(0);
  // The main-frame address the guest is navigating to or on (did-start, redirect, commit).
  const navigationRef = useRef<string | null>(null);
  // The current owned load (see `navigate`): its request, whether its own
  // main-frame navigation has started, and the address it is on now (its
  // redirects included). A failure of it names that address.
  const ownedRef = useRef<{ request: number; started: boolean; target: string } | null>(null);
  // The request a native main-frame failure (did-fail-load) was shown for:
  // the promise of that same attempt never overwrites it.
  const nativeFailureRef = useRef<number | null>(null);
  const placeToKeep = useRef(savedScroll && (savedScroll.x || savedScroll.y) ? savedScroll : null);
  const visited = useRef(false);
  const surfaceId = webviewKey(paneId ?? "browser", tab.id);
  // The guest's binding, settled when this webview mounts: the page it opened
  // on and that page's scope. Later navigations (links, redirects, Back)
  // happen inside the guest, keeping its history and its session (the
  // partition of the site it OPENED on, also for a followed page on another
  // site), and are committed to the tab for the address bar. They never
  // re-bind the guest (that loaded the opening page again, in a loop on a
  // redirect into another scope) and never widen it to the destination's
  // scope. Reopening the tab (a remount) opens the committed page directly,
  // with its own scope and its own site's session.
  const [binding] = useState(() => ({
    sourceUrl: tab.source.url,
    allowlistScope: tab.contentType === "live" ? "browser:live" : "browser:url",
    agentDrivable: tab.capabilities.agentDrivable,
  }));
  const { sourceUrl, allowlistScope, agentDrivable } = binding;

  useEffect(() => {
    let cancelled = false;
    let resolved: { identity: string; partition: string } | null = null;
    const resolveGuest = window.lensElectron?.browserResolveGuest;
    const disposeGuest = window.lensElectron?.browserDisposeGuest;
    const release = (handle: { identity: string }) => {
      void disposeGuest?.({ identity: handle.identity, surfaceId }).catch((error) => {
        console.error("Could not release browser guest", error);
      });
    };
    setGuestHandle(null);
    setGuestError(null);
    if (!resolveGuest) {
      setGuestError("The desktop browser connection is unavailable. Open this page in Lens desktop.");
      return;
    }
    async function resolve() {
      try {
        const handle = await resolveGuest!({
          surfaceId,
          binding: { guest: {
            source: { kind: "url", url: sourceUrl },
            allowlistScope,
            agentDrivable,
          } },
        });
        if (cancelled) {
          release(handle);
          return;
        }
        resolved = handle;
        await sayTypedBeforeMount(surfaceId, handle.partition);
        if (!cancelled) setGuestHandle(handle);
      } catch (error) {
        if (!cancelled) {
          setGuestError(error instanceof Error ? error.message : "Could not open the browser connection.");
        }
      }
    }
    void resolve();
    return () => {
      cancelled = true;
      forgetTyped(surfaceId);
      if (resolved) release(resolved);
    };
  }, [surfaceId, binding, attempt]);

  useEffect(() => {
    const webview = ref.current;
    if (!guestHandle || !webview) return;
    registerBrowserWebview(surfaceId, webview);
    const commitNavigation = (event: Event) => {
      const nextUrl = webview.getURL?.();
      if (!nextUrl || !isAllowedBrowserUrl(nextUrl)) return;
      const nextCanonical = browserTabFromSource(nextUrl);
      const nextTitle = webview.getTitle?.() || nextCanonical.title;
      if (event.type === "page-title-updated") nameSite(nextUrl, nextTitle);
      else if ((event as Event & { isMainFrame?: boolean }).isMainFrame !== false) rememberSite(nextUrl, nextTitle);
      // Same tab (same id): its webview stays mounted.
      onTabChange(tab.id, { ...nextCanonical, id: tab.id, title: nextTitle });
    };
    // A page that cannot load leaves the guest blank: say why instead.
    const failed = (event: Event) => {
      const failure = event as Event & {
        errorCode?: number; errorDescription?: string; validatedURL?: string; isMainFrame?: boolean;
      };
      // -3 is an aborted load (a redirect or a newer navigation), not a failure.
      if (failure.isMainFrame === false || failure.errorCode === -3) return;
      // A failure of an address the guest has since left (another navigation
      // started, redirected or committed) is stale: never shown, never retried.
      const current = navigationRef.current;
      if (current && failure.validatedURL && failure.validatedURL !== current) return;
      setLoadFailure({
        reason: failure.errorDescription || `Error ${failure.errorCode ?? ""}`.trim(),
        url: failure.validatedURL || webview.getURL?.() || tab.source.url,
      });
      nativeFailureRef.current = requestRef.current;
    };
    const walkable = () => {
      try {
        return { back: webview.canGoBack?.() === true, forward: webview.canGoForward?.() === true };
      } catch {
        // Not attached yet, or gone: there is nowhere to walk.
        return { back: false, forward: false };
      }
    };
    const started = () => {
      setLoadFailure(null);
      onStatus(tab.id, { loading: true });
    };
    const stopped = () => onStatus(tab.id, { loading: false, ...walkable() });
    const walked = () => onStatus(tab.id, walkable());
    // A load this tab asks for (a typed same-site address, Try again) owns
    // its result: Electron's loadURL rejects on failure, and a newer or
    // redirected navigation aborts it (-3), which is not a failure. Its
    // result counts only while it is still this guest's current request: a
    // later load, a page committing meanwhile, or another main-frame
    // navigation STARTING (a link, a script) makes an earlier request's late
    // rejection stale (never shown, never offered for retry). Its failure
    // names the address the attempt is on (after its redirects), and the
    // native failure of the same attempt, when it came, stands.
    const navigate = (url: string): boolean => {
      if (typeof webview.loadURL !== "function") return false;
      const request = ++requestRef.current;
      ownedRef.current = { request, started: false, target: url };
      nativeFailureRef.current = null;
      setLoadFailure(null);
      let pending: unknown;
      try {
        pending = webview.loadURL(url);
      } catch (error) {
        pending = Promise.reject(error);
      }
      void Promise.resolve(pending).catch((error: unknown) => {
        if (request !== requestRef.current || nativeFailureRef.current === request) return;
        const failure = loadRejection(error, url);
        if (!failure) return;
        const owned = ownedRef.current;
        setLoadFailure(owned?.request === request && owned.started ? { ...failure, url: owned.target } : failure);
      });
      return true;
    };
    // A main-frame page commit, full or in-page (pushState, a hash): every
    // earlier owned load is retired, and it is now the guest's navigation.
    const committed = (event: Event) => {
      const page = event as Event & { url?: string; isMainFrame?: boolean };
      if (page.isMainFrame === false) return;
      requestRef.current += 1;
      if (page.url) navigationRef.current = page.url;
    };
    // The navigation the guest is on now (started, or redirected to): only a
    // failure of that address is current. A start is the owned load's own
    // (the first, of its address) or an independent navigation, which
    // retires every earlier owned load; a redirect stays inside its attempt.
    const navigating = (event: Event) => {
      const start = event as Event & { url?: string; isMainFrame?: boolean; isInPlace?: boolean };
      if (start.isMainFrame === false || !start.url) return;
      navigationRef.current = start.url;
      const owned = ownedRef.current;
      if (owned && owned.request === requestRef.current && !owned.started && sameAddress(start.url, owned.target)) {
        owned.started = true;
        owned.target = start.url;
        return;
      }
      requestRef.current += 1;
      ownedRef.current = null;
    };
    const redirected = (event: Event) => {
      const hop = event as Event & { url?: string; isMainFrame?: boolean };
      if (hop.isMainFrame === false || !hop.url) return;
      navigationRef.current = hop.url;
      const owned = ownedRef.current;
      if (owned && owned.request === requestRef.current && owned.started) owned.target = hop.url;
    };
    // Only the page this tab was left on goes back to its place, once.
    const putBack = () => {
      const place = placeToKeep.current;
      if (place) void runInGuest(webview, `window.scrollTo(${Math.round(place.x)}, ${Math.round(place.y)});`);
    };
    const settled = () => {
      putBack();
      placeToKeep.current = null;
    };
    const left = () => {
      if (visited.current) {
        placeToKeep.current = null;
        onScrollCapture(tab.id, { x: 0, y: 0 });
      }
      visited.current = true;
    };
    navigators.set(surfaceId, navigate);
    webview.addEventListener("did-start-navigation", navigating);
    webview.addEventListener("did-redirect-navigation", redirected);
    webview.addEventListener("did-navigate", committed);
    webview.addEventListener("did-navigate-in-page", committed);
    webview.addEventListener("did-navigate", commitNavigation);
    webview.addEventListener("did-navigate-in-page", commitNavigation);
    webview.addEventListener("page-title-updated", commitNavigation);
    webview.addEventListener("did-fail-load", failed);
    webview.addEventListener("did-start-loading", started);
    webview.addEventListener("did-stop-loading", stopped);
    webview.addEventListener("did-navigate", walked);
    webview.addEventListener("did-navigate-in-page", walked);
    webview.addEventListener("did-navigate", left);
    webview.addEventListener("dom-ready", putBack);
    webview.addEventListener("did-stop-loading", settled);
    return () => {
      if (navigators.get(surfaceId) === navigate) navigators.delete(surfaceId);
      unregisterBrowserWebview(surfaceId, webview);
      webview.removeEventListener("did-start-navigation", navigating);
      webview.removeEventListener("did-redirect-navigation", redirected);
      webview.removeEventListener("did-navigate-in-page", committed);
      webview.removeEventListener("did-navigate", committed);
      webview.removeEventListener("did-navigate", commitNavigation);
      webview.removeEventListener("did-navigate-in-page", commitNavigation);
      webview.removeEventListener("page-title-updated", commitNavigation);
      webview.removeEventListener("did-fail-load", failed);
      webview.removeEventListener("did-start-loading", started);
      webview.removeEventListener("did-stop-loading", stopped);
      webview.removeEventListener("did-navigate", walked);
      webview.removeEventListener("did-navigate-in-page", walked);
      webview.removeEventListener("did-navigate", left);
      webview.removeEventListener("dom-ready", putBack);
      webview.removeEventListener("did-stop-loading", settled);
    };
  }, [guestHandle, onScrollCapture, onStatus, onTabChange, surfaceId, tab]);

  // The page that led to a sign-in Lens cannot show: that one is opened in the person's
  // browser, where the site can start its sign-in itself.
  const elsewhere = signsInElsewhere(tab.source.url);
  const cameFrom = useRef<string | null>(null);
  if (!elsewhere) cameFrom.current = tab.source.url;
  const outside = window.lensElectron?.openExternal;

  const failed = loadFailure !== null || guestError !== null;
  useEffect(() => onStatus(tab.id, failed ? { failed, loading: false } : { failed }), [failed, onStatus, tab.id]);
  useEffect(() => () => onStatus(tab.id, PAGE_AT_REST), [onStatus, tab.id]);

  const failedUrl = loadFailure?.url;
  /** The address that failed; a reload would show the last page that came. */
  const tryAgain = () => {
    typedAgain(surfaceId, failedUrl);
    if (failedUrl && !navigators.get(surfaceId)?.(failedUrl)) ref.current?.reload?.();
  };
  useEffect(() => {
    if (!failedUrl) return;
    retries.set(surfaceId, tryAgain);
    return () => void retries.delete(surfaceId);
  }, [failedUrl, surfaceId]);

  // Where the page stands is noted when it is left: for another site or part of
  // Lens, and when this pane goes.
  useLayoutEffect(() => {
    const webview = ref.current;
    if (!guestHandle || !active || !webview) return;
    const note = () => {
      void runInGuest(webview, "({ x: window.scrollX || 0, y: window.scrollY || 0 })").then((at) => {
        const { x, y } = (at ?? {}) as { x?: unknown; y?: unknown };
        if (typeof x === "number" && typeof y === "number") onScrollCapture(tab.id, { x, y });
      });
    };
    webview.addEventListener("focusout", note);
    return () => {
      note();
      webview.removeEventListener("focusout", note);
    };
  }, [active, guestHandle, onScrollCapture, tab.id]);

  // Electron fixes a webview's partition at first navigation. Mounting it
  // before host authorization creates a rejected guest that cannot recover
  // when the asynchronous partition arrives.
  if (!guestHandle) {
    return (
      <div
        aria-hidden={!active}
        className="browser-webview-state routed-preview-stub browser-placeholder"
        role={guestError ? "alert" : "status"}
      >
        <strong>{guestError ? "Browser could not open" : "Opening browser…"}</strong>
        {guestError ? <>
          <span>{guestError}</span>
          <Button onClick={() => setAttempt((value) => value + 1)} type="button" variant="ghost">
            Retry browser
          </Button>
        </> : null}
      </div>
    );
  }

  const failure = loadFailure ? failureWords(loadFailure) : null;
  const httpFallback = loadFailure ? httpFallbackFor(loadFailure.url) : null;
  return (
    <>
      <webview
        allowpopups={false}
        aria-hidden={!active}
        className="browser-webview"
        data-testid="browser-webview"
        partition={guestHandle.partition}
        ref={ref}
        src={sourceUrl}
        tabIndex={active ? 0 : -1}
      />
      {elsewhere && !loadFailure ? (
        <div aria-hidden={!active} className="browser-webview-state browser-load-failure" role="status">
          <h2>Sign in with Google in your own browser</h2>
          <p>You will be signed in {cameFrom.current ? `to ${hostOf(cameFrom.current)} ` : ""}there, not in this pane.</p>
          <span className="browser-load-failure-actions">
            {outside ? (
              <Button type="button" onClick={() => void outside(cameFrom.current ?? tab.source.url).catch(() => undefined)}>
                Open in your browser
              </Button>
            ) : null}
            {cameFrom.current ? (
              <Button type="button" variant="ghost" onClick={() => ref.current?.goBack?.()}>Go back</Button>
            ) : null}
          </span>
        </div>
      ) : null}
      {loadFailure && failure ? (
        <div
          aria-hidden={!active}
          className="browser-webview-state browser-load-failure"
          role="alert"
        >
          <h2 title={loadFailure.url}>{failure.title}</h2>
          <p>{failure.hint}</p>
          <span className="browser-load-failure-actions">
            <Button
              onClick={tryAgain}
              type="button"
            >
              Try again
            </Button>
            {httpFallback ? (
              <Button onClick={() => onOpenAddress(tab.id, httpFallback)} title={httpFallback} type="button" variant="ghost">
                Open over http
              </Button>
            ) : null}
          </span>
          <small>{loadFailure.reason}</small>
        </div>
      ) : null}
    </>
  );
}

// Electron can throw synchronously during attachment or teardown, before
// there is a promise to reject. Noting a place must never hold up disposal.
async function runInGuest(webview: BrowserWebviewElement, script: string): Promise<unknown> {
  if (!webview.isConnected) return undefined;
  try {
    return await webview.executeJavaScript?.(script);
  } catch {
    return undefined;
  }
}

const NO_ANSWER = /CONNECTION_(?:REFUSED|RESET|TIMED_OUT|FAILED|CLOSED|ABORTED)|ADDRESS_UNREACHABLE|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|INTERNET_DISCONNECTED|NETWORK_CHANGED|TIMED_OUT|EMPTY_RESPONSE/;

/** Plain words for a page that could not be opened; the browser's own reason stands below them. */
function failureWords({ reason, url }: { reason: string; url: string }): { title: string; hint: string } {
  let host = url;
  let local = false;
  try {
    const at = new URL(url);
    host = at.host;
    local = isLocalHost(at.hostname);
  } catch {
    // The address stands as it is.
  }
  if (!NO_ANSWER.test(reason)) return { title: `${host} did not open`, hint: "The page was refused before it could be shown." };
  return {
    title: `${host} does not answer`,
    hint: local ? "Nothing runs at this address now." : "Check the address, or your connection.",
  };
}

/**
 * A rejected loadURL as a failure to show, or null when the load was only
 * aborted or superseded (ERR_ABORTED, -3: a redirect or a newer navigation).
 */
function loadRejection(error: unknown, url: string): { reason: string; url: string } | null {
  const fields = (error && typeof error === "object" ? error : {}) as { code?: unknown; errno?: unknown; message?: unknown; url?: unknown };
  const message = typeof fields.message === "string" ? fields.message : String(error);
  const code = typeof fields.code === "string" ? fields.code : /\b(ERR_[A-Z_]+)\b/.exec(message)?.[1] ?? null;
  if (code === "ERR_ABORTED" || fields.errno === -3 || /\(-3\)/.test(message)) return null;
  return { reason: code ?? message, url: typeof fields.url === "string" && fields.url ? fields.url : url };
}

/** The same address, written either way (`https://a.test` and `https://a.test/`). */
function sameAddress(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}
