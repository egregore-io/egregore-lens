const { createHash, randomUUID } = require("node:crypto");
const { constants } = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");

const MAX_EDGE = 1600;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_SOURCE_PIXELS = 64 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const INACCESSIBLE = "There is no visible review document to capture.";

/** Renderer bounds are client CSS pixels. Electron's clip is in DIPs, and
 * capturePage itself accounts for the physical screen scale. Round inwards
 * so even fractional clip edges don't include neighbouring UI pixels. */
function clipReviewSnapshot(bounds, viewport, zoomFactor) {
  const { x, y, width, height } = bounds ?? {};
  if (![x, y, width, height, viewport?.width, viewport?.height, zoomFactor].every(Number.isFinite) ||
      width <= 0 || height <= 0 || viewport.width <= 0 || viewport.height <= 0 || zoomFactor <= 0) {
    throw new Error("Invalid review document bounds.");
  }
  const edges = [x * zoomFactor, y * zoomFactor, (x + width) * zoomFactor, (y + height) * zoomFactor];
  if (!edges.every(Number.isFinite)) throw new Error("Invalid review document bounds.");
  const left = Math.ceil(Math.max(0, edges[0]));
  const top = Math.ceil(Math.max(0, edges[1]));
  const right = Math.floor(Math.min(viewport.width, edges[2]));
  const bottom = Math.floor(Math.min(viewport.height, edges[3]));
  if (right <= left || bottom <= top) throw new Error(INACCESSIBLE);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function pngSize(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE) ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR") {
    throw new Error("The review capture did not produce a PNG image.");
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width === 0 || height === 0) throw new Error(INACCESSIBLE);
  return { width, height };
}

function encodeReviewSnapshot(image) {
  if (!image || image.isEmpty()) throw new Error(INACCESSIBLE);
  const { width, height } = image.getSize();
  if (![width, height].every(Number.isSafeInteger) || width <= 0 || height <= 0 ||
      width * height > MAX_SOURCE_PIXELS) {
    throw new Error("The review capture is too large to process.");
  }
  const sourceEdge = Math.max(width, height);
  let edge = Math.min(sourceEdge, MAX_EDGE);
  for (let attempt = 0; attempt < 6; attempt++) {
    const scale = edge / sourceEdge;
    const resized = edge === sourceEdge ? image : image.resize({
      width: Math.max(1, Math.floor(width * scale)),
      height: Math.max(1, Math.floor(height * scale)),
      quality: "best",
    });
    const bytes = resized.toPNG({ scaleFactor: 1 });
    const size = pngSize(bytes);
    if (Math.max(size.width, size.height) <= MAX_EDGE && bytes.length <= MAX_BYTES) return bytes;
    if (edge === 1) break;
    edge = Math.max(1, Math.floor(edge * 0.78));
  }
  throw new Error("The review snapshot could not be reduced to 2 MiB.");
}

function ownPrivate(stat, masks) {
  return typeof process.getuid !== "function" ||
    (stat.uid === process.getuid() && (stat.mode & masks) === 0);
}

async function verifyExistingSnapshot(destination, bytes) {
  const stat = await fs.lstat(destination);
  if (!stat.isFile() || !ownPrivate(stat, 0o077) || stat.size !== bytes.length) {
    throw new Error("An existing review snapshot is not a private copy of these bytes.");
  }
  const file = await fs.open(destination, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino ||
        opened.size !== bytes.length || !ownPrivate(opened, 0o077)) {
      throw new Error("An existing review snapshot changed while opening it.");
    }
    const existing = Buffer.alloc(bytes.length);
    let offset = 0;
    while (offset < existing.length) {
      const { bytesRead } = await file.read(existing, offset, existing.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== existing.length || !existing.equals(bytes)) {
      throw new Error("An existing review snapshot does not match its hash.");
    }
  } finally {
    await file.close();
  }
}

async function storeReviewSnapshot(dataHome, bytes) {
  const size = pngSize(bytes);
  if (bytes.length > MAX_BYTES || Math.max(size.width, size.height) > MAX_EDGE) {
    throw new Error("The review snapshot exceeds its storage limits.");
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await fs.mkdir(dataHome, { recursive: true, mode: 0o700 });
  const home = await fs.realpath(dataHome);
  if (!ownPrivate(await fs.stat(home), 0o022)) throw new Error("The Lens data directory is not private for writes.");
  const base = path.join(home, "review-snapshots");
  try {
    await fs.mkdir(base, { mode: 0o700 });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  const directory = await fs.lstat(base);
  if (!directory.isDirectory() || !ownPrivate(directory, 0o077)) {
    throw new Error("The Lens review snapshot directory is not private.");
  }

  const target = path.join(base, `${sha256}.png`);
  const temporary = path.join(base, `.${randomUUID()}.tmp`);
  const file = await fs.open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.chmod(0o400);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      // Link the complete file into place without replacing an existing address.
      await fs.link(temporary, target);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      await verifyExistingSnapshot(target, bytes);
    }
    return { sha256 };
  } finally {
    await fs.unlink(temporary);
  }
}

function createReviewSnapshotHandler({ captureTrustedDocument, getWindow, getDisplayScale, dataHome }) {
  const capturing = new WeakSet();
  return async (event, bounds) => {
    const stillTrusted = captureTrustedDocument(event);
    const sender = event?.sender;
    if (!sender || !stillTrusted || !event.senderFrame || event.senderFrame !== sender.mainFrame) {
      throw new Error("Only the Lens workbench can capture a review snapshot.");
    }
    const window = getWindow(sender);
    if (!window || window.webContents !== sender || window.isDestroyed() || !window.isVisible() || window.isMinimized()) {
      throw new Error(INACCESSIBLE);
    }
    const viewport = window.getContentBounds();
    const zoomFactor = sender.getZoomFactor();
    const clip = clipReviewSnapshot(bounds, viewport, zoomFactor);
    const scale = Math.max(1, getDisplayScale(viewport));
    if (!Number.isFinite(scale) || Math.ceil(clip.width * scale) * Math.ceil(clip.height * scale) > MAX_SOURCE_PIXELS) {
      throw new Error("The visible review document is too large to capture.");
    }
    if (capturing.has(sender)) throw new Error("A review snapshot is already being captured in this window.");
    capturing.add(sender);
    try {
      let image;
      try {
        image = await sender.capturePage(clip, { stayHidden: true });
      } catch {
        throw new Error("Could not capture the visible review document.");
      }
      if (!stillTrusted() || window.isDestroyed() || !window.isVisible() || window.isMinimized()) {
        throw new Error("The review window changed during capture. Try again.");
      }
      const current = window.getContentBounds();
      if (current.width !== viewport.width || current.height !== viewport.height || sender.getZoomFactor() !== zoomFactor) {
        throw new Error("The review window resized during capture. Try again.");
      }
      const bytes = encodeReviewSnapshot(image);
      let stored;
      try {
        stored = await storeReviewSnapshot(dataHome(), bytes);
      } catch (error) {
        throw new Error("Could not store the review snapshot privately.", { cause: error });
      }
      if (!stillTrusted()) throw new Error("The review window changed during capture. Try again.");
      return stored;
    } finally {
      capturing.delete(sender);
    }
  };
}

module.exports = { clipReviewSnapshot, createReviewSnapshotHandler, encodeReviewSnapshot, storeReviewSnapshot };
