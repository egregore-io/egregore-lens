// OS windows of one Lens app (T-1806, re-ported from T-910 story 4, c91577e42): the main
// window plus pop-outs, each a real BrowserWindow running the whole workbench with its own
// layout (panes, tabs, Brief area).
//
// Reused from Gate W (5e2386265 and its parents): the pop-out host (a workbench window made
// by the main window's own creator, loaded at the same app entry with a window id in the
// query), exact window ids, the close interception that returns a pop-out's tabs to the
// main window instead of losing them, and the source lease (a source keeps its tabs until
// the destination has taken them; only then does it let go). Gate W's "following line" and
// focus-following panels are not carried: a Brief changes only by association.
//
// A tab moves as data: its open input (same surface id) and the state its carriers export
// (drafts, queue, scroll, surface state). A terminal tab's PTY is handed to the new window's
// webContents by the T-975 owner check before the destination takes the tab; on any
// failure it is handed back. No two windows ever own one PTY.
//
// T-1806: each pop-out's serialized layout is also mirrored here (lens:window-save-layout)
// and kept in the pop-out list on disk, so a renderer storage failure (the T-1724 case:
// denied read, quota) loses neither a restored window's layout nor the tabs a closing
// pop-out could not send itself.

const {
  isWindowId,
  normalizeBounds,
  validateFocusTab,
  validateInboxAck,
  validateMoveTabsPayload,
  validateSavedLayout,
  validateWindowSnapshot,
} = require("./nativePaneWindow.cjs");

const MAIN_WINDOW_ID = "main";
const STORE_VERSION = 1;

/**
 * @param {object} deps
 * @param {(options: {windowId: string, bounds: object|null, onCreated: (win: any) => void}) => Promise<any>} deps.createWindow
 *   the main window's own creator (same webPreferences, guards, T-975 tracking); resolves
 *   once the app entry has loaded.
 * @param {(win: any, channel: string, payload: any) => void} deps.send
 * @param {{handOff(endpointId: string, from: any, to: any): {handedOff: boolean}}} deps.terminal
 * @param {{read(): any, write(value: any): void}} deps.store persisted pop-out list
 * @param {() => string} deps.newWindowId
 */
function createWorkbenchWindows(deps) {
  const {
    createWindow,
    send,
    terminal,
    store,
    newWindowId,
    timers = { setTimeout, clearTimeout },
    ackTimeoutMs = 10_000,
    closeTimeoutMs = 6_000,
    restoreReadyTimeoutMs = 6_000,
    maxRestore = 6,
  } = deps;
  /** windowId -> entry */
  /** A timer that never keeps Lens main alive on its own. */
  function later(fn, ms) {
    const timer = timers.setTimeout(fn, ms);
    timer?.unref?.();
    return timer;
  }
  const windows = new Map();
  const pendingAcks = new Map();
  let requestSeq = 0;
  let quitting = false;

  /** The registered Lens window an IPC came from: its main frame only (never a subframe). */
  function senderEntry(event) {
    const sender = event?.sender;
    if (!sender) return null;
    if (event.senderFrame != null && sender.mainFrame != null && event.senderFrame !== sender.mainFrame) return null;
    return entryOf(sender);
  }

  function entryOf(contents) {
    if (!contents) return null;
    for (const entry of windows.values()) {
      if (entry.win && !entry.win.isDestroyed() && entry.win.webContents === contents) return entry;
    }
    return null;
  }

  function liveEntry(windowId) {
    const entry = windows.get(windowId);
    if (!entry || !entry.win || entry.win.isDestroyed()) return null;
    return entry;
  }

  function newEntry(windowId, kind) {
    return {
      windowId,
      kind,
      win: null,
      ready: false,
      readyWaiters: [],
      inbox: [],
      title: kind === "main" ? "Lens" : "Lens pop-out",
      surfaces: [],
      bounds: null,
      // T-1806: the pop-out's own serialized layout, mirrored from its renderer.
      layout: null,
      allowClose: false,
      closing: false,
      closeTimer: null,
      // A pop-out made for a move expects its first tabs: it must not close as empty.
      awaitingTabs: false,
    };
  }

  // --- persisted pop-out list (the old build never reads this file: rollback-safe) ---

  function readRecords() {
    try {
      const value = store.read();
      if (!value || value.version !== STORE_VERSION || !Array.isArray(value.popouts)) return [];
      return value.popouts
        .filter((record) => record && isWindowId(record.windowId) && record.windowId !== MAIN_WINDOW_ID)
        .map((record) => ({
          windowId: record.windowId,
          bounds: normalizeBounds(record.bounds),
          layout: checkedLayout(record.layout),
        }));
    } catch {
      return [];
    }
  }

  function checkedLayout(value) {
    try {
      return validateSavedLayout(value);
    } catch {
      return null;
    }
  }

  let records = null;
  function writeRecords(next) {
    records = next;
    try {
      store.write({ version: STORE_VERSION, popouts: next });
    } catch {
      // A failed write only loses the restore of a pop-out; its tabs return on next start.
    }
  }
  function rememberPopout(entry) {
    const current = records ?? readRecords();
    const record = { windowId: entry.windowId, bounds: entry.bounds, ...(entry.layout ? { layout: entry.layout } : {}) };
    const at = current.findIndex((item) => item.windowId === entry.windowId);
    writeRecords(at >= 0 ? current.map((item, index) => (index === at ? record : item)) : [...current, record]);
  }
  function forgetPopout(windowId) {
    const current = records ?? readRecords();
    if (current.some((item) => item.windowId === windowId)) {
      writeRecords(current.filter((item) => item.windowId !== windowId));
    }
  }

  // --- the window list every renderer sees ---

  function snapshot() {
    const list = [];
    for (const entry of windows.values()) {
      if (!entry.win || entry.win.isDestroyed()) continue;
      list.push({ windowId: entry.windowId, kind: entry.kind, title: entry.title, surfaces: entry.surfaces });
    }
    return list;
  }

  function broadcast() {
    const list = snapshot();
    for (const entry of windows.values()) {
      if (entry.win && !entry.win.isDestroyed()) send(entry.win, "lens:windows-changed", list);
    }
  }

  function bringForward(entry) {
    const win = entry.win;
    if (!win || win.isDestroyed()) return;
    if (typeof win.isMinimized === "function" && win.isMinimized()) win.restore?.();
    win.show?.();
    win.focus?.();
  }

  // --- deliveries (the destination's inbox; pulled at boot, pushed once ready) ---

  function nextRequestId(prefix) {
    requestSeq += 1;
    return `${prefix}-${Date.now().toString(36)}-${requestSeq}`;
  }

  function deliver(entry, delivery) {
    return new Promise((resolve, reject) => {
      const requestId = nextRequestId("tabs");
      const message = { requestId, ...delivery };
      const timer = later(() => {
        pendingAcks.delete(requestId);
        entry.inbox = entry.inbox.filter((item) => item.requestId !== requestId);
        reject(new Error("The window did not take the tabs in time."));
      }, ackTimeoutMs);
      pendingAcks.set(requestId, {
        targetContents: entry.win.webContents,
        resolve: (ack) => {
          timers.clearTimeout(timer);
          resolve(ack);
        },
        reject: (error) => {
          timers.clearTimeout(timer);
          reject(error);
        },
      });
      entry.inbox.push(message);
      entry.awaitingTabs = false;
      if (entry.ready) send(entry.win, "lens:window-inbox", message);
    });
  }

  function failPendingFor(contents, reason) {
    for (const [requestId, pending] of [...pendingAcks]) {
      if (pending.targetContents !== contents) continue;
      pendingAcks.delete(requestId);
      pending.reject(new Error(reason));
    }
  }

  function onInboxAck(event, raw) {
    const ack = validateInboxAck(raw);
    const pending = pendingAcks.get(ack.requestId);
    if (!pending || pending.targetContents !== event?.sender) return;
    pendingAcks.delete(ack.requestId);
    for (const entry of windows.values()) {
      entry.inbox = entry.inbox.filter((item) => item.requestId !== ack.requestId);
    }
    if (ack.ok) pending.resolve(ack);
    else pending.reject(new Error(ack.error || "The window refused the tabs."));
  }

  // --- windows ---

  function track(entry, win) {
    entry.win = win;
    windows.set(entry.windowId, entry);
    const contents = win.webContents;
    win.on?.("closed", () => {
      if (windows.get(entry.windowId) === entry) windows.delete(entry.windowId);
      if (entry.closeTimer) timers.clearTimeout(entry.closeTimer);
      failPendingFor(contents, "The window closed.");
      broadcast();
    });
    contents.on?.("render-process-gone", () => {
      failPendingFor(contents, "The window's renderer is gone.");
      entry.ready = false;
      if (entry.closing) returnPersistedTabs(entry);
    });
    contents.on?.("did-navigate", () => {
      // A reloaded document pulls its inbox again; nothing is pushed to it before that.
      entry.ready = false;
    });
  }

  function attachMain(win) {
    const entry = newEntry(MAIN_WINDOW_ID, "main");
    track(entry, win);
    win.on?.("close", () => {
      // Closing the main window ends the app: pop-outs close as they are and come back
      // on the next start (their tabs are not returned to a window that is going away).
      quitting = true;
      for (const other of windows.values()) {
        if (other.kind === "popout" && other.win && !other.win.isDestroyed()) {
          other.allowClose = true;
          other.win.close?.();
        }
      }
    });
    return entry;
  }

  async function openPopout({ windowId = newWindowId(), bounds = null, awaitingTabs = false, layout = null } = {}) {
    if (!isWindowId(windowId) || windowId === MAIN_WINDOW_ID || windows.has(windowId)) {
      throw new Error("Invalid pop-out window.");
    }
    const entry = newEntry(windowId, "popout");
    entry.bounds = normalizeBounds(bounds);
    entry.awaitingTabs = awaitingTabs;
    entry.layout = checkedLayout(layout);
    windows.set(windowId, entry);
    let created = null;
    try {
      created = await createWindow({
        windowId,
        bounds: entry.bounds,
        onCreated: (win) => {
          track(entry, win);
          interceptClose(entry, win);
        },
      });
    } catch (error) {
      if (windows.get(windowId) === entry) windows.delete(windowId);
      throw error;
    }
    if (!entry.win) {
      track(entry, created);
      interceptClose(entry, created);
    }
    rememberPopout(entry);
    broadcast();
    return entry;
  }

  function interceptClose(entry, win) {
    win.on?.("close", (event) => {
      if (quitting || entry.allowClose) return;
      event?.preventDefault?.();
      if (entry.closing) return;
      entry.closing = true;
      // The pop-out moves its tabs (with their state) back to the main window itself;
      // if it cannot (hung or gone), the main window takes them from its saved layout.
      send(win, "lens:window-close-requested", { windowId: entry.windowId });
      entry.closeTimer = later(() => {
        entry.closeTimer = null;
        returnPersistedTabs(entry);
      }, closeTimeoutMs);
    });
    const saveBounds = () => {
      if (win.isDestroyed?.() || typeof win.getBounds !== "function") return;
      entry.bounds = normalizeBounds(win.getBounds());
      if (!quitting) rememberPopout(entry);
    };
    win.on?.("resized", saveBounds);
    win.on?.("moved", saveBounds);
  }

  /** Fallback close: the main window adopts the pop-out's saved layout, then it closes. */
  async function returnPersistedTabs(entry) {
    if (entry.returning) return;
    entry.returning = true;
    if (entry.closeTimer) {
      timers.clearTimeout(entry.closeTimer);
      entry.closeTimer = null;
    }
    const main = liveEntry(MAIN_WINDOW_ID);
    if (main) {
      try {
        await deliver(main, {
          tabs: [],
          adoptWindowId: entry.windowId,
          forgetWindowId: entry.windowId,
          ...(entry.layout ? { adoptLayout: entry.layout } : {}),
        });
      } catch {
        // Keep going: the record goes; the saved layout stays for a later adopt.
      }
    }
    closePopoutNow(entry);
  }

  function closePopoutNow(entry) {
    forgetPopout(entry.windowId);
    entry.allowClose = true;
    if (entry.win && !entry.win.isDestroyed()) entry.win.close?.();
    broadcast();
  }

  function waitReady(entry, timeoutMs) {
    if (entry.ready) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = later(() => resolve(false), timeoutMs);
      entry.readyWaiters.push(() => {
        timers.clearTimeout(timer);
        resolve(true);
      });
    });
  }

  // --- IPC ---

  async function moveTabs(event, payload) {
    const source = senderEntry(event);
    if (!source) throw new Error("Only a Lens window can move its tabs.");
    const { target, tabs, closeSource } = validateMoveTabsPayload(payload);
    let destination;
    if (target.kind === "new") {
      // Loaded (its document committed) before anything is handed to it.
      destination = await openPopout({ bounds: target.bounds ?? null, awaitingTabs: true });
    } else {
      destination = liveEntry(target.windowId);
      if (!destination) throw new Error("That window is no longer open.");
      if (destination === source) throw new Error("The tabs are already in that window.");
    }

    const handed = [];
    const handBack = () => {
      for (const endpointId of handed.reverse()) {
        try {
          terminal.handOff(endpointId, destination.win.webContents, source.win.webContents);
        } catch {
          // The PTY stays where it is; it is never shared.
        }
      }
    };
    const outgoing = [];
    try {
      for (const tab of tabs) {
        let handedOff = false;
        if (tab.terminalEndpointId) {
          handedOff = terminal.handOff(tab.terminalEndpointId, source.win.webContents, destination.win.webContents).handedOff;
          if (handedOff) handed.push(tab.terminalEndpointId);
        }
        outgoing.push({ ...tab, ...(tab.terminalEndpointId ? { handedOff } : {}) });
      }
    } catch (error) {
      handBack();
      if (target.kind === "new") closePopoutNow(destination);
      throw error;
    }

    const closingSource = closeSource && source.kind === "popout";
    let ack;
    try {
      ack = await deliver(destination, {
        tabs: outgoing,
        fromWindowId: source.windowId,
        ...(closingSource ? { forgetWindowId: source.windowId } : {}),
      });
    } catch (error) {
      handBack();
      if (target.kind === "new" && liveEntry(destination.windowId)) closePopoutNow(destination);
      throw error;
    }
    bringForward(destination);
    if (closingSource) closePopoutNow(source);
    return { ok: true, windowId: destination.windowId, surfaceIds: ack.surfaceIds };
  }

  function takeInbox(event) {
    const entry = senderEntry(event);
    if (!entry) return { windowId: null, deliveries: [] };
    entry.ready = true;
    const waiters = entry.readyWaiters.splice(0);
    for (const wake of waiters) wake();
    return {
      windowId: entry.windowId,
      deliveries: [...entry.inbox],
      awaitingTabs: entry.awaitingTabs,
      // T-1806: the layout this pop-out last saved here (its storage may have lost it).
      ...(entry.kind === "popout" && entry.layout ? { savedLayout: entry.layout } : {}),
    };
  }

  /** T-1806: a pop-out mirrors its layout here; a main window has its own saved layout. */
  function saveLayout(event, raw) {
    const entry = senderEntry(event);
    if (!entry || entry.kind !== "popout") return false;
    // A pop-out being closed on purpose (its tabs went back) keeps no record.
    if (entry.allowClose && !quitting) return false;
    entry.layout = validateSavedLayout(raw);
    rememberPopout(entry);
    return true;
  }

  function publish(event, raw) {
    const entry = senderEntry(event);
    if (!entry) return [];
    const checked = validateWindowSnapshot(raw);
    entry.title = checked.title;
    entry.surfaces = checked.surfaces;
    if (entry.kind === "popout") entry.win.setTitle?.(`Lens · ${checked.title}`);
    broadcast();
    return snapshot();
  }

  function focusTab(event, raw) {
    if (!senderEntry(event)) throw new Error("Only a Lens window can focus a tab.");
    const { windowId, surfaceId, openFile } = validateFocusTab(raw);
    const target = liveEntry(windowId);
    if (!target) return false;
    send(target.win, "lens:window-focus-tab", { surfaceId, ...(openFile ? { openFile } : {}) });
    bringForward(target);
    return true;
  }

  function focusWindow(event, windowId) {
    if (!senderEntry(event)) throw new Error("Only a Lens window can focus a window.");
    const target = isWindowId(windowId) ? liveEntry(windowId) : null;
    if (!target) return false;
    bringForward(target);
    return true;
  }

  /** A pop-out left with nothing in it closes (its last tab moved or closed). */
  function closeSelf(event) {
    const entry = senderEntry(event);
    if (!entry || entry.kind !== "popout") return false;
    closePopoutNow(entry);
    return true;
  }

  const handlers = {
    "lens:window-move-tabs": moveTabs,
    "lens:window-take-inbox": takeInbox,
    "lens:window-publish": publish,
    "lens:window-focus-tab": focusTab,
    "lens:window-focus": focusWindow,
    "lens:window-close-self": closeSelf,
    "lens:window-save-layout": saveLayout,
  };

  /**
   * Bring back the pop-outs of the last run, one at a time: each next window opens only
   * after the previous one's renderer has pulled its inbox (or a timeout), so a restore
   * never bursts the Python bridge. Beyond the cap, the main window adopts their tabs.
   */
  async function restore() {
    const saved = readRecords();
    records = saved;
    const main = liveEntry(MAIN_WINDOW_ID);
    for (const [index, record] of saved.entries()) {
      if (quitting) return;
      if (index >= maxRestore) {
        forgetPopout(record.windowId);
        if (main) {
          await deliver(main, {
            tabs: [],
            adoptWindowId: record.windowId,
            forgetWindowId: record.windowId,
            ...(record.layout ? { adoptLayout: record.layout } : {}),
          }).catch(() => undefined);
        }
        continue;
      }
      let entry;
      try {
        entry = await openPopout({ windowId: record.windowId, bounds: record.bounds, layout: record.layout });
      } catch {
        forgetPopout(record.windowId);
        continue;
      }
      await waitReady(entry, restoreReadyTimeoutMs);
    }
  }

  return {
    attachMain,
    handlers,
    onInboxAck,
    install(ipcMain) {
      for (const [channel, handler] of Object.entries(handlers)) ipcMain.handle(channel, handler);
      ipcMain.on?.("lens:window-inbox-ack", onInboxAck);
    },
    restore,
    beginQuit() {
      quitting = true;
    },
    openPopout,
    windowIdOf(contents) {
      return entryOf(contents)?.windowId ?? null;
    },
    list: snapshot,
  };
}

module.exports = { createWorkbenchWindows, MAIN_WINDOW_ID };
