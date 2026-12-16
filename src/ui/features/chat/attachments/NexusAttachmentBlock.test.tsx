// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NexusAttachmentCards } from "./NexusAttachmentBlock";
import { __resetOverlaysForTest, peekTopModalOverlay } from "@/stores/workbench/overlays/overlayStore";

const { requestExplorerFileOpen, requestPaneActivation } = vi.hoisted(() => ({
  requestExplorerFileOpen: vi.fn(),
  requestPaneActivation: vi.fn(() => "rail-editor"),
}));

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation }));

describe("NexusAttachmentCards", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    __resetOverlaysForTest();
  });

  it("opens an image attachment in the gallery with its full path; the thumbnail is display-only", async () => {
    const readToolImageThumbnail = vi
      .fn()
      .mockResolvedValue("data:image/jpeg;base64,AAAA");
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: { readToolImageThumbnail },
    });

    render(
      <NexusAttachmentCards
        attachments={[
          {
            label: "image.png",
            path: "/tmp/egregore-lens/attachments/image.png",
            thumbPath: "/tmp/egregore-lens/attachments/image-thumb.jpg",
          },
        ]}
      />,
    );

    await waitFor(() => {
      expect(readToolImageThumbnail).toHaveBeenCalledWith(
        "/tmp/egregore-lens/attachments/image-thumb.jpg",
      );
    });

    fireEvent.click(screen.getByRole("link", { name: "Open attachment image.png" }));

    // T-1619: images open the gallery, not the editor.
    expect(requestExplorerFileOpen).not.toHaveBeenCalled();
    expect(peekTopModalOverlay()?.ref).toMatchObject({
      kind: "chat-image-gallery",
      index: 0,
      images: [{
        label: "image.png",
        localPath: "/tmp/egregore-lens/attachments/image.png",
        thumbPath: "/tmp/egregore-lens/attachments/image-thumb.jpg",
      }],
    });
  });

  it("still opens a non-image attachment in the rail Editor", () => {
    render(
      <NexusAttachmentCards
        attachments={[
          {
            label: "notes.pdf",
            path: "/tmp/egregore-lens/attachments/notes.pdf",
            thumbPath: "/tmp/egregore-lens/attachments/notes-thumb.jpg",
          },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("link", { name: "Open attachment notes.pdf" }));
    expect(requestPaneActivation).toHaveBeenCalledExactlyOnceWith("files", { reveal: true, filesMode: "edit" });
    expect(requestExplorerFileOpen).toHaveBeenCalledExactlyOnceWith(
      "/tmp/egregore-lens/attachments/notes.pdf", { targetSurfaceId: "rail-editor" },
    );
    expect(peekTopModalOverlay()).toBeNull();
  });
});
