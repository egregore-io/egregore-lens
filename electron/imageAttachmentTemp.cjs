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

async function writeImageAttachmentTemp(input, { baseDir, allowedRoot }) {
  const extension = imageExtensionForAttachmentWrite(input?.mimeType);
  const bytes = bytesToBuffer(input?.bytes);
  if (bytes.length === 0) throw new Error("Image attachment is empty.");
  await fs.mkdir(baseDir, { recursive: true });
  await assertWriteBaseInAllowedRoot(baseDir, allowedRoot);
  const stem = safeFileStem(input?.name);
  const filePath = path.join(baseDir, `${stem}-${crypto.randomUUID()}.${extension}`);
  assertPathInsideBase(filePath, baseDir);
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

async function assertWriteBaseInAllowedRoot(baseDir, allowedRoot) {
  if (typeof allowedRoot !== "string" || !allowedRoot.trim()) return;
  await fs.mkdir(allowedRoot, { recursive: true });
  const realBase = await fs.realpath(baseDir);
  const realRoot = await fs.realpath(allowedRoot);
  if (!isPathInside(realBase, realRoot)) {
    throw new Error("Image attachment path is outside Lens temp storage.");
  }
}

function assertPathInsideBase(filePath, baseDir) {
  const resolvedFile = path.resolve(filePath);
  const resolvedBase = path.resolve(baseDir);
  if (!isPathInside(resolvedFile, resolvedBase)) {
    throw new Error("Image attachment path is outside Lens temp storage.");
  }
}

function isPathInside(filePath, rootPath) {
  const relative = path.relative(rootPath, filePath);
  return relative === "" || (!!relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}

module.exports = {
  assertWriteBaseInAllowedRoot,
  imageExtensionForAttachmentWrite,
  writeImageAttachmentTemp,
};
