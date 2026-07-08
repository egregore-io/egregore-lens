// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BrowserSurface, browserPaneContribution } from "./BrowserSurface";
import { BROWSER_SURFACE_ID } from "./browserSurface";

describe("BrowserSurface", () => {
  afterEach(() => {
    cleanup();
    delete window.lensElectron;
  });

  it("registers as a native right-rail browser pane contribution", () => {
    expect(browserPaneContribution).toMatchObject({
      id: BROWSER_SURFACE_ID,
      kind: "native",
      defaultPane: {
        slot: "right",
        chrome: "inspector",
        kind: "browser",
      },
    });
  });

  it("starts as a web shell with the shared address bar", () => {
    const { container } = render(
      <BrowserSurface
        pane={{
          id: "browser",
          kind: "browser",
          slot: "right",
          chrome: "inspector",
          title: "Browser",
          componentId: "browser",
          active: true,
          params: {},
        }}
      />,
    );

    expect(container.querySelector(".file-path-bar")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Web URL" })).toBeTruthy();
    expect(screen.getByText("Open a website")).toBeTruthy();
    expect(screen.queryByText("Web URL")).toBeNull();
  });

  it("opens typed URLs as Web subtabs without rendering an orphan URL row", () => {
    render(
      <BrowserSurface
        pane={{
          id: "browser",
          kind: "browser",
          slot: "right",
          chrome: "inspector",
          title: "Browser",
          componentId: "browser",
          active: true,
          params: {},
        }}
      />,
    );

    const urlInput = screen.getByRole("textbox", { name: "Web URL" });
    fireEvent.change(urlInput, { target: { value: "example.com" } });
    fireEvent.submit(urlInput.closest("form")!);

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

    const { unmount } = render(
      <BrowserSurface
        pane={{
          id: "browser-pane",
          kind: "browser",
          slot: "right",
          chrome: "inspector",
          title: "Browser",
          componentId: "browser",
          active: true,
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
        }}
      />,
    );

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
  });

  it("rejects explicit non-http URL schemes instead of coercing them", () => {
    render(
      <BrowserSurface
        pane={{
          id: "browser",
          kind: "browser",
          slot: "right",
          chrome: "inspector",
          title: "Browser",
          componentId: "browser",
          active: true,
          params: {},
        }}
      />,
    );

    const urlInput = screen.getByRole("textbox", { name: "Web URL" });
    fireEvent.change(urlInput, { target: { value: "file:///tmp/index.html" } });
    fireEvent.submit(urlInput.closest("form")!);

    expect(screen.getByText("Enter a valid URL.")).toBeTruthy();
    expect(screen.queryByTestId("browser-webview")).toBeNull();
  });

  it("submitting the address bar navigates the active webview tab", async () => {
    render(
      <BrowserSurface
        pane={{
          id: "browser",
          kind: "browser",
          slot: "right",
          chrome: "inspector",
          title: "Browser",
          componentId: "browser",
          active: true,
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
        }}
      />,
    );

    const urlInput = screen.getByRole("textbox", { name: "Web URL" });
    fireEvent.change(urlInput, { target: { value: "docs.example.com" } });
    fireEvent.submit(urlInput.closest("form")!);

    await waitFor(() => {
      expect(screen.getByTestId("browser-webview").getAttribute("src")).toBe(
        "https://docs.example.com/",
      );
    });
    expect(screen.getByRole("tab", { name: /docs\.example\.com/i })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: /^example\.com$/i })).toBeNull();
  });

  it("syncs in-page webview navigation back to the shared address bar", async () => {
    const updateParams = vi.fn();
    const updatePaneParams = vi.fn();
    render(
      <BrowserSurface
        contract={{
          actions: {
            updateParams,
          },
        } as never}
        pane={{
          id: "browser",
          kind: "browser",
          slot: "right",
          chrome: "inspector",
          title: "Browser",
          componentId: "browser",
          active: true,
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
        }}
        updatePaneParams={updatePaneParams}
      />,
    );

    const webview = screen.getByTestId("browser-webview") as HTMLElement & {
      getTitle: () => string;
      getURL: () => string;
    };
    webview.getURL = () => "https://example.com/docs";
    webview.getTitle = () => "Docs";
    fireEvent(webview, new Event("did-navigate-in-page"));

    await waitFor(() => {
      expect((screen.getByRole("textbox", { name: "Web URL" }) as HTMLInputElement).value).toBe(
        "https://example.com/docs",
      );
    });
    expect(screen.getByRole("tab", { name: /^docs$/i })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: /^example\.com$/i })).toBeNull();
    expect(updateParams).toHaveBeenLastCalledWith({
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
    expect(updatePaneParams).toHaveBeenLastCalledWith("browser", {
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
  });

  it("switches active website tabs through the shared tab strip and persists params", () => {
    const updateParams = vi.fn();
    const updatePaneParams = vi.fn();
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
    render(
      <BrowserSurface
        contract={{
          actions: {
            updateParams,
          },
        } as never}
        pane={{
          id: "browser-pane",
          kind: "browser",
          slot: "right",
          chrome: "inspector",
          title: "Browser",
          componentId: "browser",
          active: true,
          params: {
            tabs,
            activeTabId: "url:https://example.com/",
          },
        }}
        updatePaneParams={updatePaneParams}
      />,
    );

    const first = screen.getByRole("tab", { name: /^example\.com$/i });
    const second = screen.getByRole("tab", { name: /docs\.example\.com/i });
    expect(first.getAttribute("aria-selected")).toBe("true");
    expect(second.getAttribute("aria-selected")).toBe("false");

    fireEvent.click(second);

    expect(first.getAttribute("aria-selected")).toBe("false");
    expect(second.getAttribute("aria-selected")).toBe("true");
    expect(updateParams).toHaveBeenLastCalledWith({
      tabs,
      activeTabId: "url:https://docs.example.com/",
    });
    expect(updatePaneParams).toHaveBeenLastCalledWith("browser-pane", {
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
    render(
      <BrowserSurface
        pane={{
          id: "browser-pane",
          kind: "browser",
          slot: "right",
          chrome: "inspector",
          title: "Browser",
          componentId: "browser",
          active: true,
          params: {
            tabs,
            activeTabId: "url:https://example.com/",
          },
        }}
      />,
    );

    let webviews = screen.getAllByTestId("browser-webview");
    expect(webviews).toHaveLength(2);
    expect(webviews[0].getAttribute("aria-hidden")).toBe("false");
    expect(webviews[1].getAttribute("aria-hidden")).toBe("true");

    fireEvent.click(screen.getByRole("tab", { name: /docs\.example\.com/i }));

    webviews = screen.getAllByTestId("browser-webview");
    expect(webviews).toHaveLength(2);
    expect(webviews[0].getAttribute("aria-hidden")).toBe("true");
    expect(webviews[1].getAttribute("aria-hidden")).toBe("false");
  });

  it("ignores path-backed tab params", () => {
    render(
      <BrowserSurface
        pane={{
          id: "browser",
          kind: "browser",
          slot: "right",
          chrome: "inspector",
          title: "Browser",
          componentId: "browser",
          active: true,
          params: {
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
          },
        }}
      />,
    );

    expect(screen.queryByText("report.pdf")).toBeNull();
    expect(screen.getByText("Open a website")).toBeTruthy();
  });

  it("filters unsafe persisted browser tab URLs before rendering webviews", () => {
    render(
      <BrowserSurface
        pane={{
          id: "browser",
          kind: "browser",
          slot: "right",
          chrome: "inspector",
          title: "Browser",
          componentId: "browser",
          active: true,
          params: {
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
          },
        }}
      />,
    );

    expect(screen.queryByTestId("browser-webview")).toBeNull();
    expect(screen.getByText("Open a website")).toBeTruthy();
  });

  it("renders a keyboard reachable open-in-new-pane affordance for URL tabs", () => {
    const openSurface = vi.fn();
    render(
      <BrowserSurface
        contract={{
          capabilities: {
            layout: {
              available: true,
              openSurface,
            },
          },
        } as never}
        pane={{
          id: "browser",
          kind: "browser",
          slot: "right",
          chrome: "inspector",
          title: "Browser",
          componentId: "browser",
          active: true,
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
          },
        }}
      />,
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
