// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatImageThumbnail } from "./ChatImageThumbnail";

describe("ChatImageThumbnail", () => {
  afterEach(() => cleanup());

  beforeEach(() => {
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: undefined,
    });
  });

  it("renders direct image URLs immediately", () => {
    render(
      <ChatImageThumbnail
        image={{
          label: "diagram.png",
          src: "data:image/png;base64,abc123",
        }}
      />,
    );

    const image = screen.getByAltText("diagram.png");
    expect(image.className).toContain("lens-chat-user-media-thumb");
    expect(image.getAttribute("src")).toBe("data:image/png;base64,abc123");
  });

  it("loads extensionless local media blobs through the Electron image bridge", async () => {
    const readImageDataUrl = vi.fn().mockResolvedValue("data:image/png;base64,abc123");
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: {
        readImageDataUrl,
      },
    });

    render(
      <ChatImageThumbnail
        image={{
          label: "diagram.png",
          localPath: "/tmp/session/media/blobs/extensionless-sha",
          mimeType: "image/png",
        }}
      />,
    );

    await waitFor(() => {
      expect(readImageDataUrl).toHaveBeenCalledWith(
        "/tmp/session/media/blobs/extensionless-sha",
        "image/png",
      );
    });
    expect((await screen.findByAltText("diagram.png")).getAttribute("src")).toBe(
      "data:image/png;base64,abc123",
    );
  });

  it("shows 'Image no longer available' instead of an error when a pruned attachment is missing", async () => {
    const readImageDataUrl = vi.fn().mockRejectedValue(new Error("ENOENT: no such file or directory"));
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: {
        readImageDataUrl,
      },
    });

    render(
      <ChatImageThumbnail
        image={{
          label: "old-screenshot.png",
          localPath: "/home/me/.local/state/lens/attachments/old-screenshot.png",
          mimeType: "image/png",
        }}
      />,
    );

    expect(await screen.findByText("Image no longer available")).toBeTruthy();
    expect(screen.queryByAltText("old-screenshot.png")).toBeNull();
  });
});
