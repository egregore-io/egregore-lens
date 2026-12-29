function defaultChannelFactory() {
  const { MessageChannelMain } = require("electron");
  return new MessageChannelMain();
}

const DEFAULT_WORKER_READ_COMMANDS = new Set([
  "nexus.observe_tail",
  "nexus.session_transcript",
  "nexus.chat_cache_read",
  "chat_cache_read",
]);

const WORKER_COMMAND_ALIASES = new Map([
  ["chat_cache_read", "nexus.chat_cache_read"],
]);

/**
 * Create a direct main-process <-> Web Worker MessagePort for a BrowserWindow.
 *
 * Raw stream pushes and allowlisted transcript/cache reads travel over Mojo
 * straight to the worker thread without crossing ipcRenderer on the UI thread.
 */
function createStreamPortBridge({
  invoke,
  allowedCommands = DEFAULT_WORKER_READ_COMMANDS,
  channelFactory = defaultChannelFactory,
} = {}) {
  const ports = new Map();

  function detach(win) {
    const entry = ports.get(win);
    if (!entry) return;
    ports.delete(win);
    if (entry.onClosed) {
      if (typeof win.removeListener === "function") win.removeListener("closed", entry.onClosed);
      else if (typeof win.off === "function") win.off("closed", entry.onClosed);
    }
    try { entry.port1.close(); } catch {}
  }

  function attach(win) {
    if (!win || win.isDestroyed?.()) return null;
    detach(win);
    const { port1, port2 } = channelFactory();
    const onClosed = () => detach(win);
    const entry = { port1, onClosed, attachedAt: Date.now() };
    ports.set(win, entry);

    port1.on("message", (event) => {
      const msg = event?.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "invoke" && typeof msg.cmd === "string") {
        if (!allowedCommands.has(msg.cmd)) {
          port1.postMessage({ type: "invoke-reply", id: msg.id, ok: false, error: `command_not_allowed:${msg.cmd}` });
          return;
        }
        const targetCmd = WORKER_COMMAND_ALIASES.get(msg.cmd) || msg.cmd;
        Promise.resolve()
          .then(() => invoke(targetCmd, msg.args ?? {}))
          .then(
            (value) => {
              if (ports.get(win) === entry) {
                port1.postMessage({ type: "invoke-reply", id: msg.id, ok: true, value });
              }
            },
            (err) => {
              if (ports.get(win) === entry) {
                port1.postMessage({
                  type: "invoke-reply",
                  id: msg.id,
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            },
          );
      } else if (msg.type === "ping") {
        port1.postMessage({ type: "pong", at: Date.now(), nonce: msg.nonce });
      }
    });
    port1.start();

    win.once?.("closed", onClosed);
    win.webContents.postMessage("lens:stream-port", null, [port2]);
    return entry;
  }

  function forwardEvent(eventName, payload) {
    let sent = 0;
    for (const [win, entry] of ports) {
      if (win.isDestroyed?.()) {
        detach(win);
        continue;
      }
      try {
        entry.port1.postMessage({ type: "event", event: eventName, payload });
        sent += 1;
      } catch {
        detach(win);
      }
    }
    return sent;
  }

  return {
    attach,
    detach,
    forwardEvent,
    size: () => ports.size,
    closeAll: () => {
      for (const win of [...ports.keys()]) detach(win);
    },
  };
}

module.exports = {
  createStreamPortBridge,
  DEFAULT_WORKER_READ_COMMANDS,
};
