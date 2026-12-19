const fs = require("node:fs");
const path = require("node:path");

const IMAGE_MIME_BY_EXT = new Map([
  [".apng", "image/apng"],
  [".avif", "image/avif"],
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
  await assertAllowedImageReadPath(filePath, options);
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

async function assertAllowedImageReadPath(filePath, options = {}) {
  const roots = [];
  const singular = stringOption(options.attachmentsRoot);
  if (singular) roots.push(singular);
  if (Array.isArray(options.attachmentsRoots)) {
    for (const candidate of options.attachmentsRoots) {
      const normalized = stringOption(candidate);
      if (normalized && !roots.includes(normalized)) roots.push(normalized);
    }
  }
  const sessionsRoot = stringOption(options.sessionsRoot);
  if (roots.length === 0 && !sessionsRoot) return;

  const realFile = await fs.promises.realpath(filePath);
  for (const attachmentsRoot of roots) {
    const realAttachmentsRoot = await maybeRealpath(attachmentsRoot);
    if (realAttachmentsRoot && isPathInside(realFile, realAttachmentsRoot)) {
      return;
    }
  }
  if (sessionsRoot) {
    const realSessionsRoot = await maybeRealpath(sessionsRoot);
    if (realSessionsRoot && isSessionMediaBlobPath(realFile, realSessionsRoot)) {
      return;
    }
  }
  throw new Error("Image path is outside Lens image storage.");
}

async function maybeRealpath(value) {
  try {
    return await fs.promises.realpath(value);
  } catch {
    return null;
  }
}

function stringOption(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function isPathInside(filePath, rootPath) {
  const relative = path.relative(rootPath, filePath);
  return relative === "" || (!!relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}

function isSessionMediaBlobPath(filePath, sessionsRoot) {
  if (!isPathInside(filePath, sessionsRoot)) return false;
  const relative = path.relative(sessionsRoot, filePath);
  const parts = relative.split(path.sep);
  return parts.length === 4 && parts[1] === "media" && parts[2] === "blobs" && !!parts[3];
}

// Files and tool chips may preview an explicitly opened local image. Unlike
// attachment storage reads this is not root-scoped: the workspace read path
// already selected the file. The result remains extension-whitelisted, size
// capped, and internalized as a data URL (never a file:// renderer escape).
async function readWorkspaceImageDataUrl(filePath, options = {}) {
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
  assertAllowedImageReadPath,
  imageMimeTypeForDataUrlRead,
  readImageDataUrl,
  readWorkspaceImageDataUrl,
};
