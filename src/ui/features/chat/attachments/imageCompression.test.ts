import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_IMAGE_JPEG_QUALITY,
  DEFAULT_IMAGE_MAX_LONG_SIDE,
  compressImageForAttachment,
} from "./imageCompression";

describe("compressImageForAttachment", () => {
  it("downscales oversized images and re-encodes them as JPEG", async () => {
    const image = {
      close: vi.fn(),
      height: 2000,
      width: 4000,
    };
    const canvas = {
      drawImage: vi.fn(),
      fill: vi.fn(),
      toBlob: vi.fn().mockResolvedValue(new Blob(["jpeg"], { type: "image/jpeg" })),
    };
    const createCanvas = vi.fn().mockReturnValue(canvas);
    const file = new File(["oversized"], "diagram.png", { type: "image/png" });

    const result = await compressImageForAttachment(file, {
      createCanvas,
      createImageBitmap: vi.fn().mockResolvedValue(image),
    });

    expect(createCanvas).toHaveBeenCalledWith(1568, 784);
    expect(canvas.fill).toHaveBeenCalledWith("#fff");
    expect(canvas.drawImage).toHaveBeenCalledWith(image, 0, 0, 1568, 784);
    expect(canvas.toBlob).toHaveBeenCalledWith("image/jpeg", DEFAULT_IMAGE_JPEG_QUALITY);
    expect(image.close).toHaveBeenCalled();
    expect(result).toMatchObject({
      bytes: 4,
      compressed: true,
      height: 784,
      mimeType: "image/jpeg",
      name: "diagram.jpg",
      originalBytes: file.size,
      originalHeight: 2000,
      originalMimeType: "image/png",
      originalWidth: 4000,
      width: DEFAULT_IMAGE_MAX_LONG_SIDE,
    });
    expect(result.blob.type).toBe("image/jpeg");
  });

  it("keeps already-small PNGs without re-encoding", async () => {
    const image = {
      close: vi.fn(),
      height: 360,
      width: 640,
    };
    const createCanvas = vi.fn();
    const file = new File(["small-png"], "small.png", { type: "image/png" });

    const result = await compressImageForAttachment(file, {
      createCanvas,
      createImageBitmap: vi.fn().mockResolvedValue(image),
    });

    expect(createCanvas).not.toHaveBeenCalled();
    expect(image.close).toHaveBeenCalled();
    expect(result).toMatchObject({
      blob: file,
      bytes: file.size,
      compressed: false,
      height: 360,
      mimeType: "image/png",
      name: "small.png",
      originalBytes: file.size,
      originalHeight: 360,
      originalMimeType: "image/png",
      originalWidth: 640,
      width: 640,
    });
  });

  it("re-encodes PNGs that are small in dimensions but too large in bytes", async () => {
    const image = {
      close: vi.fn(),
      height: 512,
      width: 512,
    };
    const canvas = {
      drawImage: vi.fn(),
      fill: vi.fn(),
      toBlob: vi.fn().mockResolvedValue(new Blob(["jpeg"], { type: "image/jpeg" })),
    };
    const file = new File(["not-small-enough"], "scan.png", { type: "image/png" });

    const result = await compressImageForAttachment(file, {
      createCanvas: vi.fn().mockReturnValue(canvas),
      createImageBitmap: vi.fn().mockResolvedValue(image),
      smallPngMaxBytes: 1,
    });

    expect(result).toMatchObject({
      compressed: true,
      mimeType: "image/jpeg",
      name: "scan.jpg",
    });
    expect(canvas.toBlob).toHaveBeenCalledWith("image/jpeg", DEFAULT_IMAGE_JPEG_QUALITY);
  });
});
