const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { fileURLToPath } = require("node:url");
const { createTerminalPtyHost, TerminalAccessError } = require("./terminalPtyHost.cjs");
const { setTimeout: delay } = require("node:timers/promises");

/**
 * The `lens:terminal-*` IPC (T-975 L1).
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
  "lens:terminal-approve-run",
  "lens:terminal-stage-run",
];
const RUN_APPROVAL_MS = 30_000;
const SHELL_START_MS = 5000;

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
 * @param {(sender: any, preview: {command: string, cwd: string, dialect: string}, signal: AbortSignal) => Promise<boolean>} [options.confirmRun]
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
  const pendingDialogs = new WeakMap();
  const approvals = new WeakMap();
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

  function ownedAttach(event, attachId) {
    const { sender, witness } = requireTrusted(event);
    const entry = typeof attachId === "string" ? attaches.get(attachId) : undefined;
    if (!entry) return null;
    if (entry.sender !== sender || entry.generation !== witness.generation) {
      throw new TerminalAccessError("Terminal attachment belongs to another window or document.");
    }
    return entry;
  }

  function clearApproval(approval) {
    if (!approval) return;
    clearTimeout(approval.timer);
    approval.plan = null;
  }

  function retireAttaches(sender) {
    for (const [attachId, entry] of [...attaches]) {
      if (entry.sender !== sender) continue;
      attaches.delete(attachId);
      entry.handle.detach();
    }
  }

  function hasDrawerAttach(sender, witness, endpointId, plan) {
    for (const entry of attaches.values()) {
      if (entry.sender === sender && entry.generation === witness.generation &&
          entry.operatorDrawer && entry.endpointId === endpointId &&
          host.hasLiveOperatorDrawerAttach(endpointId, sender.id, entry.handle, plan)) return true;
    }
    return false;
  }

  async function awaitDrawerReady(sender, witness, endpointId, signal) {
    const end = Date.now() + SHELL_START_MS;
    do {
      if (signal.aborted || admittedWitness(sender) !== witness) return false;
      const state = host.operatorDrawerState(endpointId, sender.id);
      if (state === "unsupported") {
        throw new TerminalAccessError("This Shell does not support Run. Use a managed Zsh drawer to stage commands.");
      }
      if (state === "busy") throw new TerminalAccessError("Your Shell is busy or has an unfinished command.");
      if (state === "ready" && hasDrawerAttach(sender, witness, endpointId)) return true;
      try {
        await delay(30, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
        return false;
      }
    } while (Date.now() < end);
    throw new TerminalAccessError("Your Shell did not reach an empty prompt. Nothing was sent.");
  }

  function retireRunApproval(sender) {
    const pending = pendingDialogs.get(sender);
    pendingDialogs.delete(sender);
    pending?.abort();
    clearApproval(approvals.get(sender));
    approvals.delete(sender);
  }

  /**
   * Track a Lens workbench webContents. Call before its app entry is loaded, so the first
   * commit is witnessed; an untracked window has no witness and is refused.
   */
  function trackWindow(contents) {
    if (witnesses.has(contents)) return;
    const ownerId = contents.id;
    witnesses.set(contents, { generation: 0, admitted: false });
    const nextDocument = (admitted) => {
      const previous = witnesses.get(contents);
      witnesses.set(contents, { generation: (previous?.generation ?? 0) + 1, admitted });
      retireRunApproval(contents);
      retireAttaches(contents);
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
      retireRunApproval(contents);
      retireAttaches(contents);
    });
    contents.on("render-process-gone", () => nextDocument(false));
    contents.once("destroyed", () => {
      retireRunApproval(contents);
      retireAttaches(contents);
      host?.closeOwnedBy(ownerId);
    });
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
    async "lens:terminal-approve-run"(event, input) {
      const { sender, witness } = requireTrusted(event);
      if (typeof options.confirmRun !== "function") {
        throw new TerminalAccessError("Native Run confirmation is unavailable.");
      }
      const previous = approvals.get(sender);
      if (previous && Date.now() >= previous.expiresAt) {
        clearApproval(previous);
        approvals.delete(sender);
      }
      if (pendingDialogs.has(sender) || approvals.get(sender)?.plan) {
        throw new TerminalAccessError("A Run approval is already pending in this window.");
      }
      host ??= createHost();
      const controller = new AbortController();
      pendingDialogs.set(sender, controller);
      try {
        if (!await awaitDrawerReady(sender, witness, input?.endpointId, controller.signal)) {
          return { status: "cancelled" };
        }
        // The readiness await yields. Recheck before capturing a preview for
        // the live PTY, not just the endpoint string.
        if (!hasDrawerAttach(sender, witness, input.endpointId)) return { status: "cancelled" };
        const plan = host.prepareOperatorRun(input, sender.id);
        const accepted = await options.confirmRun(sender, {
          command: plan.command,
          cwd: plan.cwd,
          dialect: plan.dialect,
        }, controller.signal);
        if (
          accepted !== true ||
          controller.signal.aborted ||
          admittedWitness(sender) !== witness ||
          requireTrusted(event).witness !== witness ||
          !hasDrawerAttach(sender, witness, plan.endpointId, plan)
        ) {
          return { status: "cancelled" };
        }
        const approvalId = randomUUID();
        const approval = { approvalId, plan, witness, expiresAt: Date.now() + RUN_APPROVAL_MS };
        approval.timer = setTimeout(() => clearApproval(approval), RUN_APPROVAL_MS);
        approval.timer.unref();
        approvals.set(sender, approval);
        return { status: "approved", approvalId };
      } finally {
        if (pendingDialogs.get(sender) === controller) pendingDialogs.delete(sender);
      }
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
          // Outbound data goes only to the document that attached, and only while it is
          // still the Lens document; otherwise the frame is dropped (fail closed).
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
    async "lens:terminal-stage-run"(event, approvalId) {
      const { sender, witness } = requireTrusted(event);
      const approved = approvals.get(sender);
      if (!approved?.plan || approved.approvalId !== approvalId ||
          approved.witness !== witness || Date.now() >= approved.expiresAt) {
        throw new TerminalAccessError("This Run has no unused operator approval.");
      }
      const plan = approved.plan;
      approvals.delete(sender);
      clearApproval(approved);
      if (!hasDrawerAttach(sender, witness, plan.endpointId, plan)) {
        throw new TerminalAccessError(hasDrawerAttach(sender, witness, plan.endpointId)
          ? "Your Shell changed. Nothing was sent."
          : "Your Shell drawer closed. Nothing was sent.");
      }
      // Main still compares the captured plan to that current native PTY.
      // There is no await between proving the live attachment and this call.
      return { status: await host.stageApprovedRun(plan) };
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
    trackWindow,
    // Asynchronous native dialogs must return only to the workbench document
    // that invoked them, even if the same window has since reloaded the entry.
    captureTrustedDocument(event) {
      const captured = trustedDocument(event);
      return captured ? () => admittedWitness(captured.sender) === captured.witness : null;
    },
    install(ipcMain) {
      for (const channel of TERMINAL_CHANNELS) ipcMain.handle(channel, handlers[channel]);
    },
    attachCount: () => attaches.size,
  };
}

module.exports = { createTerminalIpc, isLensAppDocumentUrl, TERMINAL_CHANNELS };
