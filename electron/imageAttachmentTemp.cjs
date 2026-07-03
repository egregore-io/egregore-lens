const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

const IMAGE_EXTENSION_BY_MIME = new Map([
  ["image/gif", "gif"],
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
]);

function imageExtensionForAttachmentWrite(mimeType) {
  const normalized = typeof mimeType === "string" ? mimeType.toLowerCase() : "";
  const extension = IMAGE_EXTENSION_BY_MIME.get(normalized);
  if (!extension) throw new Error("Unsupported image format.");
  return extension;
}

async function writeImageAttachmentTemp(input, { baseDir }) {
  const extension = imageExtensionForAttachmentWrite(input?.mimeType);
  const bytes = bytesToBuffer(input?.bytes);
  if (bytes.length === 0) throw new Error("Image attachment is empty.");
  await fs.mkdir(baseDir, { recursive: true });
  const stem = safeFileStem(input?.name);
  const filePath = path.join(baseDir, `${stem}-${crypto.randomUUID()}.${extension}`);
  await fs.writeFile(filePath, bytes);
  return filePath;
}

function bytesToBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof ArrayBuffer) return Buffer.from(bytes);
  if (ArrayBuffer.isView(bytes)) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (Array.isArray(bytes)) return Buffer.from(bytes);
  throw new Error("Image attachment bytes are missing.");
}

function safeFileStem(name) {
  const raw = typeof name === "string" && name.trim() ? name.trim() : "image";
  const base = path.basename(raw).replace(/\.[^/.]+$/, "");
  const safe = base.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return safe || "image";
}

module.exports = {
  imageExtensionForAttachmentWrite,
  writeImageAttachmentTemp,
};
