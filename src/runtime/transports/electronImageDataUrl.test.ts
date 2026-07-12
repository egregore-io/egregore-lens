import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const {
  imageMimeTypeForDataUrlRead,
  readImageDataUrl,
  readWorkspaceImageDataUrl,
} = require(
  "../../../electron/imageDataUrl.cjs",
);

describe("Electron image data URL reader", () => {
  it("uses a validated MIME override for extensionless media blobs", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "lens-image-data-url-"));
    const filePath = path.join(dir, "extensionless-sha");
    await writeFile(filePath, Buffer.from("png-bytes"));

    const result = await readImageDataUrl(filePath, {
      maxBytes: 1024,
      mimeType: "image/png",
    });

    expect(result).toBe("data:image/png;base64,cG5nLWJ5dGVz");
  });

  it("allows extensionless session media blobs when scoped to the sessions root", async () => {
    const sessionsRoot = await mkdtemp(path.join(tmpdir(), "lens-sessions-"));
    const blobDir = path.join(sessionsRoot, "session-1", "media", "blobs");
    await mkdir(blobDir, { recursive: true });
    const filePath = path.join(blobDir, "sha256abcdef");
    await writeFile(filePath, Buffer.from("jpeg-bytes"));

    const result = await readImageDataUrl(filePath, {
      maxBytes: 1024,
      mimeType: "image/jpeg",
      sessionsRoot,
    });

    expect(result).toBe("data:image/jpeg;base64,anBlZy1ieXRlcw==");
  });

  it("rejects reads outside temp attachments and session media roots", async () => {
    const sessionsRoot = await mkdtemp(path.join(tmpdir(), "lens-sessions-"));
    const attachmentsRoot = await mkdtemp(path.join(tmpdir(), "lens-attachments-"));
    const outside = path.join(await mkdtemp(path.join(tmpdir(), "outside-images-")), "cat.png");
    await writeFile(outside, Buffer.from("png-bytes"));

    await expect(
      readImageDataUrl(outside, {
        maxBytes: 1024,
        mimeType: "image/png",
        sessionsRoot,
        attachmentsRoot,
      }),
    ).rejects.toThrow("Image path is outside Lens image storage.");
  });

  it("falls back to the file extension when no MIME override is provided", () => {
    expect(imageMimeTypeForDataUrlRead("/tmp/cat.webp")).toBe("image/webp");
    expect(imageMimeTypeForDataUrlRead("/tmp/cat.apng")).toBe("image/apng");
    expect(imageMimeTypeForDataUrlRead("/tmp/cat.avif")).toBe("image/avif");
  });

  it("internalizes an explicitly opened workspace image", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "lens-workspace-image-"));
    const filePath = path.join(dir, "proof.png");
    await writeFile(filePath, Buffer.from("workspace-image"));

    await expect(
      readWorkspaceImageDataUrl(filePath, { maxBytes: 1024 }),
    ).resolves.toBe("data:image/png;base64,d29ya3NwYWNlLWltYWdl");
  });

  it("rejects unsupported MIME overrides", () => {
    expect(() =>
      imageMimeTypeForDataUrlRead("/tmp/extensionless", "image/svg+xml"),
    ).toThrow("Unsupported image format.");
  });
});
