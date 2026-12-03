const { randomUUID } = require("node:crypto");
const { createTerminalPtyHost, TerminalAccessError } = require("./terminalPtyHost.cjs");

/**
 * The `lens:terminal-*` IPC (T-975 L1). Only the main frame of a Lens workbench window may
 * use it. Each attach is bound to the webContents that made it; input, resize, detach and
 * close from any other sender are refused. The spawn request carries only
 * `{endpointId, profile, cwd, cols, rows}`; the host resolves everything else.
 */

const TERMINAL_CHANNELS = [
  "lens:terminal-attach",
  "lens:terminal-input",
  "lens:terminal-resize",
  "lens:terminal-detach",
  "lens:terminal-close",
];

/**
 * @param {object} options
 * @param {(event: any) => boolean} options.isTrustedSender main-frame-of-a-workbench check.
 * @param {() => ReturnType<typeof createTerminalPtyHost>} [options.createHost]
 */
function createTerminalIpc(options) {
  const isTrustedSender = options.isTrustedSender;
  if (typeof isTrustedSender !== "function") {
    throw new Error("createTerminalIpc requires isTrustedSender.");
  }
  const createHost = options.createHost ?? (() => createTerminalPtyHost());
  let host = null;
  const attaches = new Map();
  const watchedSenders = new WeakSet();

  function requireTrusted(event) {
    const sender = event?.sender;
    if (!sender || !isTrustedSender(event)) {
      throw new TerminalAccessError("Terminal access is limited to the Lens window.");
    }
    return sender;
  }

  function ownedAttach(event, attachId) {
    const sender = requireTrusted(event);
    const entry = typeof attachId === "string" ? attaches.get(attachId) : undefined;
    if (!entry) return null;
    if (entry.sender !== sender) {
      throw new TerminalAccessError("Terminal attachment belongs to another window.");
    }
    return entry;
  }

  function watchSender(sender) {
    if (watchedSenders.has(sender)) return;
    watchedSenders.add(sender);
    const ownerId = sender.id;
    sender.once("destroyed", () => {
      for (const [attachId, entry] of [...attaches]) {
        if (entry.sender !== sender) continue;
        attaches.delete(attachId);
        entry.handle.detach();
      }
      host?.closeOwnedBy(ownerId);
    });
  }

  const handlers = {
    "lens:terminal-attach"(event, input) {
      const sender = requireTrusted(event);
      host ??= createHost();
      const request = input && typeof input === "object" ? input : {};
      const attachId = `pty-${randomUUID()}`;
      const handle = host.attach({
        ownerId: sender.id,
        attachId,
        endpointId: request.endpointId,
        profile: request.profile,
        cwd: request.cwd,
        cols: request.cols,
        rows: request.rows,
        onFrame: (frame) => {
          if (sender.isDestroyed()) return;
          sender.send("lens:event", {
            event: "terminal:frame",
            payload: { attachId, ...frame },
          });
        },
      });
      attaches.set(attachId, { handle, sender });
      watchSender(sender);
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

module.exports = { createTerminalIpc, TERMINAL_CHANNELS };
