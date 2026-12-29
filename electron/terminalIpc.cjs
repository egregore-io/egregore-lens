const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { fileURLToPath } = require("node:url");
const { createTerminalPtyHost, localShellsSupported, TerminalAccessError } = require("./terminalPtyHost.cjs");

/**
 * The `lens:terminal-*` IPC (L1).
 *
 * Admission is per committed document, not per window or per current address. Each Lens
 * workbench webContents is tracked (`trackWindow`) before its app entry is loaded, and every
 * cross-document main-frame commit (`did-navigate`) records a document witness:
 * `{generation, admitted}`, where `admitted` is whether the COMMITTED url is the pinned Lens
 * app entry (the same entry `loadAppWindow` loads). Same-document address changes
 * (`did-navigate-in-page`: pushState, replaceState, hash) can only revoke admission, never
 * grant it, so a non-entry document cannot rewrite its address into the entry. A renderer
 * crash (`render-process-gone`) revokes it too. No witness, or an unadmitted one, is refused.
 *
 * The same witness gates every verb and every outbound frame, replay included. Attach handles
 * belong to the document generation that made them and are retired when it ends; the
 * window-owned PTYs keep running, so the next admitted Lens document of the same window
 * reattaches through the normal bounded replay.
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
  "lens:terminal-prepare-session-shell",
  "lens:terminal-finish-session-shell",
  "lens:terminal-run-block",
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
  /** webContents -> { generation, admitted }; set only by trackWindow's commit listeners. */
  const witnesses = new WeakMap();

  /** The current document witness, if that document was admitted and still shows the entry. */
  function admittedWitness(contents) {
    try {
      if (!contents || !isWorkbench(contents)) return null;
      const witness = witnesses.get(contents);
      if (!witness || witness.admitted !== true) return null;
      if (!isLensAppDocumentUrl(currentDocumentUrl(contents), appEntry)) return null;
      return witness;
    } catch {
      return null;
    }
  }

  function trustedDocument(event) {
    const sender = event?.sender;
    let witness = null;
    try {
      if (
        sender &&
        event.senderFrame != null &&
        event.senderFrame === sender.mainFrame &&
        isLensAppDocumentUrl(event.senderFrame.url, appEntry)
      ) {
        witness = admittedWitness(sender);
      }
    } catch {
      witness = null;
    }
    return witness ? { sender, witness } : null;
  }

  function requireTrusted(event) {
    const document = trustedDocument(event);
    if (!document) throw new TerminalAccessError("Terminal access is limited to the Lens window.");
    return document;
  }

  const terminals = createTerminalHandlers({ createHost, requireTrusted, admittedWitness });

  /**
   * Track a Lens workbench webContents. Call before its app entry is loaded, so the first
   * commit is witnessed; an untracked window has no witness and is refused.
   */
  function trackWindow(contents) {
    if (witnesses.has(contents)) return;
    witnesses.set(contents, { generation: 0, admitted: false });
    const nextDocument = (admitted) => {
      const previous = witnesses.get(contents);
      witnesses.set(contents, { generation: (previous?.generation ?? 0) + 1, admitted });
      terminals.retire(contents);
    };
    // did-navigate: a committed main-frame cross-document navigation (reloads included);
    // `url` is the committed document's url, the only point where admission is granted.
    contents.on("did-navigate", (_event, url) => {
      nextDocument(isLensAppDocumentUrl(url, appEntry));
    });
    // Same-document address changes keep or narrow authority, never grant it.
    contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      if (isMainFrame === false) return;
      const witness = witnesses.get(contents);
      if (!witness?.admitted || isLensAppDocumentUrl(url, appEntry)) return;
      witnesses.set(contents, { generation: witness.generation + 1, admitted: false });
      terminals.retire(contents);
    });
    contents.on("render-process-gone", () => nextDocument(false));
    contents.once("destroyed", () => {
      terminals.retire(contents, true);
    });
  }

  return {
    handlers: terminals.handlers,
    trackWindow,
    handOff: terminals.handOff,
    // Asynchronous native dialogs must return only to the workbench document
    // that invoked them, even if the same window has since reloaded the entry.
    captureTrustedDocument(event) {
      const captured = trustedDocument(event);
      return captured ? () => admittedWitness(captured.sender) === captured.witness : null;
    },
    install(ipcMain) {
      ipcMain.on("lens:terminal-local-shells", (event) => { event.returnValue = localShellsSupported(); });
      for (const channel of TERMINAL_CHANNELS) ipcMain.handle(channel, terminals.handlers[channel]);
    },
    localShellsSupported,
    attachCount: terminals.attachCount,
  };
}

// Transports supply their own witness and admission check. No socket client can
// present an Electron document, address desktop handles or reuse a desktop PTY.
function createTerminalHandlers({ createHost = createTerminalPtyHost, requireTrusted, admittedWitness }) {
  let host = null;
  const attaches = new Map();

  function ownedAttach(event, attachId) {
    const { sender, witness } = requireTrusted(event);
    const entry = typeof attachId === "string" ? attaches.get(attachId) : undefined;
    if (!entry) return null;
    if (entry.sender !== sender || entry.generation !== witness.generation) {
      throw new TerminalAccessError("Terminal attachment belongs to another window or document.");
    }
    return entry;
  }

  function retire(sender, destroyed = false) {
    for (const [attachId, entry] of [...attaches]) {
      if (entry.sender !== sender) continue;
      attaches.delete(attachId);
      entry.handle.detach();
    }
    if (destroyed) host?.closeOwnedBy(sender.id);
    else host?.discardPreparedShells(sender.id);
  }

  /**
   * (shared window handling): a terminal tab moved to another Lens window
   * takes its PTY with it. Lens main (never a renderer) hands the endpoint from the source
   * window's webContents to the destination's, after the checks: both are admitted
   * Lens documents and the source owns the endpoint. The source's attachments to it are
   * retired, so it can no longer read or type; the destination reattaches through the
   * normal bounded replay.
   */
  function handOff(endpointId, fromContents, toContents) {
    if (!admittedWitness(fromContents) || !admittedWitness(toContents)) {
      throw new TerminalAccessError("Terminal access is limited to the Lens window.");
    }
    if (!host) return { handedOff: false };
    const moved = host.transferOwner({ endpointId, fromOwnerId: fromContents.id, toOwnerId: toContents.id });
    if (!moved) return { handedOff: false };
    for (const [attachId, entry] of [...attaches]) {
      if (entry.sender !== fromContents || entry.endpointId !== endpointId) continue;
      attaches.delete(attachId);
      entry.handle.detach();
    }
    return { handedOff: true };
  }

  const handlers = {
    "lens:terminal-prepare-session-shell"(event, input) {
      const { sender } = requireTrusted(event);
      host ??= createHost();
      return host.prepareSessionShell({
        ownerId: sender.id,
        endpointId: input?.endpointId,
        cwd: input?.cwd,
      });
    },
    "lens:terminal-finish-session-shell"(event, input) {
      const { sender } = requireTrusted(event);
      return host?.finishSessionShell({
        ownerId: sender.id, endpointId: input?.endpointId,
        preparationId: input?.preparationId, accept: input?.accept,
      }) ?? false;
    },
    async "lens:terminal-run-block"(event, input) {
      const attachment = ownedAttach(event, input?.attachId);
      if (!attachment?.operatorDrawer || attachment.endpointId !== input.endpointId) {
        throw new TerminalAccessError("Run requires the current Shell drawer attachment. Nothing was sent.");
      }
      const { sender, generation } = attachment;
      const isAttachmentLive = () =>
        admittedWitness(sender)?.generation === generation &&
        attaches.get(input.attachId) === attachment;
      const run = host.bindOperatorRun(input, attachment.sender.id);
      if (!run.hasAttach(attachment.handle)) {
        throw new TerminalAccessError("Your Shell changed. Nothing was sent.");
      }
      const state = run.state();
      if (state === "unsupported") throw new TerminalAccessError("Run requires a managed Zsh Shell drawer.");
      if (state === "replaced") throw new TerminalAccessError("Your Shell changed. Nothing was sent.");
      // No native waiter: only the still-current renderer visit may retry a
      // starting PTY. This handler either hands off now or retains no command.
      if (state !== "ready") return { status: state };
      return { status: await run.submit(attachment.handle, isAttachmentLive) };
    },
    "lens:terminal-attach"(event, input) {
      const { sender, witness } = requireTrusted(event);
      host ??= createHost();
      const request = input && typeof input === "object" ? input : {};
      const attachId = `pty-${randomUUID()}`;
      const generation = witness.generation;
      const handle = host.attach({
        ownerId: sender.id,
        attachId,
        endpointId: request.endpointId,
        profile: request.profile,
        cwd: request.cwd,
        operatorDrawer: request.operatorDrawer === true,
        cols: request.cols,
        rows: request.rows,
        onFrame: (frame) => {
          // Only the still-admitted document or connection may receive replay or output.
          if (admittedWitness(sender)?.generation !== generation) return;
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
      attaches.set(attachId, {
        handle, sender, generation,
        endpointId: request.endpointId,
        operatorDrawer: request.operatorDrawer === true,
      });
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
      const { sender } = requireTrusted(event);
      host?.close(endpointId, sender.id);
    },
  };

  return {
    handlers,
    retire,
    handOff,
    attachCount: () => attaches.size,
    sessionCount: () => host?.sessionCount() ?? 0,
  };
}

module.exports = { createTerminalIpc, createTerminalHandlers, isLensAppDocumentUrl, TERMINAL_CHANNELS };
