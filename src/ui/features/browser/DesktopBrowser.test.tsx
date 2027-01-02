// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createSurfaceStateStore } from "@/stores/workbench/engine/surfaceStateSlice";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { browserTabFromSource } from "@/ui/features/explorer/browserTabs";
import { buildSurfaceContractFromInstance } from "@/ui/workbench/contracts";
import { readSurfaceHeader, SurfaceFrameContext } from "@/ui/workbench/frame/surfaceHeader";
import { createDefaultLayout, createIdFactory, type SurfaceInstance } from "@/ui/workbench/protocol";
import { BrowserSurface } from "./BrowserSurfaceView";
import { browserSurfaceState, readBrowserSurfaceState } from "./browserSurfaceState";
import { rememberSite, togglePinnedSite } from "./sitePlaces";
import { writeSearchEngine } from "./searchEngine";

const HARBOUR = browserTabFromSource("https://harbour.example/");
const TIDES = { ...browserTabFromSource("https://tides.example/"), title: "Tide tables" };

function show(params: Record<string, unknown> = {}, local: Array<{ port: number; owner: string; purpose: string; pid: number | null }> = []) {
  const store = createSurfaceStateStore();
  const surface: SurfaceInstance = {
    closePolicy: "close-region-if-last", id: "browser", kind: "browser", params, regionAffinity: "right", title: "Browser",
  };
  const layout = createDefaultLayout(createIdFactory());
  layout.surfaces = { browser: surface };
  store.getState().reconcile(layout, () => browserSurfaceState);
  const contract = buildSurfaceContractFromInstance({
    active: true, surface, layoutActions: {},
    instanceState: {
      get snapshot() { return store.getState().records.browser!.snapshot; },
      patch: (patch) => store.getState().patch("browser", patch),
      reset: () => store.getState().reset("browser"),
    },
  });
  const runtime = createTestRuntime();
  runtime.artifacts.listLocalhost = async () => local;
  function Pane() {
    return (
      <LensRuntimeProvider runtime={runtime}>
        <div className="lens-header-side-tab-area"><button type="button">Files</button><i data-surface-id-seated="browser" /></div>
        <SurfaceFrameContext.Provider value={{ key: "browser", placement: "rail", underAppHeader: false }}>
          <BrowserSurface contract={contract} />
        </SurfaceFrameContext.Provider>
      </LensRuntimeProvider>
    );
  }
  const view = render(<Pane />);
  const off = store.subscribe(() => act(() => view.rerender(<Pane />)));
  return { off, state: () => readBrowserSurfaceState(contract.instanceState) };
}

const both = { tabs: [HARBOUR, TIDES], activeTabId: HARBOUR.id };
const pane = () => screen.getByRole("region", { name: "Browser" });
const bar = () => pane().getAttribute("data-bar");
const addresses = (state: ReturnType<typeof show>["state"]) => state().tabs.map((tab) => tab.source.url);
type Page = HTMLElement & Record<string, unknown>;
async function frontPage(abilities: Record<string, unknown> = {}) {
  await screen.findAllByTestId("browser-webview");
  return Object.assign(pane().querySelector('webview[aria-hidden="false"]') as Page, abilities);
}
const happens = (page: HTMLElement, type: string, props: Record<string, unknown> = {}) =>
  act(() => void page.dispatchEvent(Object.assign(new Event(type), props)));

function type(field: HTMLElement, value: string) {
  fireEvent.change(field, { target: { value } });
  if (field.closest("form")) fireEvent.submit(field.closest("form")!);
  else fireEvent.keyDown(field, { key: "Enter" });
}
function search() {
  fireEvent.keyDown(pane(), { key: "p", ctrlKey: true });
  return screen.getByRole("textbox", { name: "Address or search" });
}

describe("the Browser in its two sizes", () => {
  beforeEach(() => {
    window.localStorage.clear();
    writeSearchEngine("duckduckgo");
    window.lensElectron = {
      browserResolveGuest: vi.fn(async ({ binding }) => ({ identity: binding.guest.source.url, partition: "persist:lens-browser:one" })),
      browserDisposeGuest: vi.fn(async () => undefined),
      browserTypedAddress: vi.fn(async () => true),
      openExternal: vi.fn(async () => undefined),
    } as never;
  });
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    delete window.lensElectron;
  });

  describe("what is typed", () => {
    it("looks for words with the chosen engine, and opens addresses", () => {
      const { state } = show();
      type(screen.getByRole("textbox", { name: "Where to?" }), "tide tables");
      expect(addresses(state)).toEqual(["https://duckduckgo.com/?q=tide%20tables"]);
      writeSearchEngine("brave");
      type(search(), "harbour lights");
      expect(addresses(state)[1]).toBe("https://search.brave.com/search?q=harbour%20lights");
      type(search(), "localhost:3000");
      expect(addresses(state)[2]).toBe("http://localhost:3000/");
    });

    it("asks nothing of anybody before Enter", async () => {
      const { state } = show(both);
      await frontPage();
      const resolve = vi.mocked(window.lensElectron!.browserResolveGuest!);
      resolve.mockClear();
      fireEvent.change(search(), { target: { value: "a private thought" } });
      expect(screen.getByRole("button", { name: /Search for a private thought/ })).toBeTruthy();
      expect(resolve).not.toHaveBeenCalled();
      expect(state().tabs).toHaveLength(2);
    });

    it("says why a file or another kind of address is not opened", () => {
      const { state } = show();
      const field = screen.getByRole("textbox", { name: "Where to?" });
      type(field, "/home/me/private.md");
      expect(screen.getByRole("alert").textContent).toBe("That is a file. Open it in Files.");
      type(field, "javascript:alert(1)");
      expect(screen.getByRole("alert").textContent).toBe("Only http and https addresses open here.");
      fireEvent.change(field, { target: { value: "x" } });
      expect(screen.queryByRole("alert")).toBeNull();
      expect(state().tabs).toEqual([]);
    });

    it("clears the start field and refused-address alert on Escape when no site is open yet", () => {
      show();
      const field = screen.getByRole("textbox", { name: "Where to?" }) as HTMLInputElement;
      type(field, "javascript:alert(1)");
      expect(screen.getByRole("alert")).toBeTruthy();
      fireEvent.keyDown(field, { key: "Escape" });
      expect(field.value).toBe("");
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("Enter in an empty search changes nothing", () => {
      const { state } = show({ ...both, activeTabId: TIDES.id });
      fireEvent.keyDown(search(), { key: "Enter" });
      expect(state().activeTabId).toBe(TIDES.id);
    });

    it("Enter in the list takes the nearest site; a site is never opened twice", () => {
      const { state } = show(both);
      type(search(), "tide");
      expect(state()).toMatchObject({ activeTabId: TIDES.id });
      // The keys stay in the Browser: the next Ctrl+P finds it.
      expect(document.activeElement).toBe(pane());
      type(search(), "harbour.example");
      expect(state()).toMatchObject({ activeTabId: HARBOUR.id });
      expect(state().tabs).toHaveLength(2);
    });
  });

  describe("the bar", () => {
    const enter = (target: Element, from: Element = document.body) => fireEvent.pointerOver(target, { pointerType: "mouse", relatedTarget: from });

    it("comes when the pointer rests on the row with the tabs and goes after it left", async () => {
      show(both);
      const page = await frontPage();
      vi.useFakeTimers();
      enter(screen.getByRole("button", { name: "Files" }));
      act(() => void vi.advanceTimersByTime(100));
      expect(bar()).toBe("away");
      act(() => void vi.advanceTimersByTime(100));
      expect(bar()).toBe("over");
      enter(screen.getByRole("toolbar", { name: "Address and controls" }));
      act(() => void vi.advanceTimersByTime(2000));
      expect(bar()).toBe("over");
      fireEvent.pointerOut(pane(), { pointerType: "mouse", relatedTarget: page });
      act(() => void vi.advanceTimersByTime(400));
      expect(bar()).toBe("over");
      act(() => void vi.advanceTimersByTime(100));
      expect(bar()).toBe("away");
    });

    it("does not come for a finger or a drag passing by", async () => {
      show(both);
      await frontPage();
      vi.useFakeTimers();
      const row = screen.getByRole("button", { name: "Files" });
      fireEvent.pointerOver(row, { pointerType: "touch" });
      fireEvent.pointerOver(row, { pointerType: "mouse", buttons: 1 });
      act(() => void vi.advanceTimersByTime(1000));
      expect(bar()).toBe("away");
    });

    it("stays while the address is typed or the sites are open, and leaves with Escape", async () => {
      show(both);
      await frontPage();
      vi.useFakeTimers();
      fireEvent.keyDown(pane(), { key: "l", ctrlKey: true });
      act(() => void vi.advanceTimersByTime(5000));
      expect(bar()).toBe("over");
      fireEvent.keyDown(screen.getByRole("textbox", { name: "Address" }), { key: "Escape" });
      expect(bar()).toBe("away");
      expect(document.activeElement).toBe(pane());
      fireEvent.keyDown(pane(), { key: "p", ctrlKey: true });
      expect(bar()).toBe("over");
    });

    it("the site's name in the tab row opens it with the whole address, and goes while the bar is pinned", async () => {
      show(both);
      await frontPage();
      const where = () => readSurfaceHeader("browser")?.items?.[0];
      expect(readSurfaceHeader("browser")?.growsInPlace).toBe(true);
      expect(where()).toMatchObject({ id: "site", label: "harbour.example" });
      const button = render(<>{where()!.content}</>);
      fireEvent.click(button.getByRole("button", { name: /address and controls/ }));
      const field = screen.getByRole<HTMLInputElement>("textbox", { name: "Address" });
      expect(field.value.slice(field.selectionStart!, field.selectionEnd!)).toBe(HARBOUR.source.url);
      fireEvent.click(screen.getByRole("button", { name: "Keep the bar open" }));
      expect(where()).toBeUndefined();
      expect(bar()).toBe("stays");
    });

    it("has Back and Forward beside the site's name while the bar is away", async () => {
      show(both);
      const page = await frontPage({ canGoBack: () => true, canGoForward: () => false, goBack: vi.fn() });
      happens(page, "did-stop-loading");
      const row = render(<>{readSurfaceHeader("browser")!.items![0]!.content}</>, { container: document.body.appendChild(document.createElement("header")) });
      const inRow = within(row.container);
      expect(inRow.getByRole<HTMLButtonElement>("button", { name: "Forward" }).disabled).toBe(true);
      fireEvent.click(inRow.getByRole("button", { name: "Back" }));
      expect(page.goBack).toHaveBeenCalledTimes(1);
      expect(bar()).toBe("away");
    });

    it("shows whose page it is, whatever the page calls itself", async () => {
      const url = "http://sign-in.example:8080/account";
      show({ tabs: [{ ...browserTabFromSource(url), title: "Your bank" }] });
      await frontPage();
      const address = screen.getByRole("button", { name: "Address of sign-in.example:8080, not secure" });
      expect(address.querySelector("b")!.textContent).toBe("sign-in.example:8080");
      expect(address.textContent).not.toContain("Your bank");
      expect(within(address).getByText("Not secure")).toBeTruthy();
      const where = render(<>{readSurfaceHeader("browser")!.items![0]!.content}</>)
        .getByRole("button", { name: "sign-in.example:8080, not secure, address and controls" });
      expect(where.textContent).not.toContain("Your bank");
      expect(within(where).getByTitle("Not secure")).toBeTruthy();
      search();
      const row = within(screen.getByRole("region", { name: "Open sites" })).getByRole("button", { name: "Your bank" });
      expect(row.title).toContain(url);
    });

    it("with room the title follows the address", async () => {
      const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
      show({ tabs: [{ ...HARBOUR, title: "Your bank" }] });
      await frontPage();
      expect(screen.getByRole("button", { name: "Address of harbour.example" }).textContent).toMatch(/harbour\.exampleYour bank$/);
      width.mockRestore();
    });

    it("does not warn of a secure page or one on this computer", async () => {
      const local = browserTabFromSource("http://localhost:3000/");
      show({ tabs: [HARBOUR, local], activeTabId: local.id });
      await frontPage();
      expect(screen.getByRole("button", { name: "Address of localhost:3000" })).toBeTruthy();
      expect(screen.queryByText("Not secure")).toBeNull();
    });

    it("walks with Alt and the arrows without the bar, and never lets Lens walk instead", async () => {
      show(both);
      const page = await frontPage({ canGoBack: () => true, canGoForward: () => false, goBack: vi.fn(), goForward: vi.fn() });
      happens(page, "did-stop-loading");
      const lens = vi.fn((event: Event) => event.defaultPrevented);
      window.addEventListener("keydown", lens);
      fireEvent.keyDown(pane(), { key: "ArrowLeft", altKey: true });
      fireEvent.keyDown(pane(), { key: "ArrowRight", altKey: true });
      window.removeEventListener("keydown", lens);
      expect(page.goBack).toHaveBeenCalledTimes(1);
      expect(page.goForward).not.toHaveBeenCalled();
      expect(lens.mock.results.map(({ value }) => value)).toEqual([true, true]);
      expect(bar()).toBe("away");
    });

    it("shows that a page loads, and stops it", async () => {
      show(both);
      const page = await frontPage({ stop: vi.fn() });
      happens(page, "did-start-loading");
      expect(screen.getByRole("progressbar").getAttribute("aria-label")).toBe(`Loading ${HARBOUR.title}`);
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      expect(page.stop).toHaveBeenCalledTimes(1);
      happens(page, "did-stop-loading");
      expect(screen.queryByRole("progressbar")).toBeNull();
      expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
    });
  });

  it.each([
    ["http://localhost:5173/", "ERR_CONNECTION_REFUSED", "localhost:5173 does not answer", "Nothing runs at this address now."],
    ["https://tides.example/", "ERR_NAME_NOT_RESOLVED", "tides.example does not answer", "Check the address, or your connection."],
    ["https://tides.example/", "ERR_CERT_DATE_INVALID", "tides.example did not open", "The page was refused before it could be shown."],
  ])("says plainly that %s did not come (%s), and keeps the bar", async (url, reason, title, hint) => {
    const tab = browserTabFromSource(url);
    show({ tabs: [tab], activeTabId: tab.id });
    const page = await frontPage({ loadURL: vi.fn(async () => undefined), reload: vi.fn() });
    happens(page, "did-fail-load", { errorCode: -102, errorDescription: reason, validatedURL: `${url}x`, isMainFrame: true });
    const alert = screen.getByRole("alert");
    expect(within(alert).getByRole("heading").textContent).toBe(title);
    expect(alert.textContent).toContain(hint);
    expect(alert.textContent).toContain(reason);
    expect(bar()).toBe("stays");
    // Reload asks for the page that failed, like Try again.
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(page.loadURL).toHaveBeenCalledWith(`${url}x`);
    expect(page.reload).not.toHaveBeenCalled();
  });

  describe("an address that may answer with a file", () => {
    const said = () => vi.mocked(window.lensElectron!.browserTypedAddress!).mock.calls.map(([input]) => input);

    it("is told before the webview for it is there, for a typed one and for a chosen site", async () => {
      rememberSite("https://crew.example/", "The crew");
      show();
      let there = true;
      vi.mocked(window.lensElectron!.browserTypedAddress!).mockImplementation(async () => {
        there = screen.queryAllByTestId("browser-webview").length > 0;
        return true;
      });
      fireEvent.click(screen.getAllByRole("button", { name: /The crew/ })[0]!);
      await frontPage();
      expect(said()).toEqual([{ url: "https://crew.example/", partition: "persist:lens-browser:one" }]);
      expect(there).toBe(false);
      type(search(), "files.example/tides.zip");
      await waitFor(() => expect(said()[1]).toEqual({ url: "https://files.example/tides.zip", partition: "persist:lens-browser:one" }));
    });

    it("names the page when it loads there, and again for a reload of that address only", async () => {
      show(both);
      const page = await frontPage({ loadURL: vi.fn(async () => undefined), reload: vi.fn(), getWebContentsId: () => 7 });
      const openBar = () => fireEvent.keyDown(pane(), { key: "l", ctrlKey: true });
      fireEvent.click(screen.getByRole("button", { name: /^Reload/ }));
      expect(page.reload).toHaveBeenCalledOnce();
      expect(said()).toEqual([]);
      openBar();
      const loads = vi.mocked(page.loadURL as (url: string) => Promise<void>);
      loads.mockImplementation(async () => { expect(said()).toHaveLength(1); });
      type(screen.getByRole("textbox", { name: "Address" }), "https://harbour.example/tides.zip");
      expect(loads).toHaveBeenCalledWith("https://harbour.example/tides.zip");
      expect(said()).toEqual([{ url: "https://harbour.example/tides.zip", guestId: 7 }]);
      await happens(page, "did-fail-load", { errorCode: -2, errorDescription: "ERR_FAILED", validatedURL: "https://harbour.example/tides.zip", isMainFrame: true });
      loads.mockImplementation(async () => undefined);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(said()).toHaveLength(2);
      expect(said()[1]).toEqual(said()[0]);
    });

    it("is never told for sites that were open at the start", async () => {
      show(both);
      await frontPage();
      search();
      fireEvent.click(screen.getAllByRole("button", { name: /Tide tables/ })[0]!);
      await waitFor(() => expect(screen.getAllByTestId("browser-webview")).toHaveLength(2));
      expect(said()).toEqual([]);
    });
  });

  it("keeps where a page stood when it is left, and forgets it when another page came", async () => {
    const { state } = show(both);
    const page = await frontPage({ executeJavaScript: vi.fn(async () => ({ x: 0, y: 480 })), getURL: () => HARBOUR.source.url });
    happens(page, "did-navigate", { url: HARBOUR.source.url });
    search();
    fireEvent.click(within(screen.getByRole("region", { name: "Open sites" })).getByRole("button", { name: "Tide tables" }));
    await waitFor(() => expect(state().scrollByTabId).toEqual({ [HARBOUR.id]: { x: 0, y: 480 } }));
    page.getURL = () => "https://harbour.example/other";
    happens(page, "did-navigate", { url: "https://harbour.example/other" });
    expect(state().scrollByTabId?.[HARBOUR.id]).toEqual({ x: 0, y: 0 });
  });

  it("offers what runs on this computer and where the person was, and forgets it when asked", async () => {
    rememberSite("https://docs.example/plan", "A watch plan");
    rememberSite("https://tides.example/", "Tide tables");
    const { state } = show({}, [{ port: 3000, owner: "Director", purpose: "Harbour", pid: 1 }]);
    fireEvent.click(within(await screen.findByRole("region", { name: "On this computer" })).getByRole("button", { name: /Harbour/ }));
    expect(addresses(state)).toEqual(["http://localhost:3000/"]);
    act(() => void fireEvent.keyDown(pane(), { key: "t", ctrlKey: true }));
    const visited = () => screen.queryByRole("region", { name: "Last visited" });
    fireEvent.click(within(visited()!).getByRole("button", { name: "Forget A watch plan" }));
    expect(within(visited()!).queryByText("A watch plan")).toBeNull();
    fireEvent.click(within(visited()!).getByRole("button", { name: "Clear" }));
    expect(visited()).toBeNull();
    expect(window.localStorage.getItem("lens.browser.places")).not.toContain("tides.example");
  });

  it("remembers pages that came, under the name they got", async () => {
    show(both);
    const page = await frontPage({ getURL: () => "https://harbour.example/crew", getTitle: () => "" });
    happens(page, "did-navigate", { url: "https://harbour.example/crew" });
    page.getTitle = () => "The crew";
    happens(page, "page-title-updated");
    const kept = JSON.parse(window.localStorage.getItem("lens.browser.places")!) as { visited: unknown[] };
    expect(kept.visited).toEqual([expect.objectContaining({ url: "https://harbour.example/crew", title: "The crew" })]);
  });

  it("pins a site from the menu and opens it from the list", async () => {
    togglePinnedSite("https://docs.example/", "Docs");
    const { state } = show(both);
    await frontPage();
    search();
    fireEvent.click(within(screen.getByRole("region", { name: "Pinned sites" })).getByRole("button", { name: "Docs" }));
    expect(addresses(state)).toEqual([HARBOUR.source.url, TIDES.source.url, "https://docs.example/"]);
    search();
    fireEvent.click(screen.getByRole("button", { name: "Unpin Docs" }));
    expect(screen.queryByRole("region", { name: "Pinned sites" })).toBeNull();
  });

  it("shows the page as narrow as a phone, this site only", async () => {
    show(both);
    await frontPage();
    const content = screen.getByTestId("browser-content");
    // Nothing lies over the page while the bar is away: a site's own buttons are at its foot.
    expect(bar()).toBe("away");
    expect([...content.querySelectorAll("button")]).toEqual([]);
    const choose = (name: string) => {
      fireEvent.keyDown(pane(), { key: "l", ctrlKey: true });
      const more = screen.getByRole("button", { name: "More" });
      more.focus();
      fireEvent.keyDown(more, { key: "Enter" });
      fireEvent.click(screen.getByRole("menuitem", { name }));
    };
    choose("As on a phone");
    expect(content.hasAttribute("data-as-phone")).toBe(true);
    choose("Full width");
    expect(content.hasAttribute("data-as-phone")).toBe(false);
    choose("As on a phone");
    search();
    fireEvent.click(within(screen.getByRole("region", { name: "Open sites" })).getByRole("button", { name: "Tide tables" }));
    expect(content.hasAttribute("data-as-phone")).toBe(false);
  });
});
