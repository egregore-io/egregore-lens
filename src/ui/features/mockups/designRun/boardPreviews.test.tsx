// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoardPreviewRenderer, previewKey, useBoardPreview, type PreviewRequest } from "./boardPreviews";

const mobileDocument = vi.hoisted(() => vi.fn(async (_url: string, _signal: AbortSignal) => "<p>board page</p>"));
vi.mock("../MobileMockupFrame", () => ({ mobileDocument }));

function Probe({ request, wanted }: { request: PreviewRequest; wanted?: boolean }) {
  const preview = useBoardPreview(request, wanted);
  return <output data-testid="preview">{JSON.stringify({ src: preview.src, html: preview.html, failed: preview.failed })}</output>;
}

function Other({ request }: { request: PreviewRequest }) {
  useBoardPreview(request);
  return null;
}

const read = () => JSON.parse(screen.getByTestId("preview").textContent ?? "{}");

afterEach(() => {
  cleanup();
  delete (window as { lensElectron?: unknown }).lensElectron;
  mobileDocument.mockClear();
});

describe("board previews on the phone", () => {
  it("keeps the board's inlined page when the host serves the phone partition, and releases the mock-up", async () => {
    const mockupClose = vi.fn(async () => null);
    const mockupOpen = vi.fn(async () => ({ token: "t1", url: "https://lens-mockups.invalid/0123/home.html", partition: "lens-mobile" }));
    (window as { lensElectron?: unknown }).lensElectron = { mockupOpen, mockupClose };
    const request = { key: previewKey("/w/run/revisions/a1/home.html", undefined, 1360, 850), path: "/w/run/revisions/a1/home.html", width: 1360, height: 850 };
    render(<><Probe request={request} /><BoardPreviewRenderer /></>);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mockupOpen).toHaveBeenCalledWith({ filePath: "/w/run/revisions/a1/home.html" });
    expect(mobileDocument).toHaveBeenCalledWith("https://lens-mockups.invalid/0123/home.html", expect.any(AbortSignal), []);
    expect(read()).toEqual({ src: null, html: "<p>board page</p>", failed: false });
    expect(mockupClose).toHaveBeenCalledTimes(1);
    expect(mockupClose).toHaveBeenCalledWith("t1");
  });

  it("marks the board failed when the phone cannot read its page", async () => {
    mobileDocument.mockRejectedValueOnce(new Error("Mock-up unavailable"));
    const mockupClose = vi.fn(async () => null);
    const mockupOpen = vi.fn(async () => ({ token: "t2", url: "https://lens-mockups.invalid/0123/b.html", partition: "lens-mobile" }));
    (window as { lensElectron?: unknown }).lensElectron = { mockupOpen, mockupClose };
    const request = { key: previewKey("/w/run/revisions/b1/home.html", undefined, 390, 844), path: "/w/run/revisions/b1/home.html", width: 390, height: 844 };
    render(<><Probe request={request} /><BoardPreviewRenderer /></>);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(read()).toEqual({ src: null, html: null, failed: true });
    expect(mockupClose).toHaveBeenCalledTimes(1);
  });
});

describe("board previews on the desktop", () => {
  const picture = (size: number) => ({ resize() { return this; }, toDataURL: () => "data:," + "x".repeat(size), isEmpty: () => false });
  function open(name: string) {
    const mockupOpen = vi.fn(async ({ filePath }: { filePath: string }) => ({ token: filePath, url: `lens-mockup://${filePath}`, partition: "lens-mockups" }));
    (window as { lensElectron?: unknown }).lensElectron = { mockupOpen, mockupClose: vi.fn(async () => null) };
    return { key: previewKey(`/w/${name}.html`, undefined, 1360, 850), path: `/w/${name}.html`, width: 1360, height: 850 };
  }
  const guest = (sizes: number[]) => {
    const element = document.querySelector("webview") as HTMLElement & { capturePage?: () => Promise<unknown> };
    element.capturePage = vi.fn(async () => picture(sizes.length > 1 ? sizes.shift()! : sizes[0]!));
    return element;
  };
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("does not give up on a version that left the view while its picture was taken", async () => {
    const [request, other] = [open("left"), open("other")];
    const view = render(<><Probe request={request} /><BoardPreviewRenderer /></>);
    await pass(0);
    guest([20_000]).dispatchEvent(new Event("did-finish-load"));
    // Another version comes into view: its page replaces the one being pictured.
    view.rerender(<><Probe request={request} wanted={false} /><Other request={other} /><BoardPreviewRenderer /></>);
    await pass(1000);
    expect(read()).toMatchObject({ src: null, failed: false });
    view.rerender(<><Probe request={request} /><BoardPreviewRenderer /></>);
    await pass(0);
    guest([20_000]).dispatchEvent(new Event("did-finish-load"));
    await pass(400);
    expect(read()).toMatchObject({ failed: false });
    expect(read().src).toMatch(/^data:/);
  });

  it("takes one more picture of a page that starts empty", async () => {
    const request = open("animated");
    render(<><Probe request={request} /><BoardPreviewRenderer /></>);
    await pass(0);
    const element = guest([300, 20_000]);
    element.dispatchEvent(new Event("did-finish-load"));
    await pass(400);
    expect(read().src).toBeNull();
    await pass(2500);
    expect(read().src.length).toBeGreaterThan(20_000);
    expect(element.capturePage).toHaveBeenCalledTimes(2);
  });

  it("goes on to the next version when a page breaks, or never finishes", async () => {
    const [broken, stuck] = [open("broken"), open("stuck")];
    render(<><Probe request={broken} /><BoardPreviewRenderer /></>);
    await pass(0);
    document.querySelector("webview")!.dispatchEvent(Object.assign(new Event("did-fail-load"), { isMainFrame: false }));
    expect(read().failed).toBe(false);
    await act(async () => { document.querySelector("webview")!.dispatchEvent(new Event("render-process-gone")); });
    expect(read().failed).toBe(true);
    cleanup();
    render(<><Probe request={stuck} /><BoardPreviewRenderer /></>);
    await pass(0);
    await pass(19_000);
    expect(read().failed).toBe(false);
    await pass(2000);
    expect(read().failed).toBe(true);
  });
});
