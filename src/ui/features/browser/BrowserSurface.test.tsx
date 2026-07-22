// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createSurfaceStateStore } from "@/stores/workbench/engine/surfaceStateSlice";
import { browserTabFromSource, type BrowserTab } from "@/ui/features/explorer/browserTabs";
import {
  buildSurfaceContractFromInstance,
  type SurfaceContract,
  type SurfaceInstanceStateContract,
} from "@/ui/workbench/contracts";
import {
  createDefaultLayout,
  createIdFactory,
  type SurfaceInstance,
} from "@/ui/workbench/protocol";
import { BrowserSurface, browserPaneContribution } from "./BrowserSurface";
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

describe("BrowserSurface", () => {
  afterEach(() => {
    cleanup();
    delete window.lensElectron;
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

  it("starts as a web shell with the shared address bar", () => {
    const { container } = renderBrowser();

    expect(container.querySelector(".file-path-bar")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Web URL" })).toBeTruthy();
    expect(screen.getByText("Open a website")).toBeTruthy();
    expect(screen.queryByText("Web URL")).toBeNull();
  });

  it("restores browser tabs for the same surface id after remount", () => {
    const contract = createBrowserContract("browser-right", {});
    const first = render(<BrowserSurface contract={contract} />);
    const input = screen.getByRole("textbox", { name: "Web URL" });
    fireEvent.change(input, { target: { value: "https://example.com" } });
    fireEvent.submit(input.closest("form")!);
    first.unmount();

    render(<BrowserSurface contract={contract} />);

    expect(screen.getByTestId("browser-webview").getAttribute("src")).toBe(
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

  it("opens typed URLs as Web subtabs without rendering an orphan URL row", () => {
    const view = renderBrowser();

    const urlInput = screen.getByRole("textbox", { name: "Web URL" });
    fireEvent.change(urlInput, { target: { value: "example.com" } });
    fireEvent.submit(urlInput.closest("form")!);
    view.rerender(<BrowserSurface contract={view.contract} />);

    expect(screen.getByRole("tablist", { name: "Browser items" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^web$/i })).toBeTruthy();
    expect(screen.getByRole("tablist", { name: "Open websites" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /example\.com/i })).toBeTruthy();
    expect(screen.getByTestId("browser-webview").getAttribute("src")).toBe("https://example.com/");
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

  it("rejects explicit non-http URL schemes instead of coercing them", () => {
    renderBrowser();

    const urlInput = screen.getByRole("textbox", { name: "Web URL" });
    fireEvent.change(urlInput, { target: { value: "file:///tmp/index.html" } });
    fireEvent.submit(urlInput.closest("form")!);

    expect(screen.getByText("Enter a valid URL.")).toBeTruthy();
    expect(screen.queryByTestId("browser-webview")).toBeNull();
  });

  it("submitting the address bar navigates the active webview tab", async () => {
    const view = renderBrowser({
      tabs: [browserTabFromSource("https://example.com/")],
      activeTabId: "url:https://example.com/",
    });

    const urlInput = screen.getByRole("textbox", { name: "Web URL" });
    fireEvent.change(urlInput, { target: { value: "docs.example.com" } });
    fireEvent.submit(urlInput.closest("form")!);
    view.rerender(<BrowserSurface contract={view.contract} />);

    await waitFor(() => {
      expect(screen.getByTestId("browser-webview").getAttribute("src")).toBe(
        "https://docs.example.com/",
      );
    });
    expect(screen.getByRole("tab", { name: /docs\.example\.com/i })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: /^example\.com$/i })).toBeNull();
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

    const webview = screen.getByTestId("browser-webview") as HTMLElement & {
      getTitle: () => string;
      getURL: () => string;
    };
    webview.getURL = () => "https://example.com/docs";
    webview.getTitle = () => "Docs";
    fireEvent(webview, new Event("did-navigate-in-page"));
    view.rerender(<BrowserSurface contract={view.contract} />);

    await waitFor(() => {
      expect((screen.getByRole("textbox", { name: "Web URL" }) as HTMLInputElement).value).toBe(
        "https://example.com/docs",
      );
    });
    expect(screen.getByRole("tab", { name: /^docs$/i })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: /^example\.com$/i })).toBeNull();
    expect(view.contract.instanceState.snapshot).toEqual({
      tabs: [
        {
          id: "url:https://example.com/docs",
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
      activeTabId: "url:https://example.com/docs",
    });
    expect(view.contract.params).toEqual(initialParams);
    expect(updateSurfaceParams).not.toHaveBeenCalled();
  });

  it("switches active website tabs through the shared tab strip and persists instance state", () => {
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

    const first = screen.getByRole("tab", { name: /^example\.com$/i });
    const second = screen.getByRole("tab", { name: /docs\.example\.com/i });
    expect(first.getAttribute("aria-selected")).toBe("true");
    expect(second.getAttribute("aria-selected")).toBe("false");

    fireEvent.click(second);
    view.rerender(<BrowserSurface contract={view.contract} />);

    expect(first.getAttribute("aria-selected")).toBe("false");
    expect(second.getAttribute("aria-selected")).toBe("true");
    expect(view.contract.instanceState.snapshot).toEqual({
      tabs,
      activeTabId: "url:https://docs.example.com/",
    });
  });

  it("keeps all website webviews mounted while switching visibility", () => {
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

    let webviews = screen.getAllByTestId("browser-webview");
    expect(webviews).toHaveLength(2);
    expect(webviews[0].getAttribute("aria-hidden")).toBe("false");
    expect(webviews[1].getAttribute("aria-hidden")).toBe("true");

    fireEvent.click(screen.getByRole("tab", { name: /docs\.example\.com/i }));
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
    expect(screen.getByText("Open a website")).toBeTruthy();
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
    expect(screen.getByText("Open a website")).toBeTruthy();
  });

  it("renders a keyboard reachable open-in-new-pane affordance for URL tabs", () => {
    const openSurface = vi.fn();
    renderBrowser(
      { tabs: [browserTabFromSource("https://example.com/")] },
      "browser",
      { openSurface },
    );

    screen.getByRole("button", { name: "Open example.com in new pane" }).click();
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
});
