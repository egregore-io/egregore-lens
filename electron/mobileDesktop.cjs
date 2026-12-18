"use strict";

const { randomUUID } = require("node:crypto");
const { mobileMockups } = require("./mobileMockups.cjs");
const { resolveMockupRoot, readMockupVersion } = require("./mockupHostCore.cjs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createTerminalHandlers } = require("./terminalIpc.cjs");
const { imageExtensionForAttachmentWrite, writeImageAttachmentTemp } = require("./imageAttachmentTemp.cjs");
const { readImageDataUrl, readWorkspaceImageDataUrl } = require("./imageDataUrl.cjs");

// 100 MiB raw attachment cap for chunked streaming phone uploads.
const MAX_UPLOAD = 100 * 1024 * 1024;
// Single-frame upload cap stays at 20 MiB raw; larger files stream in chunks.
const MAX_SINGLE_UPLOAD = 20 * 1024 * 1024;
const DEFAULT_CHUNK_BYTES = 512 * 1024;
const MAX_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_UPLOADS = 8;

function formatSizeMb(bytes) {
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

function safeAttachmentName(name) {
  const cleaned = path.basename(typeof name === "string" && name.trim() ? name.trim() : "upload")
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .slice(-160);
  if (!cleaned || cleaned === "." || cleaned === "..") return "upload";
  return cleaned;
}

async function ensurePrivateMobileDir(tempRoot) {
  const baseDir = path.join(tempRoot, "attachments", "mobile");
  await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(baseDir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) ||
      await fs.realpath(baseDir) !== baseDir) {
    throw new Error("Lens attachment storage is not private.");
  }
  return baseDir;
}

function decodeStrictBase64(base64, maxBytes) {
  if (typeof base64 !== "string" || !base64.length || base64.length > 4 * Math.ceil(maxBytes / 3)) {
    throw new Error(`Expected an attachment chunk up to ${formatSizeMb(maxBytes)}.`);
  }
  const bytes = Buffer.from(base64, "base64");
  if (!bytes.length || bytes.length > maxBytes || bytes.toString("base64") !== base64) {
    throw new Error("Invalid attachment bytes.");
  }
  return bytes;
}

async function upload({ name, mimeType, base64 }, tempRoot, image) {
  if (typeof base64 !== "string" || !base64.length || base64.length > 4 * Math.ceil(MAX_SINGLE_UPLOAD / 3)) {
    throw new Error("File is too large for a single upload. Uploads are limited to 100 MB.");
  }
  const bytes = decodeStrictBase64(base64, MAX_SINGLE_UPLOAD);
  const baseDir = await ensurePrivateMobileDir(tempRoot);
  if (image) {
    return writeImageAttachmentTemp({ name, mimeType, bytes }, { baseDir, allowedRoot: tempRoot });
  }
  const safe = safeAttachmentName(name);
  const file = path.join(baseDir, randomUUID() + "-" + safe);
  await fs.writeFile(file, bytes, { mode: 0o600, flag: "wx" });
  return file;
}

// The gateway has admitted this one connection. Its ownership ends on close,
// including all replay handles, pending preparations, active uploads and owned local PTYs.
function createMobileDesktop({ createHost, invoke, tempRoot, sessionsRoot, dataHome, maxImageBytes }, publish) {
  let witness = { generation: 1 };
  const sender = { id: randomUUID(), send: (_, frame) => publish(frame.event, frame.payload) };
  const uploads = new Map();
  const terminal = createTerminalHandlers({
    createHost,
    admittedWitness: () => witness,
    requireTrusted() {
      if (!witness) throw new Error("Connection closed.");
      return { sender, witness };
    },
  });
  const handlers = terminal.handlers;
  const maxBytes = Math.min(maxImageBytes ?? 25_000_000, 25_000_000);

  async function cleanupUpload(uploadId) {
    const session = uploads.get(uploadId);
    if (!session) return;
    uploads.delete(uploadId);
    try { await session.fh.close(); } catch { /* already closed */ }
    try { await fs.unlink(session.tempPath); } catch { /* already removed */ }
  }

  async function startUpload(args) {
    if (!witness) throw new Error("Connection closed.");
    if (uploads.size >= MAX_CONCURRENT_UPLOADS) {
      throw new Error("Too many uploads in progress. Please wait for one to finish.");
    }
    const size = args?.size;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) {
      throw new Error("Expected a non-empty file attachment.");
    }
    if (size > MAX_UPLOAD) {
      throw new Error(`File is too large (${formatSizeMb(size)}). Uploads are limited to 100 MB.`);
    }
    if (args?.image) {
      imageExtensionForAttachmentWrite(args?.mimeType);
    }
    const baseDir = await ensurePrivateMobileDir(tempRoot);
    const uploadId = randomUUID();
    const tempPath = path.join(baseDir, `.part-${uploadId}`);
    const fh = await fs.open(tempPath, "wx", 0o600);
    if (!witness) {
      try { await fh.close(); } catch { /* ignore */ }
      try { await fs.unlink(tempPath); } catch { /* ignore */ }
      throw new Error("Connection closed.");
    }
    uploads.set(uploadId, {
      fh,
      tempPath,
      baseDir,
      name: typeof args?.name === "string" ? args.name : "upload",
      mimeType: typeof args?.mimeType === "string" ? args.mimeType : "",
      expectedSize: size,
      received: 0,
      busy: false,
      image: Boolean(args?.image),
    });
    return { uploadId, chunkSize: DEFAULT_CHUNK_BYTES, maxBytes: MAX_UPLOAD };
  }

  async function writeUploadChunk(args) {
    if (!witness) throw new Error("Connection closed.");
    const uploadId = typeof args?.uploadId === "string" ? args.uploadId : "";
    const session = uploads.get(uploadId);
    if (!session) throw new Error("Upload session expired. Please attach the file again.");
    if (session.busy) {
      await cleanupUpload(uploadId);
      throw new Error("Upload chunk out of order.");
    }
    session.busy = true;
    try {
      const offset = args?.offset;
      if (typeof offset !== "number" || offset !== session.received) {
        throw new Error("Upload chunk out of order.");
      }
      const bytes = decodeStrictBase64(args?.base64, MAX_CHUNK_BYTES);
      if (session.received + bytes.length > session.expectedSize || session.received + bytes.length > MAX_UPLOAD) {
        throw new Error("File is too large. Uploads are limited to 100 MB.");
      }
      let written = 0;
      while (written < bytes.length) {
        const res = await session.fh.write(bytes, written, bytes.length - written, offset + written);
        written += res.bytesWritten;
      }
      if (!witness) {
        throw new Error("Connection closed.");
      }
      session.received += bytes.length;
      return { received: session.received };
    } catch (error) {
      await cleanupUpload(uploadId);
      throw error;
    } finally {
      session.busy = false;
    }
  }

  async function finishUpload(args) {
    if (!witness) throw new Error("Connection closed.");
    const uploadId = typeof args?.uploadId === "string" ? args.uploadId : "";
    const session = uploads.get(uploadId);
    if (!session) throw new Error("Upload session expired. Please attach the file again.");
    if (session.busy) {
      await cleanupUpload(uploadId);
      throw new Error("Upload was incomplete. Please try again.");
    }
    uploads.delete(uploadId);
    try {
      await session.fh.close();
      if (session.received !== session.expectedSize) {
        throw new Error("Upload was incomplete. Please try again.");
      }
      if (session.image) {
        const bytes = await fs.readFile(session.tempPath);
        await fs.unlink(session.tempPath).catch(() => undefined);
        return writeImageAttachmentTemp(
          { name: session.name, mimeType: session.mimeType, bytes },
          { baseDir: session.baseDir, allowedRoot: tempRoot },
        );
      }
      const finalPath = path.join(session.baseDir, randomUUID() + "-" + safeAttachmentName(session.name));
      await fs.rename(session.tempPath, finalPath);
      await fs.chmod(finalPath, 0o600).catch(() => undefined);
      return finalPath;
    } catch (error) {
      await fs.unlink(session.tempPath).catch(() => undefined);
      throw error;
    }
  }

  return {
    close() {
      witness = null;
      for (const uploadId of [...uploads.keys()]) {
        void cleanupUpload(uploadId);
      }
      mobileMockups.closeOwner(sender.id);
      terminal.retire(sender, true);
    },
    async invoke(command, args) {
      switch (command) {
        case "mockupOpen": {
          const resolved = await resolveMockupRoot(args.filePath);
          if (!resolved || !witness || mobileMockups.size() >= 32) throw new Error("Mock-up unavailable.");
          const html = args.review === undefined ? args.html
            : await readMockupVersion(resolved.file, args.review, invoke, dataHome);
          if (!witness || mobileMockups.size() >= 32) throw new Error("Mock-up unavailable.");
          const registration = mobileMockups.open({ ...resolved, html, owner: sender.id });
          return { ...registration, partition: "lens-mobile", scripts: mobileMockups.scripts };
        }
        case "mockupClose":
          mobileMockups.close(args.token, sender.id);
          return null;
        case "getUserHomePath": return os.homedir();
        case "writeImageAttachment": return upload(args, tempRoot, true);
        case "writeFileAttachment": return upload(args, tempRoot, false);
        case "uploadAttachmentStart": return startUpload(args);
        case "uploadAttachmentChunk": return writeUploadChunk(args);
        case "uploadAttachmentFinish": return finishUpload(args);
        case "uploadAttachmentAbort":
          await cleanupUpload(typeof args?.uploadId === "string" ? args.uploadId : "");
          return null;
        case "readImageDataUrl":
          return readImageDataUrl(args.filePath, {
            attachmentsRoot: path.join(tempRoot, "attachments"), sessionsRoot, maxBytes, mimeType: args.mimeType,
          });
        case "readWorkspaceImageDataUrl": return readWorkspaceImageDataUrl(args.filePath, { maxBytes });
        case "readToolImageThumbnail": {
          const result = await invoke("workspace.read_image_thumbnail", {
            path: args.filePath, expected_path: args.expectedPath ?? null, max_bytes: maxBytes,
            preview_project_id: args.projectId ?? null,
          });
          return result.data_url;
        }
        case "terminalPrepareSessionShell":
        case "terminalAttach": {
          if (terminal.sessionCount() >= 16 || terminal.attachCount() >= 32) {
            throw new Error("Too many mobile terminals.");
          }
          return command === "terminalAttach"
            ? handlers["lens:terminal-attach"](null, args)
            : handlers["lens:terminal-prepare-session-shell"](null, args);
        }
        case "terminalFinishSessionShell": return handlers["lens:terminal-finish-session-shell"](null, args);
        case "terminalRunBlock": return handlers["lens:terminal-run-block"](null, args);
        case "terminalInput": return handlers["lens:terminal-input"](null, args.attachId, args.data);
        case "terminalResize": return handlers["lens:terminal-resize"](null, args.attachId, args.cols, args.rows);
        case "terminalDetach": return handlers["lens:terminal-detach"](null, args.attachId);
        case "terminalClose": return handlers["lens:terminal-close"](null, args.endpointId);
        default: throw new Error("Desktop operation is unavailable in the browser.");
      }
    },
  };
}

module.exports = {
  createMobileDesktop,
  MAX_UPLOAD,
  MAX_SINGLE_UPLOAD,
  DEFAULT_CHUNK_BYTES,
  MAX_CHUNK_BYTES,
};
