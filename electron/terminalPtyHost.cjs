const os = require("node:os");

const DEFAULT_RING_BYTES = 1_000_000;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const DEFAULT_ALLOWED_COMMANDS = new Set([
  "bash",
  "cmd.exe",
  "fish",
  "powershell.exe",
  "pwsh",
  "sh",
  "zsh",
]);

function createTerminalPtyHost(options = {}) {
  const ptyFactory = options.ptyFactory ?? loadNodePty();
  const maxRingBytes = positiveInteger(options.maxRingBytes) ?? DEFAULT_RING_BYTES;
  const sessions = new Map();

  function attach(input) {
    const endpointId = normalizeEndpointId(input?.endpointId);
    let session = sessions.get(endpointId);
    if (!session) {
      session = createSession({
        endpointId,
        input,
        maxRingBytes,
        ptyFactory,
        remove: () => sessions.delete(endpointId),
      });
      sessions.set(endpointId, session);
    }
    return session.attach(input);
  }

  function close(endpointId) {
    const session = sessions.get(normalizeEndpointId(endpointId));
    if (!session) return;
    session.close();
  }

  return {
    attach,
    close,
    sessionCount: () => sessions.size,
  };
}

function createSession({ endpointId, input, maxRingBytes, ptyFactory, remove }) {
  const attachers = new Map();
  const ring = [];
  let ringBytes = 0;
  let seq = 0;
  let closed = false;
  const command = resolveCommand(input.command, optionsAllowedCommands(input.allowedCommands));
  const pty = ptyFactory.spawn(
    command,
    Array.isArray(input.args) ? input.args : [],
    {
      cols: positiveInteger(input.cols) ?? DEFAULT_COLS,
      rows: positiveInteger(input.rows) ?? DEFAULT_ROWS,
      cwd: input.cwd || os.homedir(),
      env: { ...process.env, ...(input.env && typeof input.env === "object" ? input.env : {}) },
    },
  );
  const disposables = [
    pty.onData((data) => emitOutput(String(data))),
    pty.onExit((event) => {
      closed = true;
      emitFrame({
        endpointId,
        kind: "exit",
        exitCode: event?.exitCode ?? null,
        signal: event?.signal ?? null,
      });
      remove();
    }),
  ];

  function emitOutput(data) {
    seq += 1;
    const frame = { endpointId, kind: "output", seq, data };
    ring.push(frame);
    ringBytes += Buffer.byteLength(data);
    while (ringBytes > maxRingBytes && ring.length > 0) {
      const removed = ring.shift();
      ringBytes -= Buffer.byteLength(removed.data);
    }
    emitFrame(frame);
  }

  function emitFrame(frame) {
    for (const attacher of attachers.values()) attacher.onFrame(frame);
  }

  function attach(attachInput) {
    if (closed) throw new Error(`Terminal session is closed: ${endpointId}`);
    const attachId = attachInput.attachId || cryptoRandomId();
    const onFrame =
      typeof attachInput.onFrame === "function" ? attachInput.onFrame : () => {};
    attachers.set(attachId, { onFrame });
    for (const frame of ring) onFrame({ ...frame, replay: true });
    let detached = false;
    return {
      attachId,
      write(data) {
        if (detached || !attachInput.writable) return;
        pty.write(String(data));
      },
      resize(cols, rows) {
        if (detached || attachInput.resizePty !== true) return;
        const safeCols = positiveInteger(cols);
        const safeRows = positiveInteger(rows);
        if (!safeCols || !safeRows) return;
        pty.resize(safeCols, safeRows);
      },
      detach() {
        if (detached) return;
        detached = true;
        attachers.delete(attachId);
      },
      close() {
        if (detached) return;
        detached = true;
        attachers.delete(attachId);
        close();
      },
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const disposable of disposables) disposable?.dispose?.();
    attachers.clear();
    pty.kill();
    remove();
  }

  return { attach, close };
}

function loadNodePty() {
  try {
    return require("node-pty");
  } catch (error) {
    throw new Error(
      `node-pty is required for Lens real terminals. Install/rebuild node-pty for this Electron runtime: ${error.message}`,
    );
  }
}

function normalizeEndpointId(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("Terminal endpointId is required.");
  }
  return value.trim();
}

function positiveInteger(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return Math.round(numeric);
}

function defaultShell() {
  if (process.platform === "win32") {
    return process.env.ComSpec || "powershell.exe";
  }
  return process.env.SHELL || "/bin/sh";
}

function resolveCommand(command, allowedCommands = DEFAULT_ALLOWED_COMMANDS) {
  const resolved = command || defaultShell();
  const name = pathBasename(resolved).toLowerCase();
  if (!allowedCommands.has(name)) {
    throw new Error(`Terminal command is not allowed: ${resolved}`);
  }
  return resolved;
}

function optionsAllowedCommands(value) {
  if (!Array.isArray(value)) return DEFAULT_ALLOWED_COMMANDS;
  return new Set(value.map((command) => pathBasename(String(command)).toLowerCase()));
}

function pathBasename(value) {
  return String(value).split(/[\\/]/).pop() || "";
}

function cryptoRandomId() {
  return Math.random().toString(36).slice(2);
}

module.exports = {
  createTerminalPtyHost,
};
