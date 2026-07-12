// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { ImageFileViewer } from "./ImageFileViewer";

const file = {
  path: "/tmp/egregore-lens/attachments/proof.png",
  contents: "",
  lines: 0,
  tokens: 0,
  size_bytes: 128,
  binary: true,
} as WorkspaceFileReadResult;

describe("ImageFileViewer", () => {
  afterEach(() => {
    cleanup();
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: undefined,
    });
  });

  it("renders the original image through the bounded workspace image bridge", async () => {
    const readWorkspaceImageDataUrl = vi
      .fn()
      .mockResolvedValue("data:image/png;base64,AAAA");
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: { readWorkspaceImageDataUrl },
    });

    render(<ImageFileViewer file={file} />);

    expect(screen.getByRole("status", { name: "Loading proof.png" })).toBeTruthy();
    await waitFor(() => {
      expect(readWorkspaceImageDataUrl).toHaveBeenCalledWith(file.path);
    });
    expect((await screen.findByAltText("proof.png")).getAttribute("src")).toBe(
      "data:image/png;base64,AAAA",
    );
  });

  it("fails visibly when the local image cannot be read", async () => {
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: {
        readWorkspaceImageDataUrl: vi
          .fn()
          .mockRejectedValue(new Error("Image is too large to preview.")),
      },
    });

    render(<ImageFileViewer file={file} />);

    expect((await screen.findByRole("alert")).textContent).toContain(
      "Image is too large to preview.",
    );
  });
});
