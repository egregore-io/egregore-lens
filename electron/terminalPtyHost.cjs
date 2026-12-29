const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { stripManagedGraphicsEnv } = require("./graphicsCard.cjs");
const { randomUUID } = require("node:crypto");
const { createOperatorDrawerControl } = require("./operatorDrawerControl.cjs");

/**
 * Lens main owns the user's local shells (shell B, §5/§6).
 *
 * The renderer never chooses what runs: it names a profile, and main resolves the program,
 * its argv and its environment. The only profile today is `user-shell`: the passwd login
 * shell, listed in /etc/shells, run as `-l -i` with an allowlisted environment. Every
 * endpoint belongs to the owner (a webContents) that created it; no other owner can attach,
 * read its replay, type, resize, or close it.
 */

const DEFAULT_RING_BYTES = 1_000_000;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const MAX_GEOMETRY = 1000;

const USER_SHELL_PROFILE = "user-shell";
const USER_SHELL_IMPORT_PROFILE = "user-shell-import";
const OPERATOR_RUN_PREFIX = "local-run:";
const SESSION_SHELL_PREFIX = "local-session-shell:";
const MAX_SESSION_SHELL_ID = 4096;
const SHELL_PREPARATION_TTL_MS = 15_000;
const DRAWER_RUN_DIALECTS = new Set(["bash", "zsh", "sh", "shell"]);

/** Names copied from Lens main's desktop environment into shell B (§5, D3). */
const SHELL_ENV_ALLOWED_NAMES = new Set([
  "PATH",
  "LANG",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "SSH_AUTH_SOCK",
]);
const SHELL_ENV_ALLOWED_PREFIXES = ["LC_"];

/** §5 deny list; guards the prefix-matched names (LC_*) of the base env. */
const SHELL_ENV_DENIED = [
  /^NEXUS_/i,
  /^CLAUDE_CODE_SESSION_ID$/i,
  /_KEY$/i,
  /_TOKEN$/i,
  /_SECRET$/i,
  /_PASSWORD$/i,
  /_CREDENTIALS$/i,
  /_AUTH/i,
  /^LD_PRELOAD$/i,
  /^LD_LIBRARY_PATH$/i,
  /^BASH_ENV$/i,
  /^ENV$/i,
  /^PROMPT_COMMAND$/i,
  /^NODE_OPTIONS$/i,
];

const FALLBACK_PATH = "/usr/local/bin:/usr/bin:/bin";

class TerminalAccessError extends Error {
  constructor(message) {
    super(message);
    this.name = "TerminalAccessError";
  }
}

/**
 * @param {object} [options]
 * @param {{spawn: Function}} [options.ptyFactory] node-pty or a test double.
 * @param {number} [options.maxRingBytes]
 * @param {object} [options.system] Injectable system facts (tests): `userInfo()`,
 *   `readEtcShells()`, `realpath(p)`, `stat(p)`, `accessDirectory(p)` (throws when the user
 *   cannot enter the folder), `env` (the source for allowlisted values).
 */
function createTerminalPtyHost(options = {}) {
  let ptyFactory = options.ptyFactory ?? null;
  const maxRingBytes = positiveInteger(options.maxRingBytes) ?? DEFAULT_RING_BYTES;
  const system = { ...defaultSystem(), ...(options.system ?? {}) };
  const sessions = new Map();
  const pendingShells = new Map();
  const createDrawerControl = options.createDrawerControl ?? createOperatorDrawerControl;

  function spawnSession(endpointId, ownerId, profile, input, managedDrawer) {
    const spawnPlan = resolveProfile(profile, input, system);
    const control = managedDrawer && path.basename(spawnPlan.env.SHELL) === "zsh"
      ? createDrawerControl(spawnPlan)
      : null;
    let session;
    try {
      ptyFactory ??= loadNodePty();
      session = createSession({
        endpointId,
        ownerId,
        profile,
        spawnPlan: control ? { ...spawnPlan, env: control.env } : spawnPlan,
        control,
        cols: boundedGeometry(input?.cols) ?? DEFAULT_COLS,
        rows: boundedGeometry(input?.rows) ?? DEFAULT_ROWS,
        maxRingBytes,
        ptyFactory,
        system,
        remove: () => {
          if (sessions.get(endpointId) === session) sessions.delete(endpointId);
          const pending = pendingShells.get(endpointId);
          if (pending?.session === session) {
            clearTimeout(pending.timeout);
            pendingShells.delete(endpointId);
          }
        },
      });
    } catch (error) {
      control?.close();
      throw error;
    }
    sessions.set(endpointId, session);
    return session;
  }

  /** An explicit Shell or Run can prepare a cold PTY, but cannot expose
   * it until the request's live folder and visit accept that exact start. */
  function prepareSessionShell(input) {
    const ownerId = normalizeOwnerId(input?.ownerId);
    const endpointId = normalizeEndpointId(input?.endpointId);
    if (input.endpointId !== endpointId || !isSessionShellEndpoint(endpointId)) {
      throw new TerminalAccessError("Opening Shell requires an exact session Shell drawer binding.");
    }
    const session = sessions.get(endpointId);
    if (session) {
      if (session.ownerId !== ownerId) {
        throw new TerminalAccessError("Terminal endpoint belongs to another window.");
      }
      if (pendingShells.has(endpointId)) return { preparing: true };
      return { started: false };
    }
    // Startup cwd is irrelevant to a live shell. With no current folder
    // proof, preparation is a warm-only lookup and must never spawn.
    if (typeof input.cwd !== "string" || !input.cwd) return { needsFolder: true };
    const prepared = spawnSession(endpointId, ownerId, USER_SHELL_PROFILE, { cwd: input.cwd }, true);
    const preparationId = randomUUID();
    const entry = {
      session: prepared, preparationId,
      timeout: setTimeout(() => finishSessionShell({ ownerId, endpointId, preparationId, accept: false }), SHELL_PREPARATION_TTL_MS),
    };
    entry.timeout.unref();
    pendingShells.set(endpointId, entry);
    return { started: true, preparationId };
  }

  function finishSessionShell({ ownerId, endpointId, preparationId, accept }) {
    const entry = pendingShells.get(endpointId);
    if (!entry || entry.preparationId !== preparationId || entry.session.ownerId !== ownerId ||
        sessions.get(endpointId) !== entry.session || typeof accept !== "boolean") return false;
    pendingShells.delete(endpointId);
    clearTimeout(entry.timeout);
    if (!accept) entry.session.close();
    return true;
  }

  function discardPreparedShells(ownerId) {
    for (const [endpointId, entry] of pendingShells) {
      if (entry.session.ownerId === ownerId) {
        finishSessionShell({ ownerId, endpointId, preparationId: entry.preparationId, accept: false });
      }
    }
  }

  /**
   * Attach `ownerId` to `endpointId`. Only ordinary local shells can be created here.
   * Renderer-supplied spawn fields (command, args, env, allowedCommands, writable,
   * resizePty, ...) are never read.
   */
  function attach(input) {
    const ownerId = normalizeOwnerId(input?.ownerId);
    const endpointId = normalizeEndpointId(input?.endpointId);
    if (endpointId.startsWith(OPERATOR_RUN_PREFIX)) {
      throw new TerminalAccessError("This old Run pane is retired. Open your Shell drawer instead.");
    }
    const sessionShell = endpointId.startsWith(SESSION_SHELL_PREFIX);
    if (sessionShell && (
      input.endpointId !== endpointId || !isSessionShellEndpoint(endpointId) || input.operatorDrawer !== true
    )) {
      // Do not let an unmarked or ambiguous attachment claim a session drawer's key.
      throw new TerminalAccessError("This endpoint requires an exact session Shell drawer binding.");
    }
    // Every attach, warm or cold, must name a supported profile before any handle or replay.
    const profile = assertSupportedProfile(input?.profile);
    let session = sessions.get(endpointId);
    if (session && session.ownerId !== ownerId) {
      throw new TerminalAccessError(sessionShell
        ? "Terminal endpoint belongs to another window."
        : `Terminal endpoint belongs to another window: ${endpointId}`);
    }
    if (session && session.profile !== profile) {
      throw new TerminalAccessError(`Terminal endpoint was opened with another profile: ${endpointId}`);
    }
    if (pendingShells.has(endpointId)) {
      throw new TerminalAccessError("This session’s Shell has not been accepted.");
    }
    if (!session) {
      if (sessionShell) {
        throw new TerminalAccessError("This session's Shell is not running. Open Shell or use Run in its chat to start it.");
      }
      session = spawnSession(endpointId, ownerId, profile, input, false);
    }
    return session.attach({ attachId: input.attachId, onFrame: input.onFrame });
  }

  function operatorSession(endpointId, ownerId) {
    const id = normalizeEndpointId(endpointId);
    if (endpointId !== id || !isSessionShellEndpoint(id)) {
      throw new TerminalAccessError("Run is limited to your local Shell drawer.");
    }
    const session = sessions.get(id);
    if (session && session.ownerId !== ownerId) {
      throw new TerminalAccessError("Your Shell drawer belongs to another window.");
    }
    if (pendingShells.has(id)) throw new TerminalAccessError("This session’s Shell has not been accepted.");
    return session;
  }

  // A restarted shell may reuse the endpoint ID but never owns an old attachment.
  function bindOperatorRun(input, ownerId) {
    const rawCommand = input?.command;
    if (typeof rawCommand !== "string") {
      throw new TerminalAccessError("Run requires a readable shell block.");
    }
    const command = rawCommand.replace(/\r\n/g, "\n");
    if (!command.trim()) {
      throw new TerminalAccessError("Run requires a non-empty shell block.");
    }
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(command.replace(/[\n\t]/g, ""))) {
      throw new TerminalAccessError("Run requires a readable shell block without control characters.");
    }
    const language = input.language;
    if (!DRAWER_RUN_DIALECTS.has(language)) {
      throw new TerminalAccessError("This shell language is not supported for Run.");
    }
    const endpointId = input.endpointId;
    const session = operatorSession(endpointId, ownerId);
    if (!session) throw new TerminalAccessError("Open this session's Shell before using Run.");
    const dialect = language === "shell" ? "zsh" : language;
    const isCurrent = () => sessions.get(endpointId) === session;
    return {
      state: () => {
        if (!isCurrent()) return "replaced";
        if (!session.control) return "unsupported";
        if (session.hasPendingWrites()) return "busy";
        return session.control.state();
      },
      hasAttach: (handle) => isCurrent() && session.hasAttach(handle),
      async submit(handle, canSend) {
        const isLive = () =>
          isCurrent() &&
          session.hasAttach(handle) &&
          (typeof canSend !== "function" || canSend() === true);
        if (!isLive()) {
          throw new TerminalAccessError("Your Shell changed. Nothing was sent.");
        }
        if (session.hasPendingWrites()) return "busy";
        // These are the only child interpreters the Zsh widget may choose.
        if (dialect === "bash") resolveLoginShell("/usr/bin/bash", system);
        if (dialect === "sh") resolveLoginShell("/bin/sh", system);
        const prompt = session.control?.ready();
        if (!prompt) return "busy";
        const status = await session.control.submit(prompt, dialect, command, isLive);
        if (status === "retired") {
          throw new TerminalAccessError("Your Shell changed. Nothing was sent.");
        }
        return status;
      },
    };
  }

  /** Close an endpoint; only its owner may. Unknown endpoints are a no-op. */
  function close(endpointId, ownerId) {
    const owner = normalizeOwnerId(ownerId);
    const session = sessions.get(normalizeEndpointId(endpointId));
    if (!session) return;
    if (session.ownerId !== owner) {
      throw new TerminalAccessError(`Terminal endpoint belongs to another window: ${endpointId}`);
    }
    session.close();
  }

  /**
   * (shared window handling): hand a running endpoint to another window,
   * explicitly. Only its owner may give it; the old owner's attachments end, so the two
   * windows never share it. A Shell still awaiting acceptance cannot move. No session:
   * nothing to hand (false).
   */
  function transferOwner({ endpointId, fromOwnerId, toOwnerId }) {
    const id = normalizeEndpointId(endpointId);
    const from = normalizeOwnerId(fromOwnerId);
    const to = normalizeOwnerId(toOwnerId);
    const session = sessions.get(id);
    if (!session) return false;
    if (session.ownerId !== from) {
      throw new TerminalAccessError("Terminal endpoint belongs to another window.");
    }
    if (pendingShells.has(id)) {
      throw new TerminalAccessError("This session’s Shell has not been accepted.");
    }
    if (from === to) return true;
    session.detachAll();
    session.ownerId = to;
    return true;
  }

  /** Kill every endpoint an owner created (its window is gone; nobody else may attach). */
  function closeOwnedBy(ownerId) {
    const owner = normalizeOwnerId(ownerId);
    for (const session of [...sessions.values()]) {
      if (session.ownerId === owner) session.close();
    }
  }

  return {
    attach,
    transferOwner,
    prepareSessionShell,
    finishSessionShell,
    discardPreparedShells,
    bindOperatorRun,
    close,
    closeOwnedBy,
    sessionCount: () => sessions.size,
  };
}

function createPtyWriter(pty, system, { trackPendingWrites = false, onWriteError } = {}) {
  const writeFd = system?.writeFd || fs.write;
  // Keep ordinary terminals on node-pty directly; only operator drawer shells
  // need tracked userspace -> kernel write accounting for Run ordering.
  const useDirectFd =
    trackPendingWrites &&
    Number.isInteger(pty?.fd) &&
    pty.fd >= 0 &&
    pty._writeStream &&
    typeof pty._writeStream.write === "function";
  if (!useDirectFd) {
    return {
      write(data) {
        pty.write(data);
      },
      hasPendingWrites() {
        return typeof pty?.hasPendingWrites === "function" ? Boolean(pty.hasPendingWrites()) : false;
      },
      dispose() {},
    };
  }
  const queue = [];
  const fallbackQueue = [];
  let writing = false;
  let drainingFallback = false;
  let retryImmediate = null;
  let disposed = false;
  let writeFailed = false;
  function flushFallback() {
    if (drainingFallback) return;
    drainingFallback = true;
    try {
      while (!disposed && fallbackQueue.length > 0) {
        pty.write(fallbackQueue.shift());
      }
    } finally {
      drainingFallback = false;
    }
  }
  function pump() {
    retryImmediate = null;
    if (disposed || writeFailed || writing || queue.length === 0) return;
    const task = queue[0];
    writing = true;
    writeFd(pty.fd, task.buffer, task.offset, task.buffer.byteLength - task.offset, null, (err, written) => {
      writing = false;
      if (disposed) {
        queue.length = 0;
        fallbackQueue.length = 0;
        return;
      }
      if (err) {
        if (err.code === "EAGAIN" || err.code === "EINTR") {
          retryImmediate = setImmediate(pump);
          if (typeof retryImmediate.unref === "function") retryImmediate.unref();
          return;
        }
        writeFailed = true;
        // Drop only the attempted head task (queue[0]) whose delivery state is uncertain:
        // never replay uncertain bytes. Preserve every provably unattempted write queued
        // behind it by handing them off to node-pty in FIFO order after closing Run.
        const unattempted = queue.splice(1);
        queue.length = 0;
        for (const pendingTask of unattempted) fallbackQueue.push(pendingTask.data);
        if (typeof onWriteError === "function") onWriteError(err);
        flushFallback();
        return;
      }
      if (!written || written <= 0) {
        retryImmediate = setImmediate(pump);
        if (typeof retryImmediate.unref === "function") retryImmediate.unref();
        return;
      }
      task.offset += written;
      if (task.offset >= task.buffer.byteLength) queue.shift();
      pump();
    });
  }
  return {
    write(data) {
      if (disposed || !data) return;
      if (writeFailed) {
        // After a hard direct-fd error, Run stays closed (writeFailed + control.close),
        // while subsequent interactive typing falls back to node-pty in FIFO order.
        fallbackQueue.push(data);
        flushFallback();
        return;
      }
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
      if (buffer.byteLength === 0) return;
      queue.push({ data, buffer, offset: 0 });
      pump();
    },
    hasPendingWrites() {
      return !disposed && (writeFailed || writing || queue.length > 0);
    },
    dispose() {
      disposed = true;
      if (retryImmediate) {
        clearImmediate(retryImmediate);
        retryImmediate = null;
      }
      queue.length = 0;
      fallbackQueue.length = 0;
    },
  };
}

function createSession({ endpointId, ownerId, profile, spawnPlan, control, cols, rows, maxRingBytes, ptyFactory, system, remove }) {
  const attachers = new Map();
  const ring = [];
  let ringBytes = 0;
  let seq = 0;
  let closed = false;
  const pty = ptyFactory.spawn(spawnPlan.file, spawnPlan.args, {
    name: spawnPlan.env.TERM,
    cols,
    rows,
    cwd: spawnPlan.cwd,
    env: spawnPlan.env,
  });
  const ptyWriter = createPtyWriter(pty, system, {
    trackPendingWrites: Boolean(control),
    onWriteError: () => {
      control?.close();
    },
  });
  const disposables = [
    pty.onData((data) => emitOutput(String(data))),
    pty.onExit((event) => {
      closed = true;
      ptyWriter.dispose();
      control?.close();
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
    if (maxRingBytes > 0) {
      ring.push(frame);
      ringBytes += Buffer.byteLength(data);
      while (ringBytes > maxRingBytes && ring.length > 0) {
        const removed = ring.shift();
        ringBytes -= Buffer.byteLength(removed.data);
      }
    }
    emitFrame(frame);
  }

  function emitFrame(frame) {
    for (const attacher of attachers.values()) attacher.onFrame(frame);
  }

  function attach(attachInput) {
    if (closed) throw new Error(`Terminal session is closed: ${endpointId}`);
    const attachId = attachInput.attachId || randomUUID();
    const onFrame =
      typeof attachInput.onFrame === "function" ? attachInput.onFrame : () => {};
    const isLive = () => !closed && attachers.get(attachId)?.handle === handle;
    const handle = {
      attachId,
      endpointId,
      // The endpoint's current owner (a hand-off to another window changes it).
      get ownerId() {
        return self.ownerId;
      },
      write(data) {
        if (!isLive() || typeof data !== "string") return;
        if (data) {
          control?.noteInput();
          ptyWriter.write(data);
        }
      },
      resize(nextCols, nextRows) {
        if (!isLive()) return;
        const safeCols = boundedGeometry(nextCols);
        const safeRows = boundedGeometry(nextRows);
        if (!safeCols || !safeRows) return;
        pty.resize(safeCols, safeRows);
      },
      detach() {
        if (attachers.get(attachId)?.handle !== handle) return;
        attachers.delete(attachId);
      },
    };
    attachers.set(attachId, { onFrame, handle });
    for (const frame of ring) onFrame({ ...frame, replay: true });
    return handle;
  }

  function hasAttach(handle) {
    return !closed && Boolean(handle && attachers.get(handle.attachId)?.handle === handle);
  }

  function close() {
    if (closed) return;
    closed = true;
    ptyWriter.dispose();
    control?.close();
    for (const disposable of disposables) disposable?.dispose?.();
    attachers.clear();
    pty.kill();
    remove();
  }

  const self = {
    attach,
    hasAttach,
    hasPendingWrites: () => ptyWriter.hasPendingWrites(),
    close,
    /** End every attachment (the endpoint is moving to another window). */
    detachAll() {
      attachers.clear();
    },
    // Mutable only through the host's transferOwner.
    ownerId,
    profile,
    control,
  };
  return self;
}

function isSessionShellEndpoint(id) {
  if (!id.startsWith(SESSION_SHELL_PREFIX) || id.length > MAX_SESSION_SHELL_ID) return false;
  const encoded = id.slice(SESSION_SHELL_PREFIX.length);
  try {
    const tuple = JSON.parse(decodeURIComponent(encoded));
    const isId = (value) => typeof value === "string" && value !== "" && value === value.trim() &&
      !/[\p{Cc}\p{Cs}]/u.test(value);
    if (!Array.isArray(tuple) || encodeURIComponent(JSON.stringify(tuple)) !== encoded) return false;
    if (tuple[0] === "native") return tuple.length === 2 && isId(tuple[1]);
    return tuple[0] === "linked" && tuple.length === 5 &&
      isId(tuple[1]) && (tuple[2] === "" || isId(tuple[2])) && isId(tuple[3]) && isId(tuple[4]);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------
// Profiles: main decides the program, argv, env and cwd.

/** The profiles that may open or reattach an endpoint today; everything else is refused. */
function assertSupportedProfile(profile) {
  if (profile === USER_SHELL_PROFILE) return profile;
  if (profile === USER_SHELL_IMPORT_PROFILE) {
    throw new TerminalAccessError("Import from session is not available yet.");
  }
  throw new TerminalAccessError(`Unknown terminal profile: ${String(profile)}`);
}

function resolveProfile(profile, input, system) {
  if (profile === USER_SHELL_PROFILE) return resolveUserShellPlan(input, system);
  throw new TerminalAccessError(`Unknown terminal profile: ${String(profile)}`);
}

/** Whether this computer can start the person's own shell. The window offers none where it cannot. */
function localShellsSupported(system = {}) {
  return (system.platform ?? process.platform) !== "win32" || Boolean(system.forcePosix);
}

function resolveUserShellPlan(input, system) {
  if (!localShellsSupported(system)) {
    throw new TerminalAccessError("Local shells are not supported on Windows yet.");
  }
  const user = system.userInfo();
  const home = realDirectory(user.homedir, system);
  if (!home) throw new TerminalAccessError("The user's home folder cannot be resolved.");
  const shell = resolveLoginShell(user.shell, system);
  return {
    file: shell.real,
    args: ["-l", "-i"],
    cwd: resolveShellCwd(input?.cwd, home, system),
    env: buildUserShellEnv({ user, home, shellPath: shell.listed, sourceEnv: system.env }),
  };
}

/**
 * The passwd login shell, accepted only when the path and its real path are both listed in
 * /etc/shells and the real file is an executable regular file nobody else can write.
 * `$SHELL` is never consulted: Lens may have been started from an agent.
 */
function resolveLoginShell(passwdShell, system) {
  const listed = typeof passwdShell === "string" ? passwdShell.trim() : "";
  if (!listed || !path.isAbsolute(listed)) {
    throw new TerminalAccessError("The user's login shell is not an absolute path.");
  }
  const shells = new Set(system.readEtcShells());
  if (!shells.has(listed)) {
    throw new TerminalAccessError(`Login shell is not listed in /etc/shells: ${listed}`);
  }
  let real;
  try {
    real = system.realpath(listed);
  } catch {
    throw new TerminalAccessError(`Login shell does not exist: ${listed}`);
  }
  if (!shells.has(real)) {
    throw new TerminalAccessError(
      `Login shell resolves outside /etc/shells: ${listed} -> ${real}`,
    );
  }
  let stat;
  try {
    stat = system.stat(real);
  } catch {
    throw new TerminalAccessError(`Login shell cannot be read: ${real}`);
  }
  if (!stat.isFile()) throw new TerminalAccessError(`Login shell is not a file: ${real}`);
  if ((stat.mode & 0o111) === 0) {
    throw new TerminalAccessError(`Login shell is not executable: ${real}`);
  }
  if ((stat.mode & 0o022) !== 0) {
    throw new TerminalAccessError(`Login shell is writable by other users: ${real}`);
  }
  return { listed, real };
}

/**
 * The shell starts in `cwd` only when it is an absolute path whose real path is an existing
 * folder the user can enter (projects and worktrees may live outside home, e.g. /mnt or
 * /data). No cwd means the home folder; a bad cwd is refused, never silently moved to home,
 * so a wrong folder is visible to the user.
 */
function resolveShellCwd(cwd, home, system) {
  if (cwd === undefined || cwd === null || cwd === "") return home;
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) {
    throw new TerminalAccessError("Terminal folder must be an absolute path.");
  }
  const real = realDirectory(cwd, system);
  if (!real) throw new TerminalAccessError(`Terminal folder does not exist: ${cwd}`);
  try {
    system.accessDirectory(real);
  } catch {
    throw new TerminalAccessError(`Terminal folder cannot be entered: ${cwd} -> ${real}`);
  }
  return real;
}

function realDirectory(candidate, system) {
  try {
    const real = system.realpath(candidate);
    return system.stat(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/** Shell B's environment: identity from passwd, then the allowlist; nothing else. */
function buildUserShellEnv({ user, home, shellPath, sourceEnv }) {
  const env = {};
  const source = sourceEnv && typeof sourceEnv === "object" ? sourceEnv : {};
  for (const [name, value] of Object.entries(source)) {
    if (!isAllowedShellEnvName(name)) continue;
    if (typeof value !== "string" || value.includes("\0")) continue;
    env[name] = value;
  }
  env.PATH = sanitizePath(env.PATH);
  env.HOME = home;
  env.USER = user.username;
  env.LOGNAME = user.username;
  env.SHELL = shellPath;
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  return env;
}

/**
 * Exact names are allowed as listed (SSH_AUTH_SOCK is allowed by D3 even though the import
 * deny list's `*_AUTH*` would match it); prefix matches (LC_*) must also pass the deny list.
 */
function isAllowedShellEnvName(name) {
  if (SHELL_ENV_ALLOWED_NAMES.has(name)) return true;
  return SHELL_ENV_ALLOWED_PREFIXES.some(
    (prefix) => name.startsWith(prefix) && /^[A-Z_]+$/.test(name) && !isDeniedShellEnvName(name),
  );
}

function isDeniedShellEnvName(name) {
  return SHELL_ENV_DENIED.some((pattern) => pattern.test(name));
}

/** Keep only absolute PATH entries (no "", ".", or relative dirs). */
function sanitizePath(value) {
  const entries = typeof value === "string"
    ? value.split(path.delimiter).filter((entry) => path.isAbsolute(entry))
    : [];
  return entries.length > 0 ? entries.join(path.delimiter) : FALLBACK_PATH;
}

function defaultSystem() {
  return {
    userInfo: () => os.userInfo(),
    readEtcShells: () => parseEtcShells(fs.readFileSync("/etc/shells", "utf8")),
    realpath: (target) => fs.realpathSync(target),
    stat: (target) => fs.statSync(target),
    accessDirectory: (target) => fs.accessSync(target, fs.constants.X_OK),
    env: stripManagedGraphicsEnv(process.env),
  };
}

function parseEtcShells(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

// ---------------------------------------------------------------------------------------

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

function normalizeOwnerId(value) {
  if ((typeof value !== "string" || value === "") && !Number.isInteger(value)) {
    throw new TerminalAccessError("Terminal owner is required.");
  }
  return value;
}

function positiveInteger(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return Math.round(numeric);
}

function boundedGeometry(value) {
  if (typeof value !== "number") return null;
  const numeric = positiveInteger(value);
  return numeric && numeric <= MAX_GEOMETRY ? numeric : null;
}

module.exports = {
  createTerminalPtyHost,
  localShellsSupported,
  TerminalAccessError,
  USER_SHELL_PROFILE,
  USER_SHELL_IMPORT_PROFILE,
  OPERATOR_RUN_PREFIX,
  buildUserShellEnv,
  parseEtcShells,
};
