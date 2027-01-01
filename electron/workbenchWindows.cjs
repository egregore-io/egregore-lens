// OS windows of one Lens app (shared window handling, c91577e42): the main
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
// webContents by the owner check before the destination takes the tab; on any
// failure it is handed back. No two windows ever own one PTY.
//
// each pop-out's serialized layout is also mirrored here (lens:window-save-layout)
// and kept in the pop-out list on disk, so a renderer storage failure (the case:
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
const { createReloadGuard } = require("./processDeaths.cjs");

const MAIN_WINDOW_ID = "main";
const STORE_VERSION = 1;

/**
 * @param {object} deps
 * @param {(options: {windowId: string, bounds: object|null, onCreated: (win: any) => void}) => Promise<any>} deps.createWindow
 * the main window's own creator (same webPreferences, guards, tracking); resolves
 *   once the app entry has loaded.
 * @param {(win: any, channel: string, payload: any) => void} deps.send
 * @param {{handOff(endpointId: string, from: any, to: any): {handedOff: boolean}}} deps.terminal
 * @param {{read(): any, write(value: any): void}} deps.store persisted pop-out list
 * @param {() => string} deps.newWindowId
 * @param {(tag: string, event: string, summary: string, level: string, outcome: string, data: object) => void} [deps.log]
 */
function createWorkbenchWindows(deps) {
  const {
    createWindow,
    send,
    terminal,
    store,
    newWindowId,
    log = () => undefined,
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
      // the pop-out's own serialized layout, mirrored from its renderer.
      layout: null,
      allowClose: false,
      closing: false,
      closeAcknowledged: false,
      closeTimer: null,
      /** Why it closes, once that is known. */
      closes: null,
      /** How close was triggered ("titlebar" vs "os_or_renderer") when cause is "asked". */
      closeOrigin: null,
      /** Shown, so that losing it means losing something. */
      opened: false,
      openedAt: Date.now(),
      // A pop-out made for a move expects its first tabs: it must not close as empty.
      awaitingTabs: false,
      /** In-flight non-closing outbound moves from this window (must settle before closing it). */
      inFlightMoves: new Set(),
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
        markDone();
        reject(new Error("The window did not take the tabs in time."));
      }, ackTimeoutMs);
      let settled = false;
      let finishSettled = null;
      const done = new Promise((res) => {
        finishSettled = res;
      });
      const markDone = () => {
        if (settled) return;
        settled = true;
        finishSettled?.();
      };
      const dispatched = Boolean(entry.ready);
      pendingAcks.set(requestId, {
        targetContents: entry.win.webContents,
        dispatched,
        done,
        resolve: (ack) => {
          timers.clearTimeout(timer);
          markDone();
          resolve(ack);
        },
        reject: (error) => {
          timers.clearTimeout(timer);
          markDone();
          reject(error);
        },
      });
      entry.inbox.push(message);
      entry.awaitingTabs = false;
      if (dispatched) send(entry.win, "lens:window-inbox", message);
    });
  }

  function failPendingFor(contents, reason, options = {}) {
    const undispatchedOnly = Boolean(options.undispatchedOnly);
    const failedIds = new Set();
    for (const [requestId, pending] of [...pendingAcks]) {
      if (pending.targetContents !== contents) continue;
      if (undispatchedOnly && pending.dispatched) continue;
      pendingAcks.delete(requestId);
      failedIds.add(requestId);
      pending.reject(new Error(reason));
    }
    if (failedIds.size > 0) {
      for (const entry of windows.values()) {
        if (entry.win?.webContents === contents) {
          entry.inbox = entry.inbox.filter((item) => !failedIds.has(item.requestId));
        }
      }
    }
  }

  async function waitDispatchedInbound(entry) {
    const contents = entry.win?.webContents;
    if (!contents) return;
    for (;;) {
      const active = [...pendingAcks.values()]
        .filter((pending) => pending.targetContents === contents && pending.dispatched)
        .map((pending) => pending.done);
      if (active.length === 0) return;
      await Promise.allSettled(active);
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
      if (entry.kind !== "popout" || !entry.opened) return;
      const cause = quitting ? "quit" : entry.closes ?? "vanished";
      const data = {
        windowId: entry.windowId,
        cause,
        ...(entry.closeOrigin ? { origin: entry.closeOrigin } : {}),
        ageMs: Math.max(0, Date.now() - entry.openedAt),
      };
      log("window:closed", "lens.window.closed", `A separate window closed (${cause})`, cause === "vanished" ? "error" : "info", cause, data);
      if (cause === "vanished") void bringBack(entry);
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

  /** Nobody closed it: the same window again, where it stood and with its tabs. */
  const comebacks = new Map();
  async function bringBack({ windowId, bounds, layout }) {
    const guard = comebacks.get(windowId) ?? createReloadGuard();
    comebacks.set(windowId, guard);
    const { allowed, attempt } = guard.next();
    const say = (outcome, level) => log("window:back", "lens.window.brought_back", `A separate window that vanished: ${outcome}`, level, outcome, { windowId, attempt });
    if (!allowed) return say("given_up", "error");
    try {
      await openPopout({ windowId, bounds, layout });
      say("recovered", "info");
    } catch {
      say("failed", "error");
    }
  }

  function attachMain(win) {
    const entry = newEntry(MAIN_WINDOW_ID, "main");
    track(entry, win);
    win.on?.("close", (event) => {
      if (deps.deferQuit?.(event)) return;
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
    entry.opened = true;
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
      entry.closeAcknowledged = false;
      entry.closes ??= "asked";
      entry.closeOrigin ??= "os_or_renderer";
      // Fence new arrivals immediately and reject any deliveries never dispatched to the renderer.
      // Already-dispatched deliveries settle by their actual renderer ACK (FIFO ahead of
      // close-requested) so adopted tabs and PTYs are never rolled back into duplicates.
      failPendingFor(win.webContents, "That window is closing.", { undispatchedOnly: true });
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

  async function waitInFlightMoves(entry) {
    while (entry.inFlightMoves && entry.inFlightMoves.size > 0) {
      await Promise.allSettled([...entry.inFlightMoves]);
    }
  }

  /** Fallback close: the main window adopts the pop-out's saved layout, then it closes. */
  async function returnPersistedTabs(entry) {
    if (entry.returning || entry.allowClose) return;
    entry.returning = true;
    if (entry.closeTimer) {
      timers.clearTimeout(entry.closeTimer);
      entry.closeTimer = null;
    }
    await waitInFlightMoves(entry);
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
    closePopoutNow(entry, "asked");
  }

  function closePopoutNow(entry, cause) {
    entry.closes ??= cause;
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

  function onCloseAck(event) {
    const entry = senderEntry(event);
    if (!entry || entry.kind !== "popout" || !entry.closing || entry.returning || entry.allowClose) return;
    entry.closeAcknowledged = true;
    if (entry.closeTimer) {
      timers.clearTimeout(entry.closeTimer);
      entry.closeTimer = null;
    }
  }

  async function moveTabs(event, payload) {
    const source = senderEntry(event);
    if (!source) throw new Error("Only a Lens window can move its tabs.");
    if (source.returning || source.allowClose) {
      throw new Error("The window is already returning its tabs.");
    }
    // The pop-out renderer answered close interception: cancel the hung-window fallback kill
    // timer before validation/delivery so oversize errors or slow Main acks never force-close it.
    // Capture `source.closing` at entry so non-final batches of a multi-batch close (which omit
    // `closeSource: true`) also roll back close state on failure, while a pre-existing drag-out
    // move that started before close interception cannot cancel an active close.
    const abortPopoutCloseOnFailure =
      source.kind === "popout" && (Boolean(payload && payload.closeSource === true) || Boolean(source.closing));
    const abortPopoutClose = () => {
      source.closing = false;
      source.closeAcknowledged = false;
      source.closes = null;
      source.closeOrigin = null;
    };
    if (source.kind === "popout" && source.closeTimer) {
      timers.clearTimeout(source.closeTimer);
      source.closeTimer = null;
    }
    let checked;
    try {
      checked = validateMoveTabsPayload(payload);
    } catch (error) {
      if (abortPopoutCloseOnFailure) abortPopoutClose();
      throw error;
    }
    const { target, tabs, closeSource } = checked;
    let destination;
    try {
      if (target.kind === "new") {
        // Loaded (its document committed) before anything is handed to it.
        destination = await openPopout({ bounds: target.bounds ?? null, awaitingTabs: true });
      } else {
        destination = liveEntry(target.windowId);
        if (!destination) throw new Error("That window is no longer open.");
        if (destination === source) throw new Error("The tabs are already in that window.");
        if (destination.closing || destination.returning || destination.allowClose) {
          throw new Error("That window is closing.");
        }
      }
    } catch (error) {
      if (abortPopoutCloseOnFailure) abortPopoutClose();
      throw error;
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
      if (target.kind === "new") closePopoutNow(destination, "tabs_refused");
      if (abortPopoutCloseOnFailure) abortPopoutClose();
      throw error;
    }

    const closingSource = closeSource && source.kind === "popout";
    let finishMove = null;
    let moveToken = null;
    if (!closingSource && source.inFlightMoves) {
      moveToken = new Promise((resolve) => {
        finishMove = resolve;
      });
      source.inFlightMoves.add(moveToken);
    }
    let ack;
    try {
      ack = await deliver(destination, {
        tabs: outgoing,
        fromWindowId: source.windowId,
        ...(closingSource ? { forgetWindowId: source.windowId } : {}),
      });
    } catch (error) {
      handBack();
      if (target.kind === "new" && liveEntry(destination.windowId)) closePopoutNow(destination, "tabs_not_taken");
      if (closingSource || abortPopoutCloseOnFailure) abortPopoutClose();
      throw error;
    } finally {
      if (moveToken && source.inFlightMoves) source.inFlightMoves.delete(moveToken);
      finishMove?.();
    }
    bringForward(destination);
    if (closingSource) {
      await waitInFlightMoves(source);
      await waitDispatchedInbound(source);
      closePopoutNow(source, "asked");
    }
    return { ok: true, windowId: destination.windowId, surfaceIds: ack.surfaceIds };
  }

  function takeInbox(event) {
    const entry = senderEntry(event);
    if (!entry) return { windowId: null, deliveries: [] };
    entry.ready = true;
    const contents = entry.win?.webContents;
    for (const item of entry.inbox) {
      const pending = pendingAcks.get(item.requestId);
      if (pending && pending.targetContents === contents) pending.dispatched = true;
    }
    const waiters = entry.readyWaiters.splice(0);
    for (const wake of waiters) wake();
    return {
      windowId: entry.windowId,
      deliveries: [...entry.inbox],
      awaitingTabs: entry.awaitingTabs,
      // the layout this pop-out last saved here (its storage may have lost it).
      ...(entry.kind === "popout" && entry.layout ? { savedLayout: entry.layout } : {}),
    };
  }

  /** a pop-out mirrors its layout here; a main window has its own saved layout. */
  function saveLayout(event, raw) {
    const entry = senderEntry(event);
    if (!entry || entry.kind !== "popout") return false;
    // Never overwrite an un-restored mirrored layout before the pop-out has pulled its inbox.
    if (!entry.ready && entry.layout) return false;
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
    entry.closing = true;
    failPendingFor(entry.win.webContents, "That window is closing.", { undispatchedOnly: true });
    const hasDispatched = [...pendingAcks.values()].some(
      (pending) => pending.targetContents === entry.win?.webContents && pending.dispatched,
    );
    if ((entry.inFlightMoves && entry.inFlightMoves.size > 0) || hasDispatched) {
      return Promise.all([waitInFlightMoves(entry), waitDispatchedInbound(entry)]).then(() => {
        closePopoutNow(entry, "empty");
        return true;
      });
    }
    closePopoutNow(entry, "empty");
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

  async function adoptRestoredIntoMain(main, record, reason) {
    if (!main) {
      log("windows", "lens.window.restore_adopt_failed", "Main window unavailable to adopt saved pop-out tabs.", "warn", "failed", {
        windowId: record.windowId,
        reason,
      });
      return;
    }
    try {
      await deliver(main, {
        tabs: [],
        adoptWindowId: record.windowId,
        forgetWindowId: record.windowId,
        ...(record.layout ? { adoptLayout: record.layout } : {}),
      });
      forgetPopout(record.windowId);
    } catch (error) {
      log("windows", "lens.window.restore_adopt_failed", "Main window did not adopt saved pop-out tabs.", "warn", "failed", {
        windowId: record.windowId,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Bring back the pop-outs of the last run, one at a time: each next window opens only
   * after the previous one's renderer has pulled its inbox (or a timeout), so a restore
   * never bursts the Python bridge. Beyond the cap (or if a pop-out fails to open), the
   * main window adopts its tabs; the saved record is dropped only after main accepts them.
   */
  async function restore() {
    const saved = readRecords();
    records = saved;
    const main = liveEntry(MAIN_WINDOW_ID);
    for (const [index, record] of saved.entries()) {
      if (quitting) return;
      if (index >= maxRestore) {
        await adoptRestoredIntoMain(main, record, "cap_exceeded");
        continue;
      }
      let entry;
      try {
        entry = await openPopout({ windowId: record.windowId, bounds: record.bounds, layout: record.layout });
      } catch (error) {
        log("windows", "lens.window.restore_open_failed", "Could not reopen saved pop-out; returning its tabs to main.", "warn", "failed", {
          windowId: record.windowId,
          error: error instanceof Error ? error.message : String(error),
        });
        await adoptRestoredIntoMain(main, record, "open_failed");
        continue;
      }
      await waitReady(entry, restoreReadyTimeoutMs);
    }
  }

  return {
    attachMain,
    handlers,
    onInboxAck,
    onCloseAck,
    install(ipcMain) {
      for (const [channel, handler] of Object.entries(handlers)) ipcMain.handle(channel, handler);
      ipcMain.on?.("lens:window-inbox-ack", onInboxAck);
      ipcMain.on?.("lens:window-close-ack", onCloseAck);
    },
    restore,
    beginQuit() {
      quitting = true;
    },
    noteWindowCommandClose(contents) {
      const entry = entryOf(contents);
      if (entry && entry.kind === "popout") entry.closeOrigin = "titlebar";
    },
    openPopout,
    windowIdOf(contents) {
      return entryOf(contents)?.windowId ?? null;
    },
    list: snapshot,
  };
}

module.exports = { createWorkbenchWindows, MAIN_WINDOW_ID };
