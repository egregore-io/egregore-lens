export const DEFAULT_IMAGE_MAX_LONG_SIDE = 1568;
export const DEFAULT_IMAGE_JPEG_QUALITY = 0.82;
export const DEFAULT_SMALL_PNG_MAX_BYTES = 750_000;

type CompressibleBitmap = {
  close?: () => void;
  height: number;
  width: number;
};

type AttachmentCanvas = {
  drawImage: (image: CompressibleBitmap, x: number, y: number, width: number, height: number) => void;
  fill?: (color: string) => void;
  toBlob: (mimeType: string, quality: number) => Promise<Blob>;
};

export type ImageCompressionOptions = {
  createCanvas?: (width: number, height: number) => AttachmentCanvas;
  createImageBitmap?: (blob: Blob) => Promise<CompressibleBitmap>;
  jpegQuality?: number;
  maxLongSide?: number;
  smallPngMaxBytes?: number;
};

export type CompressedImageAttachment = {
  blob: Blob;
  bytes: number;
  compressed: boolean;
  height: number;
  mimeType: string;
  name: string;
  originalBytes: number;
  originalHeight: number;
  originalMimeType: string;
  originalWidth: number;
  width: number;
};

export async function compressImageForAttachment(
  file: File,
  options: ImageCompressionOptions = {},
): Promise<CompressedImageAttachment> {
  const createBitmap = options.createImageBitmap ?? defaultCreateImageBitmap;
  const bitmap = await createBitmap(file);
  try {
    const originalWidth = bitmap.width;
    const originalHeight = bitmap.height;
    const maxLongSide = options.maxLongSide ?? DEFAULT_IMAGE_MAX_LONG_SIDE;
    const scale = Math.min(1, maxLongSide / Math.max(originalWidth, originalHeight));
    const width = Math.max(1, Math.round(originalWidth * scale));
    const height = Math.max(1, Math.round(originalHeight * scale));
    const originalMimeType = normalizeImageMimeType(file.type);
    const smallPngMaxBytes = options.smallPngMaxBytes ?? DEFAULT_SMALL_PNG_MAX_BYTES;

    if (
      originalMimeType === "image/png" &&
      scale === 1 &&
      file.size <= smallPngMaxBytes
    ) {
      return {
        blob: file,
        bytes: file.size,
        compressed: false,
        height,
        mimeType: "image/png",
        name: file.name || "image.png",
        originalBytes: file.size,
        originalHeight,
        originalMimeType,
        originalWidth,
        width,
      };
    }

    const canvas = (options.createCanvas ?? createDomCanvas)(width, height);
    canvas.fill?.("#fff");
    canvas.drawImage(bitmap, 0, 0, width, height);
    const mimeType = "image/jpeg";
    const blob = await canvas.toBlob(
      mimeType,
      options.jpegQuality ?? DEFAULT_IMAGE_JPEG_QUALITY,
    );
    return {
      blob,
      bytes: blob.size,
      compressed: true,
      height,
      mimeType,
      name: replaceImageExtension(file.name || "image", "jpg"),
      originalBytes: file.size,
      originalHeight,
      originalMimeType,
      originalWidth,
      width,
    };
  } finally {
    bitmap.close?.();
  }
}

function normalizeImageMimeType(mimeType: string | undefined): string {
  const normalized = mimeType?.toLowerCase() ?? "";
  return normalized || "application/octet-stream";
}

function replaceImageExtension(name: string, extension: string): string {
  const normalized = name.trim() || "image";
  const base = normalized.replace(/\.[^./\\]+$/, "");
  return `${base}.${extension}`;
}

async function defaultCreateImageBitmap(blob: Blob): Promise<CompressibleBitmap> {
  if (typeof globalThis.createImageBitmap !== "function") {
    throw new Error("Image compression is not available in this environment.");
  }
  return globalThis.createImageBitmap(blob);
}

function createDomCanvas(width: number, height: number): AttachmentCanvas {
  if (typeof document === "undefined") {
    throw new Error("Image compression requires a browser canvas.");
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("Image compression could not create a canvas context.");
  }
  return {
    drawImage: (image, x, y, drawWidth, drawHeight) => {
      context.drawImage(
        image as unknown as CanvasImageSource,
        x,
        y,
        drawWidth,
        drawHeight,
      );
    },
    fill: (color) => {
      context.fillStyle = color;
      context.fillRect(0, 0, width, height);
    },
    toBlob: (mimeType, quality) =>
      new Promise((resolve, reject) => {
        canvas.toBlob(
          (blob) => {
            if (blob) {
              resolve(blob);
              return;
            }
            reject(new Error("Image compression failed."));
          },
          mimeType,
          quality,
        );
      }),
  };
}
