// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { requestMockupOpen } from "@/stores/workbench/mockups";
import { MockupsSurface, mockupFolder, mockupName, stepZoom } from "./MockupsSurface";

const contract = { identity: { surfaceId: "surface-mockups" } } as unknown as PaneContributionRenderProps["contract"];
const INTERNAL = "https://lens-mockups.invalid/0123/notify-settings.html";

type Bridge = NonNullable<Window["lensElectron"]>;
let mockupOpen: ReturnType<typeof vi.fn>;
let mockupClose: ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockupOpen = vi.fn(async () => ({ token: "0123", url: INTERNAL, partition: "lens-mockups", scripts: false }));
  mockupClose = vi.fn(async () => undefined);
  window.lensElectron = { mockupOpen, mockupClose } as unknown as Bridge;
});

afterEach(() => {
  cleanup();
  delete (window as { lensElectron?: unknown }).lensElectron;
});

async function openMockup(path: string, targetSurfaceId = "surface-mockups") {
  await act(async () => {
    requestMockupOpen(path, { ticketId: "T-1040", targetSurfaceId });
  });
}

describe("MockupsSurface (C47)", () => {
  it("waits for a mock-up, then shows it served by Lens on its own partition", async () => {
    render(<MockupsSurface active contract={contract} />);
    expect(screen.getByText("Open a mock-up from a chat, a ticket or Files.")).toBeTruthy();
    await openMockup("/work/topic-mockups/notify-settings.html");
    const view = await screen.findByTestId("mockups-webview");
    expect(mockupOpen).toHaveBeenCalledWith({ filePath: "/work/topic-mockups/notify-settings.html" });
    expect(view.getAttribute("partition")).toBe("lens-mockups");
    expect(view.getAttribute("src")).toBe(INTERNAL);
    expect(screen.getByText("Sandboxed")).toBeTruthy();
  });

  it("never shows an address, host or port as text", async () => {
    const { container } = render(<MockupsSurface active contract={contract} />);
    await openMockup("/work/topic-mockups/notify-settings.html");
    await screen.findByTestId("mockups-webview");
    expect(container.textContent ?? "").not.toMatch(/https?:|lens-mockups\.invalid|localhost|127\.0\.0\.1/);
  });

  it("ignores a request aimed at another Mock-ups pane", async () => {
    render(<MockupsSurface active contract={contract} />);
    await openMockup("/work/mockups/a.html", "surface-other");
    expect(mockupOpen).not.toHaveBeenCalled();
    expect(screen.getByText("Open a mock-up from a chat, a ticket or Files.")).toBeTruthy();
  });

  it("releases the served mock-up when the pane closes", async () => {
    const { unmount } = render(<MockupsSurface active contract={contract} />);
    await openMockup("/work/mockups/a.html");
    await screen.findByTestId("mockups-webview");
    unmount();
    expect(mockupClose).toHaveBeenCalledWith("0123");
  });

  it("says plainly when the desktop bridge is missing", async () => {
    delete (window as { lensElectron?: unknown }).lensElectron;
    render(<MockupsSurface active contract={contract} />);
    await openMockup("/work/mockups/a.html");
    expect((await screen.findByRole("alert")).textContent).toBe("Mock-ups open in the Lens desktop app.");
  });
});

describe("mock-up names and zoom", () => {
  it("names a mock-up by its file and folder", () => {
    expect(mockupName("/a/topic-mockups/notify-settings.html")).toBe("notify-settings");
    expect(mockupFolder("/a/topic-mockups/notify-settings.html")).toBe("topic-mockups");
  });

  it("steps zoom from Fit and stops at the ends", () => {
    expect(stepZoom("fit", 1)).toBe(1.1);
    expect(stepZoom("fit", -1)).toBe(0.9);
    expect(stepZoom(2, 1)).toBe(2);
    expect(stepZoom(0.5, -1)).toBe(0.5);
  });
});

