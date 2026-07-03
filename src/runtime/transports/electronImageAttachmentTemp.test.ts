import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdtemp, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { imageExtensionForAttachmentWrite, writeImageAttachmentTemp } = require(
  "../../../electron/imageAttachmentTemp.cjs",
);

describe("Electron image attachment temp writer", () => {
  it("writes validated image bytes to a safe temp path", async () => {
    const baseDir = await mkdtemp(path.join(tmpdir(), "lens-image-attachment-"));
    const bytes = new TextEncoder().encode("jpeg-bytes").buffer;

    const filePath = await writeImageAttachmentTemp(
      {
        bytes,
        mimeType: "image/jpeg",
        name: "../cat photo.png",
      },
      { baseDir },
    );

    expect(filePath.startsWith(baseDir)).toBe(true);
    expect(path.basename(filePath)).toMatch(/^cat-photo-[\w-]+\.jpg$/);
    await expect(readFile(filePath, "utf8")).resolves.toBe("jpeg-bytes");
  });

  it("rejects unsupported image MIME types", () => {
    expect(() => imageExtensionForAttachmentWrite("image/svg+xml")).toThrow(
      "Unsupported image format.",
    );
  });

  it("refuses to write outside the configured Lens temp root", async () => {
    const allowedRoot = await mkdtemp(path.join(tmpdir(), "lens-temp-root-"));
    const outsideBase = await mkdtemp(path.join(tmpdir(), "outside-attachments-"));
    const bytes = new TextEncoder().encode("jpeg-bytes").buffer;

    await expect(
      writeImageAttachmentTemp(
        {
          bytes,
          mimeType: "image/jpeg",
          name: "cat.jpg",
        },
        { baseDir: outsideBase, allowedRoot },
      ),
    ).rejects.toThrow("Image attachment path is outside Lens temp storage.");
  });
});
