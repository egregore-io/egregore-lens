// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardPreviewRenderer, previewKey, useBoardPreview, type PreviewRequest } from "./boardPreviews";

const mobileDocument = vi.hoisted(() => vi.fn(async (_url: string, _signal: AbortSignal) => "<p>board page</p>"));
vi.mock("../MobileMockupFrame", () => ({ mobileDocument }));

function Probe({ request }: { request: PreviewRequest }) {
  const preview = useBoardPreview(request);
  return <output data-testid="preview">{JSON.stringify({ src: preview.src, html: preview.html, failed: preview.failed })}</output>;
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
