// @vitest-environment jsdom
// a chat image thumbnail opens the conversation's image gallery in the
// shared OverlayHost instead of the file editor.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatStreamRow } from "@/lib/types";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { __resetOverlaysForTest, peekTopModalOverlay } from "@/stores/workbench/overlays/overlayStore";
import { __resetOverlayRegistryForTest } from "@/ui/workbench/overlays/overlayRegistry";
import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
import { ChatTurn } from "../rows/ChatTurn";
import { ChatImageGalleryContext, chatGalleryImagesFromRows, openChatImageGallery } from "./chatGalleryImages";

const { requestExplorerFileOpen, requestPaneActivation } = vi.hoisted(() => ({
  requestExplorerFileOpen: vi.fn(),
  requestPaneActivation: vi.fn(() => "rail-editor"),
}));

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation }));

const png = (name: string) => `data:image/png;base64,${btoa(name)}`;

function media(label: string, path: string) {
  return { media_kind: "image", mime_type: "image/png", label, path };
}

// Message order: a user message with two images, an agent message with one
// image attachment (plus a PDF that is not an image), then one more user image.
const rows: ChatStreamRow[] = [
  {
    kind: "message", id: "m1", role: "user", content: "two shots", timestamp: 1,
    metadata: { media_refs: [media("one.png", "/media/one"), media("two.png", "/media/two")] },
  },
  {
    kind: "message", id: "m2", role: "assistant", timestamp: 2,
    content: [
      "here it is",
      "",
      "Attachments:",
      "- wire.png: /home/me/Pictures/wire.png",
      "  thumbnail: /tmp/lens-image-attachments/wire-thumb.jpg",
      "- spec.pdf: /home/me/spec.pdf",
      "  thumbnail: /tmp/lens-image-attachments/spec-thumb.jpg",
    ].join("\n"),
  },
  {
    kind: "message", id: "m3", role: "user", content: "last", timestamp: 3,
    metadata: { media_refs: [media("four.png", "/media/four")] },
  },
];

function Transcript() {
  return (
    <ChatImageGalleryContext.Provider value={() => chatGalleryImagesFromRows(rows)}>
      {rows.map((row) =>
        row.kind === "message" ? (
          <div key={row.id} data-chat-row-id={row.id}>
            <ChatTurn role={row.role} content={row.content} timestamp={row.timestamp} metadata={row.metadata} />
          </div>
        ) : null,
      )}
      <OverlayHost />
    </ChatImageGalleryContext.Provider>
  );
}

const gallery = () => screen.queryByRole("dialog", { name: /^Image \d+ of \d+/ });
const galleryImage = () =>
  waitFor(() => {
    const image = document.querySelector<HTMLImageElement>(".lens-chat-gallery-image");
    if (!image) throw new Error("gallery image not loaded");
    return image;
  });
const shown = () => gallery()?.getAttribute("aria-label");

describe("chat image gallery", () => {
  beforeEach(() => {
    __resetOverlaysForTest();
    __resetOverlayRegistryForTest();
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: {
        readImageDataUrl: vi.fn(async (path: string) => png(path)),
        readToolImageThumbnail: vi.fn(async (path: string) => png(path)),
      },
    });
  });

  afterEach(() => {
    cleanup();
    __resetOverlaysForTest();
    __resetOverlayRegistryForTest();
    vi.clearAllMocks();
  });

  it("opens the gallery on a thumbnail click, not the editor", async () => {
    render(<Transcript />);
    fireEvent.click(screen.getByRole("button", { name: "Open attachment two.png" }));

    expect(shown()).toBe("Image 2 of 4: two.png");
    expect(requestExplorerFileOpen).not.toHaveBeenCalled();
    expect(requestPaneActivation).not.toHaveBeenCalled();
    expect((await galleryImage()).getAttribute("alt")).toBe("two.png");
    expect(screen.getByText("2 / 4")).toBeTruthy();
  });

  it("loads an attachment image at full size before the 256px thumbnail reader", async () => {
    const full = "data:image/png;base64,RlVMTA==";
    const bridge = window.lensElectron as unknown as Record<string, unknown>;
    bridge.readWorkspaceImageDataUrl = vi.fn(async () => full);
    render(<Transcript />);
    fireEvent.click(screen.getByRole("link", { name: "Open attachment wire.png" }));

    await waitFor(async () => expect((await galleryImage()).getAttribute("src")).toBe(full));
    expect(bridge.readWorkspaceImageDataUrl).toHaveBeenCalledWith("/home/me/Pictures/wire.png");
    expect(bridge.readToolImageThumbnail).not.toHaveBeenCalledWith("/home/me/Pictures/wire.png");
  });

  it("steps through the conversation's images in message order and wraps", () => {
    render(<Transcript />);
    fireEvent.click(screen.getByRole("link", { name: "Open attachment wire.png" }));
    expect(shown()).toBe("Image 3 of 4: wire.png");

    const next = () => fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    const prev = () => fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
    next();
    expect(shown()).toBe("Image 4 of 4: four.png");
    next();
    expect(shown()).toBe("Image 1 of 4: one.png");
    prev();
    expect(shown()).toBe("Image 4 of 4: four.png");

    act(() => { fireEvent.keyDown(window, { key: "ArrowLeft" }); });
    expect(shown()).toBe("Image 3 of 4: wire.png");
    act(() => { fireEvent.keyDown(window, { key: "ArrowRight" }); });
    act(() => { fireEvent.keyDown(window, { key: "ArrowRight" }); });
    expect(shown()).toBe("Image 1 of 4: one.png");
  });

  it("plays a video where a picture stands, and stops it when one moves on", async () => {
    const runtime = createTestRuntime();
    runtime.artifacts.registerArtifactRoot = vi.fn(async () => ({ scope: "project" as const, root: "/repo", port: 1 }));
    runtime.artifacts.artifactUrlForPath = vi.fn(async (_scope: string, path: string) => `http://127.0.0.1:1${path}`);
    render(<LensRuntimeProvider runtime={runtime}><OverlayHost /></LensRuntimeProvider>);
    const at = (name: string) => ({ key: name, label: name, source: "attachment" as const, localPath: `/repo/${name}` });
    act(() => openChatImageGallery([at("film.mp4"), at("wire.png")], 0));

    const film = await screen.findByLabelText("film.mp4");
    expect(film.getAttribute("src")).toBe("http://127.0.0.1:1/repo/film.mp4");
    fireEvent.click(film);
    expect(peekTopModalOverlay()).not.toBeNull();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.queryByLabelText("film.mp4")).toBeNull();
    expect((await galleryImage()).getAttribute("alt")).toBe("wire.png");
  });

  it("closes on Escape", () => {
    render(<Transcript />);
    fireEvent.click(screen.getByRole("button", { name: "Open attachment one.png" }));
    expect(gallery()).not.toBeNull();
    act(() => { fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }); });
    expect(gallery()).toBeNull();
    expect(peekTopModalOverlay()).toBeNull();
  });

  it("closes on a click outside the image, not on the image", async () => {
    render(<Transcript />);
    fireEvent.click(screen.getByRole("button", { name: "Open attachment four.png" }));
    const image = await galleryImage();
    fireEvent.click(image);
    expect(gallery()).not.toBeNull();
    fireEvent.click(screen.getByTestId("chat-gallery-stage"));
    expect(gallery()).toBeNull();
  });

  it("Open in Files closes the gallery and shows the picture in Files", () => {
    render(<Transcript />);
    fireEvent.click(screen.getByRole("link", { name: "Open attachment wire.png" }));
    fireEvent.click(screen.getByRole("button", { name: "Open in Files" }));

    expect(gallery()).toBeNull();
    expect(requestPaneActivation).toHaveBeenCalledExactlyOnceWith("files", { reveal: true, filesMode: "edit" });
    expect(requestExplorerFileOpen).toHaveBeenCalledExactlyOnceWith(
      "/home/me/Pictures/wire.png", { targetSurfaceId: "rail-editor" },
    );
  });

  it("a non-image attachment still opens straight in the editor", () => {
    render(<Transcript />);
    fireEvent.click(screen.getByRole("link", { name: "Open attachment spec.pdf" }));
    expect(gallery()).toBeNull();
    expect(requestExplorerFileOpen).toHaveBeenCalledExactlyOnceWith(
      "/home/me/spec.pdf", { targetSurfaceId: "rail-editor" },
    );
  });

  it("leaves ArrowLeft/ArrowRight to a focused video element and marks load failures as alerts", async () => {
    const runtime = createTestRuntime();
    runtime.artifacts.registerArtifactRoot = vi.fn(async () => ({ scope: "project" as const, root: "/repo", port: 1 }));
    runtime.artifacts.artifactUrlForPath = vi.fn(async (_scope: string, path: string) => `http://127.0.0.1:1${path}`);
    render(<LensRuntimeProvider runtime={runtime}><OverlayHost /></LensRuntimeProvider>);
    const at = (name: string) => ({ key: name, label: name, source: "attachment" as const, localPath: `/repo/${name}` });
    act(() => openChatImageGallery([at("film.mp4"), at("wire.png")], 0));

    const film = await screen.findByLabelText("film.mp4");
    fireEvent.keyDown(film, { key: "ArrowRight" });
    expect(screen.getByLabelText("film.mp4")).toBeTruthy();

    fireEvent.error(film);
    expect(screen.getByRole("alert")).toBeTruthy();
  });
});
