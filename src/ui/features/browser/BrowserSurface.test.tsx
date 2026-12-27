// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createSurfaceStateStore } from "@/stores/workbench/engine/surfaceStateSlice";
import { requestBrowserUrlOpen } from "@/stores/workbench/browser";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { useSurfaceFrameHotkeys } from "@/ui/workbench/frame/useSurfaceFrameHotkeys";
import { PhoneDrawerContext } from "@/ui/workbench/layout/PhoneDrawerContext";
import { browserTabFromSource, type BrowserTab } from "@/ui/features/explorer/browserTabs";
import {
  buildSurfaceContractFromInstance,
  type SurfaceContract,
  type SurfaceInstanceStateContract,
} from "@/ui/workbench/contracts";
import {
  createDefaultLayout,
  createIdFactory,
  openSurface,
  type SurfaceInstance,
} from "@/ui/workbench/protocol";
import { BrowserSurface, browserPaneContribution } from "./BrowserSurfaceView";
import { BROWSER_SURFACE_ID } from "./browserSurface";
import {
  browserSurfaceState,
  readBrowserSurfaceState,
} from "./browserSurfaceState";

function createBrowserContract(
  surfaceId: string,
  params: Record<string, unknown>,
  layoutActions: Parameters<typeof buildSurfaceContractFromInstance>[0]["layoutActions"] = {},
): SurfaceContract {
  const store = createSurfaceStateStore();
  const surface: SurfaceInstance = {
    closePolicy: "close-region-if-last",
    id: surfaceId,
    kind: "browser",
    params,
    regionAffinity: "right",
    title: "Browser",
  };
  const layout = createDefaultLayout(createIdFactory());
  layout.surfaces = { [surfaceId]: surface };
  store.getState().reconcile(layout, () => browserSurfaceState);
  const instanceState: SurfaceInstanceStateContract = {
    get snapshot() {
      return store.getState().records[surfaceId]!.snapshot;
    },
    patch: (patch) => store.getState().patch(surfaceId, patch),
    reset: () => store.getState().reset(surfaceId),
  };
  return buildSurfaceContractFromInstance({
    active: true,
    instanceState,
    layoutActions,
    surface,
  });
}

function renderBrowser(
  params: Record<string, unknown> = {},
  surfaceId = "browser",
  layoutActions: Parameters<typeof buildSurfaceContractFromInstance>[0]["layoutActions"] = {},
) {
  const contract = createBrowserContract(surfaceId, params, layoutActions);
  return {
    contract,
    ...render(<BrowserSurface contract={contract} />),
  };
}

function tabUrl(tab: BrowserTab): string {
  return tab.source.url;
}

/** With little room the sites are a drawer; it stays while a row in it is closed. */
function showSites() {
  if (!document.querySelector('.list-pane[data-list="drawer"]')) fireEvent.click(screen.getByRole("button", { name: "Sites" }));
}

function siteRow(name: string | RegExp): HTMLElement {
  showSites();
  return within(screen.getByRole("region", { name: "Open sites" })).getByRole("button", { name });
}

const inFront = (name: string | RegExp) => siteRow(name).getAttribute("aria-current") === "true";

function openNewPage() {
  showSites();
  fireEvent.click(screen.getByRole("button", { name: "New" }));
}

/** The field one types in: of the new page, or of the bar, called with its key. */
function addressField(): HTMLInputElement {
  const there = screen.queryByRole("textbox", { name: /^(Where to\?|Address)$/ });
  if (!there) fireEvent.keyDown(screen.getByRole("region", { name: "Browser" }), { key: "l", ctrlKey: true });
  return (there ?? screen.getByRole("textbox", { name: "Address" })) as HTMLInputElement;
}

describe("BrowserSurface", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.lensElectron = {
      browserResolveGuest: vi.fn(async ({ binding }) => ({
        identity: `url:${binding.guest.source.url}`,
        partition: "persist:lens-browser:host-issued",
      })),
      browserDisposeGuest: vi.fn().mockResolvedValue(undefined),
    } as never;
  });

  afterEach(() => {
    cleanup();
    delete window.lensElectron;
    vi.unstubAllGlobals();
  });

  const barState = () => screen.getByRole("region", { name: "Browser" }).getAttribute("data-bar");

  it("remembers that the bar stays, also for a new page", () => {
    const tab = browserTabFromSource("https://one.example/");
    const params = { tabs: [tab], activeTabId: tab.id };
    const first = renderBrowser(params);
    expect(barState()).toBe("away");
    fireEvent.click(screen.getByRole("button", { name: "Keep the bar open" }));
    first.unmount();
    const second = renderBrowser(params);
    expect(barState()).toBe("stays");
    fireEvent.click(screen.getByRole("button", { name: "Keep the bar open" }));
    expect(barState()).not.toBe("stays");
    openNewPage();
    second.rerender(<BrowserSurface contract={second.contract} />);
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Where to?" }));
    expect(barState()).toBe("stays");
  });

  it("selects the whole address with Ctrl+L and lets go of it on Escape", () => {
    const tab = browserTabFromSource("https://one.example/");
    renderBrowser({ tabs: [tab], activeTabId: tab.id });
    const field = addressField();
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe(tab.source.url);
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, field.value.length]);
    fireEvent.change(field, { target: { value: "unsent.example" } });
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Address" })).toBeNull();
    expect(addressField().value).toBe(tab.source.url);
  });

  it("answers keys pressed in its own page, and ignores other guests", async () => {
    let address!: (id: number) => void;
    let walk!: (id: number, direction: "back" | "forward") => void;
    const off = vi.fn();
    window.lensElectron!.onBrowserAddressShortcut = callback => {
      address = callback;
      return off;
    };
    window.lensElectron!.onBrowserWalkShortcut = callback => {
      walk = callback;
      return off;
    };
    const tab = browserTabFromSource("https://one.example/");
    const view = renderBrowser({ tabs: [tab], activeTabId: tab.id });
    const page = { getWebContentsId: () => 7, goBack: vi.fn(), goForward: vi.fn() };
    Object.assign(await screen.findByTestId("browser-webview"), page);
    act(() => address(9));
    act(() => walk(9, "back"));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(page.goBack).not.toHaveBeenCalled();
    act(() => walk(7, "back"));
    act(() => walk(7, "forward"));
    expect(page.goBack).toHaveBeenCalledTimes(1);
    expect(page.goForward).toHaveBeenCalledTimes(1);
    expect(barState()).toBe("away");
    act(() => address(7));
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Address" }));
    view.unmount();
    expect(off).toHaveBeenCalledTimes(2);
  });

  it("renders one phone drawer address, copies the active URL and dismisses without closing pages", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const close = vi.fn();
    const tabs = ["https://docs.example/guide", "https://help.example/?q=one#two"].map(url => browserTabFromSource(url));
    const contract = createBrowserContract("browser", { tabs });
    const drawer = () => <PhoneDrawerContext.Provider value={close}>
      <BrowserSurface contract={contract} />
    </PhoneDrawerContext.Provider>;
    const view = render(drawer());
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getAllByRole("tablist")).toHaveLength(1);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.queryByText("Open in browser")).toBeNull();
    expect(screen.getByText("docs.example/guide")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "help.example" }));
    view.rerender(drawer());
    const frame = screen.getByTitle("Linked page");
    expect(frame.getAttribute("src")).toBe(tabs[1]!.source.url);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(window.lensElectron?.browserResolveGuest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Copy URL/ }));
    expect(writeText).toHaveBeenCalledWith(tabs[1]!.source.url);
    expect(await screen.findByText("URL copied")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "help.example" }));
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Web URL" }));
    expect(screen.getByTitle("Linked page")).toBe(frame);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close Browser drawer" }));
    expect(close).toHaveBeenCalledOnce();
    expect(readBrowserSurfaceState(contract.instanceState)).toMatchObject({ tabs, activeTabId: tabs[1]!.id });
  });

  it("keeps page actions in the phone overflow and only embeds HTTPS", async () => {
    const tabs = ["https://docs.example/", "http://localhost:3000/"].map(url => browserTabFromSource(url));
    const contract = createBrowserContract("browser", { tabs });
    const drawer = () => <PhoneDrawerContext.Provider value={vi.fn()}>
      <BrowserSurface contract={contract} />
    </PhoneDrawerContext.Provider>;
    const view = render(drawer());
    const openMenu = () => fireEvent.keyDown(screen.getByRole("button", { name: "Browser actions" }), { key: "Enter" });
    const frame = screen.getByTitle("Linked page");
    openMenu();
    const external = await screen.findByRole("menuitem", { name: "Open in browser" });
    expect(external.getAttribute("href")).toBe(tabs[0]!.source.url);
    expect(external.getAttribute("rel")).toBe("noopener noreferrer");
    fireEvent.click(screen.getByRole("menuitem", { name: "Reload" }));
    expect(screen.getByTitle("Linked page")).not.toBe(frame);
    fireEvent.click(screen.getByRole("tab", { name: "localhost:3000" }));
    view.rerender(drawer());
    expect(screen.queryByTitle("Linked page")).toBeNull();
    openMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Close tab" }));
    view.rerender(drawer());
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    openMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "New tab" }));
    view.rerender(drawer());
    expect(screen.getByRole("textbox", { name: "Web URL" })).toBeTruthy();
    expect(screen.queryByTitle("Linked page")).toBeNull();
  });

  it("keeps the phone preview mounted when the drawer becomes a page", () => {
    document.documentElement.dataset.lensMobile = "1";
    try {
      const contract = createBrowserContract("browser", { tabs: [browserTabFromSource("https://docs.example/")] });
      const surface = (close: (() => void) | null) => <PhoneDrawerContext.Provider value={close}>
        <BrowserSurface contract={contract} />
      </PhoneDrawerContext.Provider>;
      const view = render(surface(vi.fn()));
      const frame = screen.getByTitle("Linked page");
      expect(view.container.querySelectorAll('[data-phone-drawer-header="browser"]')).toHaveLength(1);
      view.rerender(surface(null));
      expect(screen.getByTitle("Linked page")).toBe(frame);
      expect(screen.getByRole("textbox", { name: "Web URL" })).toBeTruthy();
      expect(screen.getByRole("link", { name: "Open in browser" })).toBeTruthy();
    } finally {
      delete document.documentElement.dataset.lensMobile;
    }
  });

  it("registers as a native right-rail browser pane contribution", () => {
    expect(browserPaneContribution).toMatchObject({
      cardinality: 1,
      id: BROWSER_SURFACE_ID,
      instanceState: browserSurfaceState,
      kind: "native",
      defaultPane: {
        slot: "right",
        chrome: "inspector",
        kind: "browser",
      },
    });
  });

  it("starts with one field and nothing it does not know", () => {
    renderBrowser();
    expect(screen.getByRole("heading", { name: "Where to?" })).toBeTruthy();
    expect(screen.getAllByRole("textbox")).toEqual([screen.getByRole("textbox", { name: "Where to?" })]);
    expect(screen.queryByText("On this computer")).toBeNull();
    expect(screen.queryByText(/Last visited/)).toBeNull();
  });

  it("has one address field, on the start page and in the phone drawer header", () => {
    const { container, contract, rerender } = renderBrowser();
    expect(container.querySelector(".browser-start-page input")).toBe(screen.getByRole("textbox"));
    rerender(<PhoneDrawerContext.Provider value={vi.fn()}>
      <BrowserSurface contract={contract} />
    </PhoneDrawerContext.Provider>);
    expect(container.querySelector("[data-phone-drawer-header] input")).toBe(screen.getByRole("textbox"));
    expect(container.querySelector(".browser-content input")).toBeNull();
  });

  it("survives a guest that is not ready during refresh and detached on close", async () => {
    const tab = browserTabFromSource("https://one.example/");
    const view = renderBrowser({ tabs: [tab], activeTabId: tab.id });
    const guest = await screen.findByTestId("browser-webview");
    const execute = vi.fn(() => { throw new Error("WebView must be attached"); });
    Object.assign(guest, { executeJavaScript: execute });
    fireEvent.focusOut(guest);
    expect(execute).toHaveBeenCalledTimes(1);
    view.unmount();
    execute.mockClear();
    await act(async () => {});
    expect(execute).not.toHaveBeenCalled();
  });

  it("closes individual pages and drafts without closing the Browser pane", () => {
    const tabs = ["one", "two"].map(host => browserTabFromSource(`https://${host}.example/`));
    const view = renderBrowser({ tabs, activeTabId: tabs[1]!.id });
    const click = (name: string) => {
      showSites();
      fireEvent.click(screen.getByRole("button", { name }));
      view.rerender(<BrowserSurface contract={view.contract} />);
    };
    click(`Close ${tabs[0]!.title}`);
    expect(readBrowserSurfaceState(view.contract.instanceState).activeTabId).toBe(tabs[1]!.id);
    click("New");
    expect(screen.getByText("Where to?")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Where to?" }), { key: "Escape" });
    view.rerender(<BrowserSurface contract={view.contract} />);
    expect(screen.queryByText("Where to?")).toBeNull();
    click(`Close ${tabs[1]!.title}`);
    expect(screen.getByText("Where to?")).toBeTruthy();
    expect(readBrowserSurfaceState(view.contract.instanceState).tabs).toEqual([]);
  });

  it.each(["website", "draft"])("closes a background website while preserving the selected %s", async (selected) => {
    const tabs = ["one", "two", "three"].map(host => browserTabFromSource(`https://${host}.example/`));
    const view = renderBrowser({ tabs, activeTabId: tabs[1]!.id });
    const guests = await screen.findAllByTestId("browser-webview");
    if (selected === "draft") {
      openNewPage();
      view.rerender(<BrowserSurface contract={view.contract} />);
    }
    const inactive = siteRow(tabs[2]!.title);
    inactive.focus();
    fireEvent.keyDown(inactive, { key: "w", ctrlKey: true });
    view.rerender(<BrowserSurface contract={view.contract} />);
    expect(readBrowserSurfaceState(view.contract.instanceState)).toMatchObject({
      tabs: [tabs[0], tabs[1]], activeTabId: tabs[1]!.id, draftOpen: selected === "draft",
    });
    if (selected === "draft") expect(screen.getByText("Where to?")).toBeTruthy();
    else expect(inFront(tabs[1]!.title)).toBe(true);
    expect(screen.getAllByTestId("browser-webview")).toEqual(guests.slice(0, 2));
  });

  it("keeps a held website-tab Close from closing the Browser pane after focus falls to the body", async () => {
    const ids = createIdFactory();
    const opened = openSurface(createDefaultLayout(ids), { kind: "browser", title: "Browser", regionAffinity: "right", placement: "tab" }, ids);
    const tabs = ["one", "two"].map(host => browserTabFromSource(`https://${host}.example/`));
    const contract = createBrowserContract(opened.surfaceId, { tabs, activeTabId: tabs[0].id });
    let layout!: ReturnType<typeof useLayoutPort>;
    function Workbench() {
      layout = useLayoutPort();
      useSurfaceFrameHotkeys(layout);
      return layout.state.surfaces[opened.surfaceId] ? <BrowserSurface contract={contract} /> : null;
    }
    const runtime = createTestRuntime();
    const shell = () => (
      <LensRuntimeProvider runtime={runtime}>
        <WorkbenchEngineProvider>
          <LayoutStoreProvider ephemeral initialLayout={opened.state}><Workbench /></LayoutStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>
    );
    const view = render(shell());
    const [survivingGuest] = await screen.findAllByTestId("browser-webview");
    expect(layout.state.activeSurfaceId).toBe(opened.surfaceId);
    const key = { key: "w", code: "KeyW", ctrlKey: true };
    siteRow(tabs[1].title).focus();
    fireEvent.keyDown(document.activeElement!, key);
    view.rerender(shell());
    expect(document.activeElement).toBe(document.body);
    expect(readBrowserSurfaceState(contract.instanceState).tabs).toEqual([tabs[0]]);
    expect(screen.getByTestId("browser-webview")).toBe(survivingGuest);

    fireEvent.keyDown(document.activeElement!, { ...key, repeat: true });
    expect(layout.state.surfaces[opened.surfaceId]).toBeDefined();
    expect(screen.getByTestId("browser-webview")).toBe(survivingGuest);

    fireEvent.keyUp(document.activeElement!, key);
    siteRow(tabs[0].title).focus();
    fireEvent.keyDown(document.activeElement!, key);
    view.rerender(shell());
    expect(readBrowserSurfaceState(contract.instanceState).tabs).toEqual([]);
    expect(layout.state.surfaces[opened.surfaceId]).toBeDefined();
    expect(screen.getByText("Where to?")).toBeTruthy();
  });

  it.each(["website", "draft"])("closes the selected %s from the New button", async (selected) => {
    const tabs = ["one", "two", "three"].map(host => browserTabFromSource(`https://${host}.example/`));
    const view = renderBrowser({ tabs, activeTabId: tabs[1].id });
    const guests = await screen.findAllByTestId("browser-webview");
    if (selected === "draft") {
      openNewPage();
      view.rerender(<BrowserSurface contract={view.contract} />);
    }
    showSites();
    const add = screen.getByRole("button", { name: "New" });
    add.focus();
    fireEvent.keyDown(add, { key: "w", ctrlKey: true });
    view.rerender(<BrowserSurface contract={view.contract} />);

    const expectedTab = selected === "draft" ? tabs[1] : tabs[2];
    const expectedGuest = selected === "draft" ? guests[1] : guests[2];
    expect(readBrowserSurfaceState(view.contract.instanceState)).toMatchObject({
      tabs: selected === "draft" ? tabs : [tabs[0], tabs[2]],
      activeTabId: expectedTab.id,
      draftOpen: false,
    });
    expect(inFront(expectedTab.title)).toBe(true);
    expect(screen.getAllByTestId("browser-webview").filter(guest => guest.getAttribute("aria-hidden") === "false"))
      .toEqual([expectedGuest]);
  });

  it("keeps website tabs and activation added to the instance after the last render", async () => {
    const tabs = ["one", "two", "three"].map(host => browserTabFromSource(`https://${host}.example/`));
    const view = renderBrowser({ tabs: tabs.slice(0, 2), activeTabId: tabs[0].id });
    await screen.findAllByTestId("browser-webview");
    view.contract.instanceState.patch({ tabs, activeTabId: tabs[2].id });
    fireEvent.keyDown(siteRow(tabs[1].title), { key: "w", ctrlKey: true });
    expect(readBrowserSurfaceState(view.contract.instanceState)).toMatchObject({
      tabs: [tabs[0], tabs[2]], activeTabId: tabs[2].id,
    });
  });

  it("opens a focused blank tab without replacing or remounting the current website", async () => {
    const original = browserTabFromSource("https://example.com/");
    const view = renderBrowser({ tabs: [original], activeTabId: original.id });
    const firstGuest = await screen.findByTestId("browser-webview");

    openNewPage();
    view.rerender(<BrowserSurface contract={view.contract} />);

    const input = addressField();
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(screen.getByText("Where to?")).toBeTruthy();
    expect(screen.getByTestId("browser-webview")).toBe(firstGuest);
    expect(firstGuest.getAttribute("aria-hidden")).toBe("true");
    expect(window.lensElectron!.browserResolveGuest).toHaveBeenCalledTimes(1);

    fireEvent.change(input, { target: { value: "docs.example.com" } });
    fireEvent.submit(input.closest("form")!);
    view.rerender(<BrowserSurface contract={view.contract} />);

    await waitFor(() => expect(screen.getAllByTestId("browser-webview")).toHaveLength(2));
    expect(screen.getAllByTestId("browser-webview")[0]).toBe(firstGuest);
    expect(readBrowserSurfaceState(view.contract.instanceState).tabs.map(tabUrl)).toEqual([
      "https://example.com/", "https://docs.example.com/",
    ]);
    expect(screen.queryByText("Where to?")).toBeNull();
    fireEvent.click(siteRow("example.com"));
    view.rerender(<BrowserSurface contract={view.contract} />);
    expect(firstGuest.getAttribute("aria-hidden")).toBe("false");
  });

  it("retains a blank tab across remount and rejects unsafe URLs without making a guest", () => {
    const contract = createBrowserContract("browser-new-tab", {});
    const view = render(<BrowserSurface contract={contract} />);
    openNewPage();
    view.unmount();
    render(<BrowserSurface contract={contract} />);

    expect(screen.getByText("Where to?")).toBeTruthy();
    const input = addressField();
    fireEvent.change(input, { target: { value: "file:///tmp/private.html" } });
    fireEvent.submit(input.closest("form")!);
    expect(screen.getByText("Only http and https addresses open here.")).toBeTruthy();
    expect(screen.queryByTestId("browser-webview")).toBeNull();
    expect(window.lensElectron!.browserResolveGuest).not.toHaveBeenCalled();
  });

  it("does not let a background page update steal the new tab or a different selected website", async () => {
    const first = browserTabFromSource("https://example.com/");
    const second = browserTabFromSource("https://docs.example.com/");
    const view = renderBrowser({ tabs: [first, second], activeTabId: second.id });
    const guests = await screen.findAllByTestId("browser-webview");
    const guest = guests[0] as HTMLElement & { getURL: () => string; getTitle: () => string };
    guest.getURL = () => first.source.url;
    guest.getTitle = () => "Updated page title";
    fireEvent(guest, new Event("page-title-updated"));
    view.rerender(<BrowserSurface contract={view.contract} />);
    expect(inFront(second.title)).toBe(true);

    openNewPage();
    view.rerender(<BrowserSurface contract={view.contract} />);
    fireEvent(guest, new Event("page-title-updated"));
    view.rerender(<BrowserSurface contract={view.contract} />);
    expect(screen.getByText("Where to?")).toBeTruthy();
    expect((addressField()).value).toBe("");
    expect(screen.getAllByTestId("browser-webview")[0]).toBe(guest);
  });

  it.each(["did-navigate", "did-navigate-in-page"])(
    "keeps the draft selected when a background page changes URL via %s",
    async (eventName) => {
      const first = browserTabFromSource("https://example.com/");
      const second = browserTabFromSource("https://docs.example.com/");
      const view = renderBrowser({ tabs: [first, second], activeTabId: second.id });
      const [guest] = await screen.findAllByTestId("browser-webview") as Array<HTMLElement & {
        getURL: () => string; getTitle: () => string;
      }>;
      openNewPage();
      view.rerender(<BrowserSurface contract={view.contract} />);
      guest!.getURL = () => "https://example.com/redirected";
      guest!.getTitle = () => "Redirected";
      fireEvent(guest!, new Event(eventName));
      view.rerender(<BrowserSurface contract={view.contract} />);

      expect(screen.getByText("Where to?")).toBeTruthy();
      expect(readBrowserSurfaceState(view.contract.instanceState)).toMatchObject({
        activeTabId: second.id,
        draftOpen: true,
      });
      expect(readBrowserSurfaceState(view.contract.instanceState).tabs.map(tabUrl)).toEqual([
        "https://example.com/redirected", second.source.url,
      ]);
      await waitFor(() => expect(screen.getAllByTestId("browser-webview")).toHaveLength(2));
      expect(screen.getAllByTestId("browser-webview").every((node) => node.getAttribute("aria-hidden") === "true")).toBe(true);
    },
  );

  it("restores browser tabs for the same surface id after remount", async () => {
    const contract = createBrowserContract("browser-right", {});
    const first = render(<BrowserSurface contract={contract} />);
    const input = addressField();
    fireEvent.change(input, { target: { value: "https://example.com" } });
    fireEvent.submit(input.closest("form")!);
    first.unmount();

    render(<BrowserSurface contract={contract} />);

    expect((await screen.findByTestId("browser-webview")).getAttribute("src")).toBe(
      "https://example.com/",
    );
  });

  it("keeps browser state independent across regions", () => {
    const right = createBrowserContract("browser-right", {});
    const main = createBrowserContract("browser-main", {});
    right.instanceState.patch({
      activeTabId: "url:https://right.example/",
      tabs: [browserTabFromSource("https://right.example/")],
    });
    main.instanceState.patch({
      activeTabId: "url:https://main.example/",
      tabs: [browserTabFromSource("https://main.example/")],
    });

    expect(readBrowserSurfaceState(right.instanceState).tabs.map(tabUrl)).toEqual([
      "https://right.example/",
    ]);
    expect(readBrowserSurfaceState(main.instanceState).tabs.map(tabUrl)).toEqual([
      "https://main.example/",
    ]);
  });

  it("opens a typed address as one site of the list", async () => {
    const view = renderBrowser();

    const urlInput = addressField();
    fireEvent.change(urlInput, { target: { value: "example.com" } });
    fireEvent.submit(urlInput.closest("form")!);
    view.rerender(<BrowserSurface contract={view.contract} />);

    expect(screen.queryByRole("tablist")).toBeNull();
    expect(siteRow("example.com")).toBeTruthy();
    expect((await screen.findByTestId("browser-webview")).getAttribute("src")).toBe("https://example.com/");
    expect(screen.queryByText("https://example.com/")).toBeNull();
  });

  it("resolves webviews through the main BrowserGuestHost and disposes by identity", async () => {
    const browserResolveGuest = vi.fn().mockResolvedValue({
      identity: "url:https://example.com/",
      partition: "persist:lens-browser:host-issued",
    });
    const browserDisposeGuest = vi.fn().mockResolvedValue(undefined);
    window.lensElectron = {
      browserResolveGuest,
      browserDisposeGuest,
    } as never;

    const params = {
      tabs: [browserTabFromSource("https://example.com/")],
      activeTabId: "url:https://example.com/",
    };
    const contract = createBrowserContract("browser-pane", params);
    const { unmount } = render(<BrowserSurface contract={contract} />);

    await waitFor(() =>
      expect(screen.getByTestId("browser-webview").getAttribute("partition")).toBe(
        "persist:lens-browser:host-issued",
      ),
    );
    expect(browserResolveGuest).toHaveBeenCalledWith({
      surfaceId: "browser-pane:url:https://example.com/",
      binding: {
        guest: {
          source: { kind: "url", url: "https://example.com/" },
          allowlistScope: "browser:url",
          agentDrivable: true,
        },
      },
    });

    unmount();

    expect(browserDisposeGuest).toHaveBeenCalledWith({
      identity: "url:https://example.com/",
      surfaceId: "browser-pane:url:https://example.com/",
    });

    const replacement = render(<BrowserSurface contract={contract} />);
    await waitFor(() =>
      expect(screen.getByTestId("browser-webview").getAttribute("partition")).toBe(
        "persist:lens-browser:host-issued",
      ),
    );
    expect(browserResolveGuest).toHaveBeenCalledTimes(2);
    replacement.unmount();
    expect(browserDisposeGuest).toHaveBeenCalledTimes(2);
  });

  it("does not attach a webview until the host has issued its partition", async () => {
    let resolve!: (handle: { identity: string; partition: string }) => void;
    window.lensElectron!.browserResolveGuest = vi.fn(() => new Promise<{ identity: string; partition: string }>((done) => { resolve = done; }));
    renderBrowser({ tabs: [browserTabFromSource("https://example.com/")] });

    expect(screen.queryByTestId("browser-webview")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Opening browser");
    await act(async () => resolve({ identity: "url:https://example.com/", partition: "persist:lens-browser:authorized" }));

    const webview = screen.getByTestId("browser-webview");
    expect(webview.getAttribute("partition")).toBe("persist:lens-browser:authorized");
    expect(webview.getAttribute("src")).toBe("https://example.com/");
    expect(window.lensBrowserWebviews?.["browser:url:https://example.com/"]).toBe(webview);
  });

  it("reports an unavailable desktop bridge instead of mounting an unbound guest", () => {
    delete window.lensElectron;
    renderBrowser({ tabs: [browserTabFromSource("https://example.com/")] });

    expect(screen.queryByTestId("browser-webview")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("desktop browser connection is unavailable");
  });

  it("surfaces a rejected host request and allows a fresh retry", async () => {
    const resolve = vi.fn().mockRejectedValueOnce(new Error("Guest refused"))
      .mockResolvedValue({ identity: "url:https://example.com/", partition: "persist:lens-browser:authorized" });
    window.lensElectron!.browserResolveGuest = resolve;
    renderBrowser({ tabs: [browserTabFromSource("https://example.com/")] });

    expect((await screen.findByRole("alert")).textContent).toContain("Guest refused");
    expect(screen.queryByTestId("browser-webview")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry browser" }));
    expect((await screen.findByTestId("browser-webview")).getAttribute("partition")).toBe("persist:lens-browser:authorized");
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("does not reacquire or release the host binding for a page-title update", async () => {
    const tab = browserTabFromSource("https://example.com/");
    const view = renderBrowser({ tabs: [tab] });
    const resolve = window.lensElectron!.browserResolveGuest;
    const dispose = window.lensElectron!.browserDisposeGuest;
    const webview = await screen.findByTestId("browser-webview");

    view.contract.instanceState.patch({ tabs: [{ ...tab, title: "Page title" }] });
    view.rerender(<BrowserSurface contract={view.contract} />);
    await act(async () => {});
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(dispose).not.toHaveBeenCalled();
    expect(screen.getByTestId("browser-webview")).toBe(webview);
    view.unmount();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("releases a delayed host handle exactly once if the surface closes first", async () => {
    let resolve!: (handle: { identity: string; partition: string }) => void;
    window.lensElectron!.browserResolveGuest = vi.fn(() => new Promise<{ identity: string; partition: string }>((done) => { resolve = done; }));
    const dispose = window.lensElectron!.browserDisposeGuest;
    const view = renderBrowser({ tabs: [browserTabFromSource("https://example.com/")] });
    view.unmount();
    await act(async () => resolve({ identity: "url:https://example.com/", partition: "persist:lens-browser:authorized" }));

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledWith({ identity: "url:https://example.com/", surfaceId: "browser:url:https://example.com/" });
    expect(screen.queryByTestId("browser-webview")).toBeNull();
  });

  it("rejects explicit non-http URL schemes instead of coercing them", () => {
    renderBrowser();

    const urlInput = addressField();
    fireEvent.change(urlInput, { target: { value: "file:///tmp/index.html" } });
    fireEvent.submit(urlInput.closest("form")!);

    expect(screen.getByText("Only http and https addresses open here.")).toBeTruthy();
    expect(screen.queryByTestId("browser-webview")).toBeNull();
  });

  it("submitting the address bar navigates the active webview tab", async () => {
    const view = renderBrowser({
      tabs: [browserTabFromSource("https://example.com/")],
      activeTabId: "url:https://example.com/",
    });

    const urlInput = addressField();
    fireEvent.change(urlInput, { target: { value: "docs.example.com" } });
    fireEvent.submit(urlInput.closest("form")!);
    view.rerender(<BrowserSurface contract={view.contract} />);

    await waitFor(() => {
      expect(screen.getByTestId("browser-webview").getAttribute("src")).toBe(
        "https://docs.example.com/",
      );
    });
    expect(siteRow("docs.example.com")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "example.com" })).toBeNull();
  });

  it("opens a requested URL in another tab without replacing the current guest", async () => {
    const original = browserTabFromSource("https://example.com/");
    const view = renderBrowser({ tabs: [original], activeTabId: original.id });
    const originalGuest = await screen.findByTestId("browser-webview");

    act(() => requestBrowserUrlOpen("https://docs.example.com/"));
    view.rerender(<BrowserSurface contract={view.contract} />);

    await waitFor(() => expect(screen.getAllByTestId("browser-webview")).toHaveLength(2));
    expect(screen.getAllByTestId("browser-webview")[0]).toBe(originalGuest);
    expect(readBrowserSurfaceState(view.contract.instanceState).tabs.map(tabUrl)).toEqual([
      original.source.url, "https://docs.example.com/",
    ]);
    expect(inFront("docs.example.com")).toBe(true);

    // A repeated request focuses the original tab, without losing the other one.
    act(() => requestBrowserUrlOpen(original.source.url));
    view.rerender(<BrowserSurface contract={view.contract} />);
    expect(readBrowserSurfaceState(view.contract.instanceState).tabs).toHaveLength(2);
    expect(inFront(original.title)).toBe(true);
    expect(screen.getAllByTestId("browser-webview")[0]).toBe(originalGuest);
    expect(window.lensElectron!.browserDisposeGuest).not.toHaveBeenCalled();
  });

  it("focuses an already open requested URL without replacing another tab", async () => {
    const first = browserTabFromSource("https://example.com/");
    const second = browserTabFromSource("https://docs.example.com/");
    const view = renderBrowser({ tabs: [first, second], activeTabId: second.id });
    const guests = await screen.findAllByTestId("browser-webview");

    act(() => requestBrowserUrlOpen(first.source.url));
    view.rerender(<BrowserSurface contract={view.contract} />);

    expect(readBrowserSurfaceState(view.contract.instanceState).tabs).toEqual([first, second]);
    expect(readBrowserSurfaceState(view.contract.instanceState).activeTabId).toBe(first.id);
    expect(screen.getAllByTestId("browser-webview")).toEqual(guests);
  });

  it("normalizes a requested URL and leaves the blank draft for its existing tab", async () => {
    const existing = browserTabFromSource("https://example.com/");
    const view = renderBrowser({ tabs: [existing] });
    view.contract.instanceState.patch({ draftOpen: true });
    view.rerender(<BrowserSurface contract={view.contract} />);
    await screen.findByTestId("browser-webview");

    act(() => requestBrowserUrlOpen("https://EXAMPLE.com:443"));
    view.rerender(<BrowserSurface contract={view.contract} />);

    expect(readBrowserSurfaceState(view.contract.instanceState)).toEqual({
      tabs: [existing], activeTabId: existing.id, draftOpen: false,
    });
    expect(window.lensElectron!.browserDisposeGuest).not.toHaveBeenCalled();
  });

  it("handles a pre-mount request once without reselecting it on remount", async () => {
    requestBrowserUrlOpen("https://docs.example.com/");
    const original = browserTabFromSource("https://example.com/");
    const view = renderBrowser({ tabs: [original] });
    view.rerender(<BrowserSurface contract={view.contract} />);
    await waitFor(() => expect(screen.getAllByTestId("browser-webview")).toHaveLength(2));

    act(() => view.contract.instanceState.patch({ activeTabId: original.id }));
    view.unmount();
    render(<BrowserSurface contract={view.contract} />);

    expect(readBrowserSurfaceState(view.contract.instanceState).activeTabId).toBe(original.id);
    expect(readBrowserSurfaceState(view.contract.instanceState).tabs).toHaveLength(2);
  });

  it("syncs in-page webview navigation back to the shared address bar", async () => {
    const updateSurfaceParams = vi.fn();
    const initialParams = {
      tabs: [browserTabFromSource("https://example.com/")],
      activeTabId: "url:https://example.com/",
    };
    const view = renderBrowser(initialParams, "browser", {
      updateSurfaceParams,
    });

    const webview = await screen.findByTestId("browser-webview") as HTMLElement & {
      getTitle: () => string;
      getURL: () => string;
    };
    webview.getURL = () => "https://example.com/docs";
    webview.getTitle = () => "Docs";
    fireEvent(webview, new Event("did-navigate-in-page"));
    view.rerender(<BrowserSurface contract={view.contract} />);

    await waitFor(() => {
      expect((addressField()).value).toBe(
        "https://example.com/docs",
      );
    });
    expect(siteRow("Docs")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "example.com" })).toBeNull();
    // The tab keeps its identity, so its webview (history, session) stays.
    expect(view.contract.instanceState.snapshot).toEqual({
      tabs: [
        {
          id: "url:https://example.com/",
          title: "Docs",
          contentType: "url",
          source: { kind: "url", url: "https://example.com/docs" },
          mode: "preview",
          dirty: false,
          capabilities: {
            editable: false,
            annotatable: false,
            agentDrivable: true,
          },
        },
      ],
      activeTabId: "url:https://example.com/",
      draftOpen: false,
    });
    expect(view.contract.params).toEqual(initialParams);
    expect(updateSurfaceParams).not.toHaveBeenCalled();
  });

  it.each(["did-navigate", "did-navigate-in-page"])(
    "a navigation inside the page (%s) keeps its webview, its guest and its src",
    async (eventName) => {
      const tab = browserTabFromSource("http://erp.localhost/login");
      const view = renderBrowser({ tabs: [tab], activeTabId: tab.id });
      const webview = await screen.findByTestId("browser-webview") as HTMLElement & {
        getTitle: () => string;
        getURL: () => string;
      };
      for (const [url, title] of [["http://erp.localhost/dashboard", "Dashboard"], ["http://erp.localhost/orders?page=2", "Orders"]]) {
        webview.getURL = () => url!;
        webview.getTitle = () => title!;
        fireEvent(webview, new Event(eventName));
        view.rerender(<BrowserSurface contract={view.contract} />);
        await act(async () => {});
      }
      expect(screen.getByTestId("browser-webview")).toBe(webview);
      expect(webview.getAttribute("src")).toBe("http://erp.localhost/login");
      expect(window.lensElectron!.browserResolveGuest).toHaveBeenCalledTimes(1);
      expect(window.lensElectron!.browserDisposeGuest).not.toHaveBeenCalled();
      expect(readBrowserSurfaceState(view.contract.instanceState)).toMatchObject({
        activeTabId: tab.id,
        tabs: [{ id: tab.id, title: "Orders", source: { url: "http://erp.localhost/orders?page=2" } }],
      });
      // A remount (pane split, surface move) reopens the page it was on.
      view.unmount();
      render(<BrowserSurface contract={view.contract} />);
      expect((await screen.findByTestId("browser-webview")).getAttribute("src")).toBe("http://erp.localhost/orders?page=2");
    },
  );

  it("offers the site that led to Google's sign-in in the person's own browser, and the way back", async () => {
    const openExternal = vi.fn(async () => ({ ok: true }));
    Object.assign(window.lensElectron!, { openExternal });
    const tab = browserTabFromSource("https://shop.example/login");
    const view = renderBrowser({ tabs: [tab], activeTabId: tab.id });
    const webview = await screen.findByTestId("browser-webview") as HTMLElement & { getTitle: () => string; getURL: () => string };
    const goBack = vi.fn();
    Object.assign(webview, { goBack, canGoBack: () => true });
    const follow = (url: string) => {
      webview.getURL = () => url;
      webview.getTitle = () => "";
      fireEvent(webview, new Event("did-navigate"));
      view.rerender(<BrowserSurface contract={view.contract} />);
    };
    expect(screen.queryByRole("button", { name: "Open in your browser" })).toBeNull();
    follow("https://accounts.google.com/v3/signin/identifier?state=private");
    expect(screen.getByRole("heading", { name: "Sign in with Google in your own browser" })).toBeTruthy();
    expect(screen.getByText("You will be signed in to shop.example there, not in this pane.")).toBeTruthy();
    expect(openExternal).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open in your browser" }));
    expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://shop.example/login");
    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    expect(goBack).toHaveBeenCalledOnce();
    follow("https://shop.example/login");
    expect(screen.queryByRole("button", { name: "Open in your browser" })).toBeNull();
    // Only Google's own address, not one that looks like it.
    follow("https://accounts.google.com.example/");
    expect(screen.queryByRole("button", { name: "Open in your browser" })).toBeNull();
  });

  it("a followed redirect into another scope keeps the guest and its history, both ways; Back acts on it", async () => {
    const tab = browserTabFromSource("http://127.0.0.1:18431/start");
    expect(tab.contentType).toBe("live");
    const view = renderBrowser({ tabs: [tab], activeTabId: tab.id });
    const webview = await screen.findByTestId("browser-webview") as HTMLElement & {
      getTitle: () => string; getURL: () => string; goBack: () => void;
    };
    Object.assign(webview, { goBack: vi.fn(), canGoBack: () => true });
    expect((screen.getByRole("button", { name: "Back" }) as HTMLButtonElement).disabled).toBe(true);
    const follow = async (url: string) => {
      webview.getURL = () => url;
      webview.getTitle = () => "";
      fireEvent(webview, new Event("did-navigate"));
      view.rerender(<BrowserSurface contract={view.contract} />);
      await act(async () => {});
    };
    await follow("http://board.localhost:18431/dest");
    await follow("http://127.0.0.1:18431/start");
    await follow("http://board.localhost:18431/dest");
    expect(screen.getByTestId("browser-webview")).toBe(webview);
    expect(webview.getAttribute("src")).toBe("http://127.0.0.1:18431/start");
    // One binding, with the opening page's scope, never the destination's.
    expect(window.lensElectron!.browserResolveGuest).toHaveBeenCalledTimes(1);
    expect(window.lensElectron!.browserDisposeGuest).not.toHaveBeenCalled();
    expect((window.lensElectron!.browserResolveGuest as ReturnType<typeof vi.fn>).mock.calls[0]![0].binding.guest).toMatchObject({
      source: { url: "http://127.0.0.1:18431/start" }, allowlistScope: "browser:live",
    });
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(webview.goBack).toHaveBeenCalledTimes(1);

    // Reopening (a remount) opens the destination directly, in its own scope.
    view.unmount();
    render(<BrowserSurface contract={view.contract} />);
    await screen.findByTestId("browser-webview");
    expect((window.lensElectron!.browserResolveGuest as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0].binding.guest).toMatchObject({
      source: { url: "http://board.localhost:18431/dest" }, allowlistScope: "browser:url",
    });
  });

  it("a typed same-site address owns its load: an aborted one is quiet, a failure keeps its reason and retries that address", async () => {
    const tab = browserTabFromSource("https://example.com/");
    const view = renderBrowser({ tabs: [tab], activeTabId: tab.id });
    const webview = await screen.findByTestId("browser-webview") as HTMLElement & { loadURL: (url: string) => Promise<void> };
    const rejection = (code: string, errno: number, url: string) =>
      Object.assign(new Error(`${code} (${errno}) loading '${url}'`), { code, errno, url });
    const type = (value: string) => {
      const input = addressField();
      fireEvent.change(input, { target: { value } });
      fireEvent.submit(input.closest("form")!);
      view.rerender(<BrowserSurface contract={view.contract} />);
    };

    webview.loadURL = vi.fn(() => Promise.reject(rejection("ERR_ABORTED", -3, "https://example.com/next")));
    type("https://example.com/next");
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();

    webview.loadURL = vi.fn(() => Promise.reject(rejection("ERR_EMPTY_RESPONSE", -324, "https://example.com/fail")));
    type("https://example.com/fail");
    await act(async () => {});
    expect(screen.getByRole("alert").textContent).toContain("ERR_EMPTY_RESPONSE");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await act(async () => {});
    expect(webview.loadURL).toHaveBeenLastCalledWith("https://example.com/fail");
    expect(webview.loadURL).toHaveBeenCalledTimes(2);
  });

  describe("stale failures stay hidden; current ones show (main-frame in-page navigation, did-fail-load, redirects)", () => {
    async function mounted() {
      const tab = browserTabFromSource("https://example.com/");
      const view = renderBrowser({ tabs: [tab], activeTabId: tab.id });
      const webview = await screen.findByTestId("browser-webview") as HTMLElement & {
        loadURL: (url: string) => Promise<void>; getURL: () => string; getTitle: () => string;
      };
      webview.getTitle = () => "";
      return { view, webview };
    }
    const fire = (webview: HTMLElement, type: string, props: Record<string, unknown> = {}) =>
      act(() => {
        fireEvent(webview, Object.assign(new Event(type), props));
      });

    it("a main-frame pushState retires a pending typed load", async () => {
      const { view, webview } = await mounted();
      let rejectA!: (reason: Error) => void;
      webview.loadURL = vi.fn(() => new Promise<void>((_, reject) => { rejectA = reject; }));
      const input = addressField();
      fireEvent.change(input, { target: { value: "https://example.com/A" } });
      fireEvent.submit(input.closest("form")!);
      webview.getURL = () => "https://example.com/B";
      fire(webview, "did-navigate-in-page", { url: "https://example.com/B", isMainFrame: true });
      view.rerender(<BrowserSurface contract={view.contract} />);
      await act(async () => { rejectA(Object.assign(new Error("ERR_EMPTY_RESPONSE (-324)"), { code: "ERR_EMPTY_RESPONSE", errno: -324 })); });
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("did-fail-load for A after B started or committed is stale", async () => {
      const { webview } = await mounted();
      fire(webview, "did-start-navigation", { url: "https://example.com/A", isMainFrame: true, isInPlace: false });
      fire(webview, "did-start-navigation", { url: "https://example.com/B", isMainFrame: true, isInPlace: false });
      webview.getURL = () => "https://example.com/B";
      fire(webview, "did-navigate", { url: "https://example.com/B" });
      fire(webview, "did-fail-load", { errorCode: -102, errorDescription: "ERR_CONNECTION_REFUSED", validatedURL: "https://example.com/A", isMainFrame: true });
      expect(screen.queryByRole("alert")).toBeNull();
    });

    const typeAddress = (url: string) => {
      const input = addressField();
      fireEvent.change(input, { target: { value: url } });
      fireEvent.submit(input.closest("form")!);
    };
    const rejection = (code: string, errno: number, url: string) =>
      Object.assign(new Error(`${code} (${errno}) loading '${url}'`), { code, errno, url });

    it("a guest navigation that STARTS (before it commits) retires a pending owned load; its own start does not", async () => {
      const { webview } = await mounted();
      let rejectA!: (reason: Error) => void;
      webview.loadURL = vi.fn(() => new Promise<void>((_, reject) => { rejectA = reject; }));
      typeAddress("https://example.com/A");
      fire(webview, "did-start-navigation", { url: "https://example.com/A", isMainFrame: true, isInPlace: false });
      fire(webview, "did-start-navigation", { url: "https://example.com/B", isMainFrame: true, isInPlace: false });
      await act(async () => { rejectA(rejection("ERR_EMPTY_RESPONSE", -324, "https://example.com/A")); });
      expect(screen.queryByRole("alert")).toBeNull();

      // Positive control: the owned load's own start, then its failure, still shows.
      let rejectC!: (reason: Error) => void;
      webview.loadURL = vi.fn(() => new Promise<void>((_, reject) => { rejectC = reject; }));
      typeAddress("https://example.com/C");
      fire(webview, "did-start-navigation", { url: "https://example.com/C", isMainFrame: true, isInPlace: false });
      await act(async () => { rejectC(rejection("ERR_EMPTY_RESPONSE", -324, "https://example.com/C")); });
      expect(screen.getByRole("alert").textContent).toContain("ERR_EMPTY_RESPONSE");
    });

    it("the started guest navigation's own failure still shows, and the retired load's rejection never replaces it", async () => {
      const { webview } = await mounted();
      let rejectA!: (reason: Error) => void;
      webview.loadURL = vi.fn(() => new Promise<void>((_, reject) => { rejectA = reject; }));
      typeAddress("https://example.com/A");
      fire(webview, "did-start-navigation", { url: "https://example.com/A", isMainFrame: true, isInPlace: false });
      fire(webview, "did-start-navigation", { url: "https://example.com/B", isMainFrame: true, isInPlace: false });
      fire(webview, "did-fail-load", { errorCode: -102, errorDescription: "ERR_CONNECTION_REFUSED", validatedURL: "https://example.com/B", isMainFrame: true });
      await act(async () => { rejectA(rejection("ERR_EMPTY_RESPONSE", -324, "https://example.com/A")); });
      expect(screen.getByRole("alert").textContent).toContain("ERR_CONNECTION_REFUSED");
      webview.loadURL = vi.fn(async () => undefined);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(webview.loadURL).toHaveBeenCalledWith("https://example.com/B");
    });

    it.each(["did-fail-load first", "rejection first"])(
      "a typed address that redirects and fails keeps the failed target for Retry (%s)",
      async (order) => {
        const { webview } = await mounted();
        let reject!: (reason: Error) => void;
        webview.loadURL = vi.fn(() => new Promise<void>((_, done) => { reject = done; }));
        typeAddress("https://example.com/redirect");
        fire(webview, "did-start-navigation", { url: "https://example.com/redirect", isMainFrame: true, isInPlace: false });
        fire(webview, "did-redirect-navigation", { url: "https://example.com/fail", isMainFrame: true, isInPlace: false });
        const nativeFailure = () =>
          fire(webview, "did-fail-load", { errorCode: -324, errorDescription: "ERR_EMPTY_RESPONSE", validatedURL: "https://example.com/fail", isMainFrame: true });
        const promiseFailure = () => act(async () => { reject(rejection("ERR_EMPTY_RESPONSE", -324, "https://example.com/redirect")); });
        if (order === "did-fail-load first") {
          nativeFailure();
          await promiseFailure();
        } else {
          await promiseFailure();
          nativeFailure();
        }
        expect(screen.getByRole("alert").textContent).toContain("ERR_EMPTY_RESPONSE");
        webview.loadURL = vi.fn(async () => undefined);
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(webview.loadURL).toHaveBeenCalledWith("https://example.com/fail");
      },
    );

    it("a current failure, also after a redirect, shows and retries the address that failed", async () => {
      const { webview } = await mounted();
      webview.loadURL = vi.fn(async () => undefined);
      fire(webview, "did-start-navigation", { url: "https://example.com/start", isMainFrame: true, isInPlace: false });
      fire(webview, "did-redirect-navigation", { url: "https://example.com/elsewhere", isMainFrame: true, isInPlace: false });
      fire(webview, "did-fail-load", { errorCode: -102, errorDescription: "ERR_CONNECTION_REFUSED", validatedURL: "https://example.com/elsewhere", isMainFrame: true });
      expect(screen.getByRole("alert").textContent).toContain("ERR_CONNECTION_REFUSED");
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(webview.loadURL).toHaveBeenCalledWith("https://example.com/elsewhere");
    });
  });

  it("a late failure for A does not cover a successful B or offer to retry A", async () => {
    const tab = browserTabFromSource("https://example.com/");
    const view = renderBrowser({ tabs: [tab], activeTabId: tab.id });
    const webview = await screen.findByTestId("browser-webview") as HTMLElement & {
      loadURL: (url: string) => Promise<void>; getURL: () => string;
    };
    let rejectA!: (reason: Error) => void;
    webview.loadURL = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectA = reject; }))
      .mockResolvedValue(undefined);
    for (const url of ["https://example.com/A", "https://example.com/B"]) {
      const input = addressField();
      fireEvent.change(input, { target: { value: url } });
      fireEvent.submit(input.closest("form")!);
      fireEvent(webview, new Event("did-start-loading"));
    }
    webview.getURL = () => "https://example.com/B";
    fireEvent(webview, new Event("did-navigate"));
    view.rerender(<BrowserSurface contract={view.contract} />);
    await act(async () => { rejectA(new Error("ERR_EMPTY_RESPONSE")); });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("typing an address on the same site navigates the open webview; another site gets its own", async () => {
    const tab = browserTabFromSource("https://example.com/");
    const view = renderBrowser({ tabs: [tab], activeTabId: tab.id });
    const webview = await screen.findByTestId("browser-webview") as HTMLElement & { loadURL: (url: string) => void };
    webview.loadURL = vi.fn();
    const input = () => addressField();

    fireEvent.change(input(), { target: { value: "https://example.com/docs" } });
    fireEvent.submit(input().closest("form")!);
    view.rerender(<BrowserSurface contract={view.contract} />);
    expect(webview.loadURL).toHaveBeenCalledWith("https://example.com/docs");
    expect(screen.getByTestId("browser-webview")).toBe(webview);
    expect(readBrowserSurfaceState(view.contract.instanceState).tabs).toEqual([tab]);

    fireEvent.change(input(), { target: { value: "docs.example.com" } });
    fireEvent.submit(input().closest("form")!);
    view.rerender(<BrowserSurface contract={view.contract} />);
    await waitFor(() => expect(screen.getByTestId("browser-webview").getAttribute("src")).toBe("https://docs.example.com/"));
    expect(webview.loadURL).toHaveBeenCalledTimes(1);
  });

  it("typing the address a navigated tab was opened with loads it, and an open address is focused, not duplicated", async () => {
    // Opened at example.com/, since navigated to /docs (its id keeps the first address).
    const tab = { ...browserTabFromSource("https://example.com/"), source: { kind: "url" as const, url: "https://example.com/docs" } };
    const view = renderBrowser({ tabs: [tab], activeTabId: tab.id });
    await screen.findByTestId("browser-webview");
    const input = addressField();
    fireEvent.change(input, { target: { value: "https://example.com/" } });
    fireEvent.submit(input.closest("form")!);
    view.rerender(<BrowserSurface contract={view.contract} />);
    await waitFor(() => expect(screen.getByTestId("browser-webview").getAttribute("src")).toBe("https://example.com/"));
    expect(readBrowserSurfaceState(view.contract.instanceState).tabs.map(tabUrl)).toEqual(["https://example.com/"]);

    openNewPage();
    view.rerender(<BrowserSurface contract={view.contract} />);
    const draft = addressField();
    fireEvent.change(draft, { target: { value: "example.com" } });
    fireEvent.submit(draft.closest("form")!);
    view.rerender(<BrowserSurface contract={view.contract} />);
    expect(readBrowserSurfaceState(view.contract.instanceState).tabs.map(tabUrl)).toEqual(["https://example.com/"]);
    expect(readBrowserSurfaceState(view.contract.instanceState).draftOpen).toBe(false);
  });

  it("navigation controls drive this pane's webview, not another pane's copy of the tab", async () => {
    const tab = browserTabFromSource("https://example.com/");
    const left = createBrowserContract("browser-left", { tabs: [tab], activeTabId: tab.id });
    const right = createBrowserContract("browser-right", { tabs: [tab], activeTabId: tab.id });
    render(<><BrowserSurface contract={left} /><BrowserSurface contract={right} /></>);
    const [leftView, rightView] = await screen.findAllByTestId("browser-webview") as Array<HTMLElement & { reload: () => void }>;
    await waitFor(() => expect(Object.keys(window.lensBrowserWebviews ?? {})).toHaveLength(2));
    leftView!.reload = vi.fn();
    rightView!.reload = vi.fn();
    fireEvent.click(screen.getAllByRole("button", { name: "Reload" })[0]!);
    expect(leftView!.reload).toHaveBeenCalledTimes(1);
    expect(rightView!.reload).not.toHaveBeenCalled();
  });

  it("a failed load says why instead of a blank page, and offers http for a local https refusal", async () => {
    const tab = browserTabFromSource("https://erp.localhost/");
    const view = renderBrowser({ tabs: [tab], activeTabId: tab.id });
    const webview = await screen.findByTestId("browser-webview") as HTMLElement & { reload: () => void; loadURL: (url: string) => void };
    webview.reload = vi.fn();
    webview.loadURL = vi.fn();
    const fail = (props: Record<string, unknown>) =>
      act(() => {
        fireEvent(webview, Object.assign(new Event("did-fail-load"), props));
      });

    // An aborted load (a redirect, a new navigation) and a frame's failure are not failures of the page.
    fail({ errorCode: -3, errorDescription: "ERR_ABORTED", validatedURL: "https://erp.localhost/", isMainFrame: true });
    fail({ errorCode: -102, errorDescription: "ERR_CONNECTION_REFUSED", validatedURL: "https://ads.example/", isMainFrame: false });
    expect(screen.queryByRole("alert")).toBeNull();

    fail({ errorCode: -102, errorDescription: "ERR_CONNECTION_REFUSED", validatedURL: "https://erp.localhost/", isMainFrame: true });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("ERR_CONNECTION_REFUSED");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    // Retry loads the address that failed (not the last page that committed).
    expect(webview.loadURL).toHaveBeenCalledWith("https://erp.localhost/");
    expect(webview.reload).not.toHaveBeenCalled();

    // A new load starting clears it.
    act(() => {
      fireEvent(webview, new Event("did-start-loading"));
    });
    expect(screen.queryByRole("alert")).toBeNull();

    // http is another site (its own session): it opens in a webview of its own, in this tab's place.
    fail({ errorCode: -102, errorDescription: "ERR_CONNECTION_REFUSED", validatedURL: "https://erp.localhost/", isMainFrame: true });
    fireEvent.click(screen.getByRole("button", { name: "Open over http" }));
    view.rerender(<BrowserSurface contract={view.contract} />);
    await waitFor(() => expect(screen.getByTestId("browser-webview").getAttribute("src")).toBe("http://erp.localhost/"));
    expect(webview.loadURL).toHaveBeenCalledTimes(1);
    expect(readBrowserSurfaceState(view.contract.instanceState).tabs.map(tabUrl)).toEqual(["http://erp.localhost/"]);
  });

  it("switches sites in the list and persists instance state", () => {
    const tabs = [
      {
        id: "url:https://example.com/",
        title: "example.com",
        contentType: "url",
        source: { kind: "url", url: "https://example.com/" },
        mode: "preview",
        dirty: false,
        capabilities: {
          editable: false,
          annotatable: false,
          agentDrivable: true,
        },
      },
      {
        id: "url:https://docs.example.com/",
        title: "docs.example.com",
        contentType: "url",
        source: { kind: "url", url: "https://docs.example.com/" },
        mode: "preview",
        dirty: false,
        capabilities: {
          editable: false,
          annotatable: false,
          agentDrivable: true,
        },
      },
    ];
    const view = renderBrowser(
      { tabs, activeTabId: "url:https://example.com/" },
      "browser-pane",
    );

    expect([inFront("example.com"), inFront("docs.example.com")]).toEqual([true, false]);

    fireEvent.click(siteRow("docs.example.com"));
    view.rerender(<BrowserSurface contract={view.contract} />);

    expect([inFront("example.com"), inFront("docs.example.com")]).toEqual([false, true]);
    expect(view.contract.instanceState.snapshot).toEqual({
      tabs,
      activeTabId: "url:https://docs.example.com/",
      draftOpen: false,
    });
  });

  it("keeps all website webviews mounted while switching visibility", async () => {
    const tabs = [
      {
        id: "url:https://example.com/",
        title: "example.com",
        contentType: "url",
        source: { kind: "url", url: "https://example.com/" },
        mode: "preview",
        dirty: false,
        capabilities: {
          editable: false,
          annotatable: false,
          agentDrivable: true,
        },
      },
      {
        id: "url:https://docs.example.com/",
        title: "docs.example.com",
        contentType: "url",
        source: { kind: "url", url: "https://docs.example.com/" },
        mode: "preview",
        dirty: false,
        capabilities: {
          editable: false,
          annotatable: false,
          agentDrivable: true,
        },
      },
    ];
    const view = renderBrowser(
      { tabs, activeTabId: "url:https://example.com/" },
      "browser-pane",
    );

    let webviews = await screen.findAllByTestId("browser-webview");
    expect(webviews).toHaveLength(2);
    expect(webviews[0].getAttribute("aria-hidden")).toBe("false");
    expect(webviews[1].getAttribute("aria-hidden")).toBe("true");

    fireEvent.click(siteRow("docs.example.com"));
    view.rerender(<BrowserSurface contract={view.contract} />);

    webviews = screen.getAllByTestId("browser-webview");
    expect(webviews).toHaveLength(2);
    expect(webviews[0].getAttribute("aria-hidden")).toBe("true");
    expect(webviews[1].getAttribute("aria-hidden")).toBe("false");
  });

  it("ignores path-backed tab params", () => {
    renderBrowser({
      tabs: [
        {
          id: "path:/repo/report.pdf",
          title: "report.pdf",
          contentType: "pdf",
          source: { kind: "path", path: "/repo/report.pdf" },
          mode: "preview",
          dirty: false,
          capabilities: {
            editable: false,
            annotatable: true,
            agentDrivable: false,
          },
        },
      ],
    });

    expect(screen.queryByText("report.pdf")).toBeNull();
    expect(screen.getByText("Where to?")).toBeTruthy();
  });

  it("filters unsafe persisted browser tab URLs before rendering webviews", () => {
    renderBrowser({
      tabs: [
        {
          id: "url:file:///tmp/index.html",
          title: "index.html",
          contentType: "url",
          source: { kind: "url", url: "file:///tmp/index.html" },
          mode: "preview",
          dirty: false,
          capabilities: {
            editable: false,
            annotatable: false,
            agentDrivable: true,
          },
        },
        {
          id: "url:javascript:alert(1)",
          title: "script",
          contentType: "url",
          source: { kind: "url", url: "javascript:alert(1)" },
          mode: "preview",
          dirty: false,
          capabilities: {
            editable: false,
            annotatable: false,
            agentDrivable: true,
          },
        },
      ],
    });

    expect(screen.queryByTestId("browser-webview")).toBeNull();
    expect(screen.getByText("Where to?")).toBeTruthy();
  });

  it("renders a keyboard reachable open-in-new-pane affordance for URL tabs", () => {
    const openSurface = vi.fn();
    renderBrowser(
      { tabs: [browserTabFromSource("https://example.com/")] },
      "browser",
      { openSurface },
    );

    fireEvent.contextMenu(siteRow("example.com"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in a new pane" }));
    expect(openSurface).toHaveBeenCalledWith({
      kind: "browser",
      title: "example.com",
      placement: "split",
      regionAffinity: "right",
      params: {
        tabs: [
          {
            id: "url:https://example.com/",
            title: "example.com",
            contentType: "url",
            source: { kind: "url", url: "https://example.com/" },
            mode: "preview",
            dirty: false,
            capabilities: {
              editable: false,
              annotatable: false,
              agentDrivable: true,
            },
          },
        ],
        activeTabId: "url:https://example.com/",
      },
    });
  });

  it("keeps the full long title and address of a site at hand, beside its Close", () => {
    const title = "Setting guidelines for repository contributors - GitHub Docs";
    const source = browserTabFromSource("https://docs.github.com/contributing");
    renderBrowser({ tabs: [{ ...source, title }] });

    const row = siteRow(title);
    const action = screen.getByRole("button", { name: `Close ${title}` });
    expect(row.title).toBe(`${title}\n${source.source.url}`);
    expect(row.parentElement).toBe(action.parentElement);
    expect(row.contains(action)).toBe(false);
  });
});
