// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { BrowserSurface, browserPaneContribution } from "./BrowserSurface";

describe("BrowserSurface", () => {
  afterEach(() => cleanup());

  it("registers as a native right-rail pane contribution", () => {
    expect(browserPaneContribution.kind).toBe("native");
    expect(browserPaneContribution.defaultPane).toMatchObject({
      slot: "right",
      chrome: "inspector",
    });
  });

  it("starts as a web shell with a URL bar", () => {
    render(
      <BrowserSurface
        pane={{
          id: "browser",
          kind: "tool-detail",
          slot: "right",
          chrome: "inspector",
          title: "Browser",
          componentId: "browser",
          active: true,
          params: {},
        }}
      />,
    );

    expect(screen.getByRole("textbox", { name: "Web URL" })).toBeTruthy();
    expect(screen.getByText("No website open")).toBeTruthy();
    expect(screen.getByText("Enter a URL to open a Web tab.")).toBeTruthy();
  });

  it("opens typed URLs as Web subtabs", () => {
    render(
      <BrowserSurface
        pane={{
          id: "browser",
          kind: "tool-detail",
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
    expect(screen.getByRole("tab", { name: "Web" })).toBeTruthy();
    expect(screen.getByRole("tablist", { name: "Open websites" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /example\.com/i })).toBeTruthy();
  });

  it("ignores path-backed tab params", () => {
    render(
      <BrowserSurface
        pane={{
          id: "browser",
          kind: "tool-detail",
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
    expect(screen.getByText("No website open")).toBeTruthy();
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
          kind: "tool-detail",
          slot: "right",
          chrome: "inspector",
          title: "Browser",
          componentId: "browser",
          active: true,
          params: {
            tabs: [
              {
                id: "url:https://example.com",
                title: "example.com",
                contentType: "url",
                source: { kind: "url", url: "https://example.com" },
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
            id: "url:https://example.com",
            title: "example.com",
            contentType: "url",
            source: { kind: "url", url: "https://example.com" },
            mode: "preview",
            dirty: false,
            capabilities: {
              editable: false,
              annotatable: false,
              agentDrivable: true,
            },
          },
        ],
        activeTabId: "url:https://example.com",
      },
    });
  });
});
