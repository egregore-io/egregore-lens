"use strict";

const { randomUUID } = require("node:crypto");
const { mobileMockups } = require("./mobileMockups.cjs");
const { resolveMockupRoot, readMockupVersion } = require("./mockupHostCore.cjs");
const { readChoices, saveChoice } = require("./mockupChoices.cjs");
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
const UPLOAD_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 min idle expiry between chunks
const UPLOAD_MAX_LIFETIME_MS = 2 * 60 * 60 * 1000; // 2 h max lifetime per chunked upload

// Process-wide registry of live in-progress `.part-*` upload temp files so
// attachment retention never deletes an active upload.
const activeUploadPaths = new Set();

function getActiveUploadPaths() {
  return Array.from(activeUploadPaths);
}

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

async function ensurePrivateSubdir(storageRoot, segments) {
  await fs.mkdir(storageRoot, { recursive: true, mode: 0o700 });
  const realStorageRoot = await fs.realpath(storageRoot);
  let current = realStorageRoot;
  for (const seg of segments) {
    current = path.join(current, seg);
    let stat = null;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory() ||
          (process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
        throw new Error("Lens attachment storage is not private.");
      }
    } else {
      await fs.mkdir(current, { mode: 0o700 });
      stat = await fs.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory() ||
          (process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
        throw new Error("Lens attachment storage is not private.");
      }
    }
    if (await fs.realpath(current) !== current) {
      throw new Error("Lens attachment storage is not private.");
    }
  }
  return current;
}

async function ensurePrivateMobileDir(storageRoot) {
  return ensurePrivateSubdir(storageRoot, ["attachments", "mobile"]);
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

async function upload({ name, mimeType, base64 }, storageRoot, image, logWrite) {
  if (typeof base64 !== "string" || !base64.length || base64.length > 4 * Math.ceil(MAX_SINGLE_UPLOAD / 3)) {
    throw new Error("File is too large for a single upload. Uploads are limited to 100 MB.");
  }
  const bytes = decodeStrictBase64(base64, MAX_SINGLE_UPLOAD);
  const baseDir = await ensurePrivateMobileDir(storageRoot);
  if (image) {
    const file = await writeImageAttachmentTemp({ name, mimeType, bytes }, { baseDir, allowedRoot: storageRoot });
    logWrite?.({ kind: "image", bytes: bytes.length, chunked: false });
    return file;
  }
  const safe = safeAttachmentName(name);
  const file = path.join(baseDir, randomUUID() + "-" + safe);
  await fs.writeFile(file, bytes, { mode: 0o600, flag: "wx" });
  logWrite?.({ kind: "file", bytes: bytes.length, chunked: false });
  return file;
}

// The gateway has admitted this one connection. Its ownership ends on close,
// including all replay handles, pending preparations, active uploads and owned local PTYs.
function createMobileDesktop(
  {
    createHost,
    invoke,
    tempRoot,
    sessionsRoot,
    dataHome,
    // The same reviews that a desktop window shows; without them the version comes from the backend.
    storedMockup = (file, review) => readMockupVersion(file, review, invoke, dataHome),
    maxImageBytes,
    now = Date.now,
    scheduleTimer = setTimeout,
    cancelTimer = clearTimeout,
    uploadIdleTimeoutMs = UPLOAD_IDLE_TIMEOUT_MS,
    uploadMaxLifetimeMs = UPLOAD_MAX_LIFETIME_MS,
  },
  publish,
) {
  // Store phone chat attachments in durable dataHome/attachments/mobile
  // when dataHome is configured (falls back to tempRoot in tests without dataHome).
  const durableAttachments = typeof dataHome === "string" && Boolean(dataHome.trim());
  const attachmentStorageRoot = durableAttachments ? dataHome : tempRoot;
  const logMobileAttachmentWritten = ({ kind, bytes, chunked }) => {
    if (typeof invoke !== "function") return;
    try {
      Promise.resolve(
        invoke("logs.append_nexus_events", {
          entries: [
            {
              event: "lens.attachments.written",
              summary: `Saved ${durableAttachments ? "durable" : "temp"} mobile chat ${kind} attachment (${bytes} bytes)`,
              level: "info",
              component: "lens.mobile",
              outcome: "ok",
              data: { kind, durable: durableAttachments, chunked: Boolean(chunked), bytes },
            },
          ],
        }),
      ).catch(() => {});
    } catch {
      // Best-effort structured logging; never fail mobile uploads.
    }
  };
  const logMobileUploadExpired = ({ reason, receivedBytes, expectedSize }) => {
    if (typeof invoke !== "function") return;
    try {
      Promise.resolve(
        invoke("logs.append_nexus_events", {
          entries: [
            {
              event: "lens.attachments.upload_expired",
              summary: `Cleaned up expired mobile upload (${reason}, ${receivedBytes}/${expectedSize} bytes)`,
              level: "info",
              component: "lens.mobile",
              outcome: "expired",
              data: { reason, durable: durableAttachments, receivedBytes, expectedSize },
            },
          ],
        }),
      ).catch(() => {});
    } catch {
      // Best-effort structured logging; never fail expiry cleanup.
    }
  };
  const allowedAttachmentRoots = [];
  if (typeof attachmentStorageRoot === "string" && attachmentStorageRoot.trim()) {
    allowedAttachmentRoots.push(path.join(attachmentStorageRoot, "attachments"));
  }
  if (typeof tempRoot === "string" && tempRoot.trim()) {
    const legacyRoot = path.join(tempRoot, "attachments");
    if (!allowedAttachmentRoots.includes(legacyRoot)) {
      allowedAttachmentRoots.push(legacyRoot);
    }
  }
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

  function uploadExpiryReason(session, nowMs = now()) {
    if ((nowMs - session.startedAtMs) >= uploadMaxLifetimeMs) return "max_lifetime";
    if ((nowMs - session.lastActivityMs) >= uploadIdleTimeoutMs) return "idle_timeout";
    return null;
  }

  function isUploadExpired(session, nowMs = now()) {
    return uploadExpiryReason(session, nowMs) !== null;
  }

  function clearUploadTimer(session) {
    if (session?.expiryTimer != null) {
      cancelTimer(session.expiryTimer);
      session.expiryTimer = null;
    }
  }

  function scheduleUploadExpiry(uploadId, session) {
    clearUploadTimer(session);
    const deadlineMs = Math.min(
      session.lastActivityMs + uploadIdleTimeoutMs,
      session.startedAtMs + uploadMaxLifetimeMs,
    );
    const delayMs = Math.max(0, deadlineMs - now());
    const timer = scheduleTimer(() => {
      void expireUpload(uploadId);
    }, delayMs);
    timer?.unref?.();
    session.expiryTimer = timer;
  }

  async function cleanupUpload(uploadId, { expiredReason = null } = {}) {
    const session = uploads.get(uploadId);
    if (!session) return;
    clearUploadTimer(session);
    uploads.delete(uploadId);
    activeUploadPaths.delete(session.tempPath);
    try { await session.fh.close(); } catch { /* already closed */ }
    try { await fs.unlink(session.tempPath); } catch { /* already removed */ }
    if (expiredReason) {
      logMobileUploadExpired({
        reason: expiredReason,
        receivedBytes: session.received,
        expectedSize: session.expectedSize,
      });
    }
  }

  async function expireUpload(uploadId) {
    const session = uploads.get(uploadId);
    if (!session) return;
    session.expiryTimer = null;
    const reason = uploadExpiryReason(session);
    if (!reason) {
      scheduleUploadExpiry(uploadId, session);
      return;
    }
    if (session.busy) {
      session.expiredReason = reason;
      return;
    }
    await cleanupUpload(uploadId, { expiredReason: reason });
  }

  async function sweepExpiredUploads(nowMs = now()) {
    for (const [id, session] of [...uploads.entries()]) {
      const reason = uploadExpiryReason(session, nowMs);
      if (!session.busy && reason) {
        await cleanupUpload(id, { expiredReason: reason });
      }
    }
  }

  async function startUpload(args) {
    if (!witness) throw new Error("Connection closed.");
    await sweepExpiredUploads();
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
    const baseDir = await ensurePrivateMobileDir(attachmentStorageRoot);
    const uploadId = randomUUID();
    const tempPath = path.join(baseDir, `.part-${uploadId}`);
    activeUploadPaths.add(tempPath);
    let fh;
    try {
      fh = await fs.open(tempPath, "wx", 0o600);
    } catch (error) {
      activeUploadPaths.delete(tempPath);
      throw error;
    }
    if (!witness) {
      activeUploadPaths.delete(tempPath);
      try { await fh.close(); } catch { /* ignore */ }
      try { await fs.unlink(tempPath); } catch { /* ignore */ }
      throw new Error("Connection closed.");
    }
    const startedAtMs = now();
    const session = {
      fh,
      tempPath,
      baseDir,
      name: typeof args?.name === "string" ? args.name : "upload",
      mimeType: typeof args?.mimeType === "string" ? args.mimeType : "",
      expectedSize: size,
      received: 0,
      busy: false,
      image: Boolean(args?.image),
      startedAtMs,
      lastActivityMs: startedAtMs,
      expiryTimer: null,
      expiredReason: null,
    };
    uploads.set(uploadId, session);
    scheduleUploadExpiry(uploadId, session);
    return { uploadId, chunkSize: DEFAULT_CHUNK_BYTES, maxBytes: MAX_UPLOAD };
  }

  async function writeUploadChunk(args) {
    if (!witness) throw new Error("Connection closed.");
    const uploadId = typeof args?.uploadId === "string" ? args.uploadId : "";
    const session = uploads.get(uploadId);
    if (!session) throw new Error("Upload session expired. Please attach the file again.");
    const expiredBefore = uploadExpiryReason(session);
    if (expiredBefore) {
      await cleanupUpload(uploadId, { expiredReason: expiredBefore });
      throw new Error("Upload session expired. Please attach the file again.");
    }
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
      session.lastActivityMs = now();
      const expiredDuring = session.expiredReason || uploadExpiryReason(session);
      if (expiredDuring) {
        await cleanupUpload(uploadId, { expiredReason: expiredDuring });
        throw new Error("Upload session expired. Please attach the file again.");
      }
      scheduleUploadExpiry(uploadId, session);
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
    const expiredBefore = uploadExpiryReason(session);
    if (expiredBefore) {
      await cleanupUpload(uploadId, { expiredReason: expiredBefore });
      throw new Error("Upload session expired. Please attach the file again.");
    }
    if (session.busy) {
      await cleanupUpload(uploadId);
      throw new Error("Upload was incomplete. Please try again.");
    }
    clearUploadTimer(session);
    uploads.delete(uploadId);
    try {
      await session.fh.close();
      if (session.received !== session.expectedSize) {
        throw new Error("Upload was incomplete. Please try again.");
      }
      if (session.image) {
        const bytes = await fs.readFile(session.tempPath);
        await fs.unlink(session.tempPath).catch(() => undefined);
        const file = await writeImageAttachmentTemp(
          { name: session.name, mimeType: session.mimeType, bytes },
          { baseDir: session.baseDir, allowedRoot: attachmentStorageRoot },
        );
        logMobileAttachmentWritten({ kind: "image", bytes: bytes.length, chunked: true });
        return file;
      }
      const finalPath = path.join(session.baseDir, randomUUID() + "-" + safeAttachmentName(session.name));
      await fs.rename(session.tempPath, finalPath);
      await fs.chmod(finalPath, 0o600).catch(() => undefined);
      logMobileAttachmentWritten({ kind: "file", bytes: session.received, chunked: true });
      return finalPath;
    } catch (error) {
      await fs.unlink(session.tempPath).catch(() => undefined);
      throw error;
    } finally {
      activeUploadPaths.delete(session.tempPath);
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
            : await storedMockup(resolved.file, args.review);
          if (!witness || mobileMockups.size() >= 32) throw new Error("Mock-up unavailable.");
          const registration = mobileMockups.open({ ...resolved, html, owner: sender.id });
          return { ...registration, partition: "lens-mobile", scripts: mobileMockups.scripts };
        }
        case "mockupClose":
          mobileMockups.close(args.token, sender.id);
          return null;
        case "mockupChoices": {
          const shown = mobileMockups.fileOf(args.token, sender.id);
          if (!shown) throw new Error("Mock-up unavailable.");
          return args.change ? saveChoice(shown, args.change) : readChoices(shown);
        }
        case "getUserHomePath": return os.homedir();
        case "writeImageAttachment": return upload(args, attachmentStorageRoot, true, logMobileAttachmentWritten);
        case "writeFileAttachment": return upload(args, attachmentStorageRoot, false, logMobileAttachmentWritten);
        case "uploadAttachmentStart": return startUpload(args);
        case "uploadAttachmentChunk": return writeUploadChunk(args);
        case "uploadAttachmentFinish": return finishUpload(args);
        case "uploadAttachmentAbort":
          await cleanupUpload(typeof args?.uploadId === "string" ? args.uploadId : "");
          return null;
        case "readImageDataUrl":
          return readImageDataUrl(args.filePath, {
            attachmentsRoots: allowedAttachmentRoots, sessionsRoot, maxBytes, mimeType: args.mimeType,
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
  ensurePrivateSubdir,
  getActiveUploadPaths,
  MAX_UPLOAD,
  MAX_SINGLE_UPLOAD,
  DEFAULT_CHUNK_BYTES,
  MAX_CHUNK_BYTES,
  UPLOAD_IDLE_TIMEOUT_MS,
  UPLOAD_MAX_LIFETIME_MS,
};
