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
  // T-1893 r2: Verify containment and reject symlinks BEFORE any mkdir or chmod.
  const safeBaseDir = await ensureWriteBaseInAllowedRoot(baseDir, allowedRoot);
  const stem = safeFileStem(input?.name);
  const filePath = path.join(safeBaseDir, `${stem}-${crypto.randomUUID()}.${extension}`);
  assertPathInsideBase(filePath, safeBaseDir);
  await fs.writeFile(filePath, bytes, { mode: 0o600, flag: "wx" });
  await fs.chmod(filePath, 0o600).catch(() => undefined);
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

async function ensureWriteBaseInAllowedRoot(baseDir, allowedRoot) {
  if (typeof allowedRoot !== "string" || !allowedRoot.trim()) {
    await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
    await fs.chmod(baseDir, 0o700).catch(() => undefined);
    return baseDir;
  }
  await fs.mkdir(allowedRoot, { recursive: true, mode: 0o700 });
  const realRoot = await fs.realpath(allowedRoot);
  const resolvedRoot = path.resolve(allowedRoot);
  const resolvedBase = path.resolve(baseDir);

  let rel = null;
  if (isPathInside(resolvedBase, resolvedRoot)) {
    rel = path.relative(resolvedRoot, resolvedBase);
  } else if (isPathInside(resolvedBase, realRoot)) {
    rel = path.relative(realRoot, resolvedBase);
  } else {
    throw new Error("Image attachment path is outside Lens temp storage.");
  }

  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let current = realRoot;
  for (const seg of segments) {
    current = path.join(current, seg);
    let existing = null;
    try {
      existing = await fs.lstat(current);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new Error("Image attachment path is outside Lens temp storage.");
      }
    } else {
      await fs.mkdir(current, { mode: 0o700 });
    }
    await fs.chmod(current, 0o700).catch(() => undefined);
  }

  const realBase = await fs.realpath(current);
  if (!isPathInside(realBase, realRoot)) {
    throw new Error("Image attachment path is outside Lens temp storage.");
  }
  return realBase;
}

async function assertWriteBaseInAllowedRoot(baseDir, allowedRoot) {
  if (typeof allowedRoot !== "string" || !allowedRoot.trim()) return;
  await fs.mkdir(allowedRoot, { recursive: true, mode: 0o700 });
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
