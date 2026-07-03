import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdtemp, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { imageMimeTypeForDataUrlRead, readImageDataUrl } = require(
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

  it("falls back to the file extension when no MIME override is provided", () => {
    expect(imageMimeTypeForDataUrlRead("/tmp/cat.webp")).toBe("image/webp");
  });

  it("rejects unsupported MIME overrides", () => {
    expect(() =>
      imageMimeTypeForDataUrlRead("/tmp/extensionless", "image/svg+xml"),
    ).toThrow("Unsupported image format.");
  });
});
