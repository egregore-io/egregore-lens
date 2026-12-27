// The few keys a focused website gives up to the Browser around it. They are
// read from real key presses on their way to the page; a page cannot make them.

/** "address", "back" or "forward", or null when the page keeps the key. */
function browserGuestShortcut(input, platform = process.platform) {
  if (!input || input.type !== "keyDown" || input.shift || input.isComposing) return null;
  const key = String(input.key ?? "").toLowerCase();
  const command = Boolean(input.control || input.meta);
  if (command && !input.alt && key === "l") return "address";
  // On a Mac Alt with an arrow moves by words.
  if (platform === "darwin") {
    if (!input.meta || input.control || input.alt) return null;
    return key === "[" ? "back" : key === "]" ? "forward" : null;
  }
  if (!input.alt || command) return null;
  return key === "arrowleft" ? "back" : key === "arrowright" ? "forward" : null;
}

/** Tells the window that owns the guest, and nobody else, which guest it was. */
function installBrowserGuestShortcuts(win, guest, platform) {
  guest.on("before-input-event", (event, input) => {
    const shortcut = browserGuestShortcut(input, platform);
    if (!shortcut || win.isDestroyed()) return;
    event.preventDefault();
    if (shortcut === "address") win.webContents.send("lens:browser-address-shortcut", guest.id);
    else if (!input.isAutoRepeat) win.webContents.send("lens:browser-walk-shortcut", guest.id, shortcut);
  });
}

module.exports = { browserGuestShortcut, installBrowserGuestShortcuts };
