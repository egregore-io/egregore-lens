"use strict";

const { randomUUID } = require("node:crypto");
const { mobileMockups } = require("./mobileMockups.cjs");
const { resolveMockupRoot, readMockupVersion } = require("./mockupHostCore.cjs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createTerminalHandlers } = require("./terminalIpc.cjs");
const { writeImageAttachmentTemp } = require("./imageAttachmentTemp.cjs");
const { readImageDataUrl, readWorkspaceImageDataUrl } = require("./imageDataUrl.cjs");

const MAX_UPLOAD = 20 * 1024 * 1024;

async function upload({ name, mimeType, base64 }, tempRoot, image) {
  if (typeof base64 !== "string" || !base64.length || base64.length > 4 * Math.ceil(MAX_UPLOAD / 3)) {
    throw new Error("Expected an attachment up to 20 MiB.");
  }
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length > MAX_UPLOAD || bytes.toString("base64") !== base64) {
    throw new Error("Invalid attachment bytes.");
  }
  const baseDir = path.join(tempRoot, "attachments", "mobile");
  await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(baseDir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) ||
      await fs.realpath(baseDir) !== baseDir) {
    throw new Error("Lens attachment storage is not private.");
  }
  if (image) {
    return writeImageAttachmentTemp({ name, mimeType, bytes }, { baseDir, allowedRoot: tempRoot });
  }
  const safe = path.basename(name || "upload").replace(/[^A-Za-z0-9._-]/g, "-").slice(-160);
  const file = path.join(baseDir, randomUUID() + "-" + safe);
  await fs.writeFile(file, bytes, { mode: 0o600, flag: "wx" });
  return file;
}

// The gateway has admitted this one connection. Its ownership ends on close,
// including all replay handles, pending preparations and owned local PTYs.
function createMobileDesktop({ createHost, invoke, tempRoot, sessionsRoot, dataHome, maxImageBytes }, publish) {
  let witness = { generation: 1 };
  const sender = { id: randomUUID(), send: (_, frame) => publish(frame.event, frame.payload) };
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
  return {
    close() {
      witness = null;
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

module.exports = { createMobileDesktop };
