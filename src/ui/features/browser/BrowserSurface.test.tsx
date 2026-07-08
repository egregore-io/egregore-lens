// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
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

  it("renders one main tab per document item without document subtabs", () => {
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

    expect(screen.getByRole("tablist", { name: "Browser items" })).toBeTruthy();
    expect(screen.queryByRole("tablist", { name: "Browser capabilities" })).toBeNull();
    expect(screen.queryByRole("tablist", { name: "Open browser pages" })).toBeNull();
    expect(screen.queryByRole("tablist", { name: "Open websites" })).toBeNull();
    expect(screen.getByRole("tab", { name: /report\.pdf/i })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "PDF" })).toBeNull();
  });

  it("renders subtabs only for the web main tab", () => {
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
            activeTabId: "url:https://example.com",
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

    expect(screen.getByRole("tablist", { name: "Browser items" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Web" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /report\.pdf/i })).toBeTruthy();
    expect(screen.getByRole("tablist", { name: "Open websites" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /example\.com/i })).toBeTruthy();
  });

  it("points empty browser surfaces to explorer opens", () => {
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

    expect(screen.getByText("No browser tab open")).toBeTruthy();
    expect(screen.getByText("Open browser-owned artifacts from Explorer.")).toBeTruthy();
  });

  it("renders a keyboard reachable open-in-new-pane affordance for every page tab", () => {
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

    screen.getByRole("button", { name: "Open report.pdf in new pane" }).click();
    expect(openSurface).toHaveBeenCalledWith({
      kind: "browser",
      title: "report.pdf",
      placement: "split",
      regionAffinity: "right",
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
        activeTabId: "path:/repo/report.pdf",
      },
    });
  });

  it("routes pdf tabs to the pdf viewer", () => {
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

    expect(screen.getByText("pdf.js viewer")).toBeTruthy();
  });
});
