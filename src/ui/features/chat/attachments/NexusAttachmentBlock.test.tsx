// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NexusAttachmentCards } from "./NexusAttachmentBlock";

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
  });

  it("sends the full image path to the admitted rail Editor; the thumbnail is display-only", async () => {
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

    expect(requestPaneActivation).toHaveBeenCalledExactlyOnceWith("files", { slot: "right", reveal: true, filesMode: "edit" });
    expect(requestExplorerFileOpen).toHaveBeenCalledExactlyOnceWith(
      "/tmp/egregore-lens/attachments/image.png", { targetSurfaceId: "rail-editor" },
    );
  });
});
