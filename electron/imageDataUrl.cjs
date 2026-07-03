const fs = require("node:fs");
const path = require("node:path");

const IMAGE_MIME_BY_EXT = new Map([
  [".gif", "image/gif"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
]);

const SUPPORTED_IMAGE_MIME_TYPES = new Set(IMAGE_MIME_BY_EXT.values());

function imageMimeTypeForDataUrlRead(filePath, mimeType) {
  const normalizedMime = typeof mimeType === "string" ? mimeType.trim().toLowerCase() : "";
  if (normalizedMime) {
    if (!SUPPORTED_IMAGE_MIME_TYPES.has(normalizedMime)) {
      throw new Error("Unsupported image format.");
    }
    return normalizedMime;
  }
  const ext = typeof filePath === "string" ? path.extname(filePath).toLowerCase() : "";
  const inferred = IMAGE_MIME_BY_EXT.get(ext);
  if (!inferred) {
    throw new Error("Unsupported image format.");
  }
  return inferred;
}

async function readImageDataUrl(filePath, options = {}) {
  if (typeof filePath !== "string" || !filePath) {
    throw new Error("Image path is required.");
  }
  const mimeType = imageMimeTypeForDataUrlRead(filePath, options.mimeType);
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile()) {
    throw new Error("Image path is not a file.");
  }
  const maxBytes = Number.isFinite(options.maxBytes) ? Number(options.maxBytes) : 25_000_000;
  if (stat.size > maxBytes) {
    throw new Error("Image is too large to preview.");
  }
  const bytes = await fs.promises.readFile(filePath);
  return `data:${mimeType};base64,${bytes.toString("base64")}`;
}

module.exports = {
  IMAGE_MIME_BY_EXT,
  imageMimeTypeForDataUrlRead,
  readImageDataUrl,
};
