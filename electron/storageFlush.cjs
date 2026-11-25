"use strict";

/**
 * A renderer's localStorage write is synchronous for the page, but Chromium
 * commits it to disk seconds later, so a quick quit can lose it (a Board
 * fold choice, 2026-11-25). The renderer asks for a flush right after a
 * write that must survive a restart (`lens:flush-storage`), and every
 * session's storage is flushed before quitting.
 */
function installStorageFlush({ ipcMain, app, session }) {
  ipcMain.handle("lens:flush-storage", (event) => {
    try {
      const target = event?.sender?.session ?? session.defaultSession;
      target.flushStorageData();
      return true;
    } catch (error) {
      console.warn("Could not flush renderer storage", error);
      return false;
    }
  });
  app.on("before-quit", () => {
    try {
      session.defaultSession.flushStorageData();
    } catch (error) {
      console.warn("Could not flush renderer storage before quitting", error);
    }
  });
}

module.exports = { installStorageFlush };
