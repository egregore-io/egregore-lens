"use strict";

/**
 * On Linux a right press on a window's drag area asks the window manager for its
 * own menu (Move, Resize, Always on Top). While that is open, the window manager
 * keeps every press and key of the whole screen, and the page never hears of it.
 * Refused here, the same press goes on to the page like any other.
 * On Windows the menu belongs to the system's title bar habits, and stays.
 */
function keepSystemMenuAway(win, platform = process.platform) {
  if (platform !== "linux") return;
  win.on("system-context-menu", (event) => event.preventDefault());
}

module.exports = { keepSystemMenuAway };
