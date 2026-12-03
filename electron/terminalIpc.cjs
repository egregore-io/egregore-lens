const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { fileURLToPath } = require("node:url");
const { createTerminalPtyHost, TerminalAccessError } = require("./terminalPtyHost.cjs");

/**
 * The `lens:terminal-*` IPC (T-975 L1).
 *
 * Admission is per document, not per window: a request is accepted only from the main frame
 * of a Lens workbench webContents whose current document is the pinned Lens app entry (the
 * same entry `loadAppWindow` loads). The same check runs before every outbound frame, replay
 * included, so a window that navigated elsewhere gets nothing. Attach handles belong to the
 * document that made them: a main-frame navigation or reload (`did-navigate`) or a renderer
 * crash (`render-process-gone`) retires them, while the window-owned PTYs keep running so a
 * reloaded Lens document reattaches to them through the normal bounded replay.
 *
 * The spawn request carries only `{endpointId, profile, cwd, cols, rows}`; the host resolves
 * everything else.
 */

const TERMINAL_CHANNELS = [
  "lens:terminal-attach",
  "lens:terminal-input",
  "lens:terminal-resize",
  "lens:terminal-detach",
  "lens:terminal-close",
];

/**
 * Is `url` the pinned Lens app document? Exactly one entry is pinned:
 * - `{ devUrl }`: same origin and path as the configured dev server URL;
 * - `{ packagedEntry }`: a file: URL whose path is the packaged index.html.
 * Query and hash may vary (e.g. `?legacyChat=1`); anything unparsable fails closed.
 */
function isLensAppDocumentUrl(url, appEntry) {
  if (typeof url !== "string" || url === "" || !appEntry) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  try {
    if (typeof appEntry.devUrl === "string") {
      const pinned = new URL(appEntry.devUrl);
      return parsed.origin === pinned.origin && parsed.pathname === pinned.pathname;
    }
    if (typeof appEntry.packagedEntry === "string") {
      if (parsed.protocol !== "file:" || parsed.host !== "") return false;
      parsed.search = "";
      parsed.hash = "";
      return fileURLToPath(parsed) === path.resolve(appEntry.packagedEntry);
    }
  } catch {
    return false;
  }
  return false;
}

function currentDocumentUrl(contents) {
  try {
    if (!contents || contents.isDestroyed()) return null;
    const frame = contents.mainFrame;
    return frame && typeof frame.url === "string" ? frame.url : null;
  } catch {
    return null;
  }
}

/**
 * @param {object} options
 * @param {(contents: any) => boolean} options.isWorkbench is this webContents a Lens window?
 * @param {{devUrl?: string, packagedEntry?: string}} options.appEntry the pinned app entry.
 * @param {() => ReturnType<typeof createTerminalPtyHost>} [options.createHost]
 */
function createTerminalIpc(options) {
  const { isWorkbench, appEntry } = options;
  if (typeof isWorkbench !== "function") {
    throw new Error("createTerminalIpc requires isWorkbench.");
  }
  if (!appEntry || (typeof appEntry.devUrl !== "string" && typeof appEntry.packagedEntry !== "string")) {
    throw new Error("createTerminalIpc requires the pinned Lens app entry.");
  }
  const createHost = options.createHost ?? (() => createTerminalPtyHost());
  let host = null;
  const attaches = new Map();
  const documentGeneration = new WeakMap();

  /** The production admission predicate: Lens window, its main frame, the Lens document. */
  function isLensDocument(contents) {
    try {
      return Boolean(contents) && isWorkbench(contents) &&
        isLensAppDocumentUrl(currentDocumentUrl(contents), appEntry);
    } catch {
      return false;
    }
  }

  function requireTrusted(event) {
    const sender = event?.sender;
    let trusted = false;
    try {
      trusted = Boolean(sender) &&
        event.senderFrame != null &&
        event.senderFrame === sender.mainFrame &&
        isLensAppDocumentUrl(event.senderFrame.url, appEntry) &&
        isLensDocument(sender);
    } catch {
      trusted = false;
    }
    if (!trusted) throw new TerminalAccessError("Terminal access is limited to the Lens window.");
    return sender;
  }

  function ownedAttach(event, attachId) {
    const sender = requireTrusted(event);
    const entry = typeof attachId === "string" ? attaches.get(attachId) : undefined;
    if (!entry) return null;
    if (entry.sender !== sender || entry.generation !== documentGeneration.get(sender)) {
      throw new TerminalAccessError("Terminal attachment belongs to another window or document.");
    }
    return entry;
  }

  function retireAttaches(sender) {
    for (const [attachId, entry] of [...attaches]) {
      if (entry.sender !== sender) continue;
      attaches.delete(attachId);
      entry.handle.detach();
    }
  }

  function watchSender(sender) {
    if (documentGeneration.has(sender)) return;
    documentGeneration.set(sender, 0);
    const ownerId = sender.id;
    const nextDocument = () => {
      documentGeneration.set(sender, (documentGeneration.get(sender) ?? 0) + 1);
      retireAttaches(sender);
    };
    // did-navigate fires once per committed main-frame cross-document navigation (reloads
    // included, in-page/hash changes excluded), i.e. exactly when the document changes.
    sender.on("did-navigate", nextDocument);
    sender.on("render-process-gone", nextDocument);
    sender.once("destroyed", () => {
      retireAttaches(sender);
      host?.closeOwnedBy(ownerId);
    });
  }

  const handlers = {
    "lens:terminal-attach"(event, input) {
      const sender = requireTrusted(event);
      watchSender(sender);
      host ??= createHost();
      const request = input && typeof input === "object" ? input : {};
      const attachId = `pty-${randomUUID()}`;
      const generation = documentGeneration.get(sender);
      const handle = host.attach({
        ownerId: sender.id,
        attachId,
        endpointId: request.endpointId,
        profile: request.profile,
        cwd: request.cwd,
        cols: request.cols,
        rows: request.rows,
        onFrame: (frame) => {
          // Outbound data goes only to the document that attached, and only while it is
          // still the Lens document; otherwise the frame is dropped (fail closed).
          if (documentGeneration.get(sender) !== generation || !isLensDocument(sender)) return;
          try {
            sender.send("lens:event", {
              event: "terminal:frame",
              payload: { attachId, ...frame },
            });
          } catch {
            // A disposed render frame cannot receive; nothing else to do.
          }
        },
      });
      attaches.set(attachId, { handle, sender, generation });
      return { attachId };
    },
    "lens:terminal-input"(event, attachId, data) {
      ownedAttach(event, attachId)?.handle.write(data);
    },
    "lens:terminal-resize"(event, attachId, cols, rows) {
      ownedAttach(event, attachId)?.handle.resize(cols, rows);
    },
    "lens:terminal-detach"(event, attachId) {
      const entry = ownedAttach(event, attachId);
      if (!entry) return;
      attaches.delete(attachId);
      entry.handle.detach();
    },
    "lens:terminal-close"(event, endpointId) {
      const sender = requireTrusted(event);
      host?.close(endpointId, sender.id);
    },
  };

  return {
    handlers,
    install(ipcMain) {
      for (const channel of TERMINAL_CHANNELS) ipcMain.handle(channel, handlers[channel]);
    },
    attachCount: () => attaches.size,
  };
}

module.exports = { createTerminalIpc, isLensAppDocumentUrl, TERMINAL_CHANNELS };
