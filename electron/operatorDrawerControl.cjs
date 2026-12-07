const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const MAX_PROTOCOL_LINE = 4096;
const ACK_TIMEOUT_MS = 2000;
const WRITE_CHUNK_BYTES = 4096;
const SHELL_SCRIPT = path.join(__dirname, "operatorDrawer.zsh");

function writeChunked(stream, payload, { canContinue, onAbort } = {}) {
  let offset = 0;
  let waitingDrain = false;
  function cancel() {
    if (waitingDrain) {
      waitingDrain = false;
      stream.off("drain", pump);
    }
  }
  function pump() {
    waitingDrain = false;
    while (offset < payload.length) {
      if (stream.destroyed) return;
      if (typeof canContinue === "function" && canContinue() !== true) {
        if (typeof onAbort === "function") onAbort(offset > 0);
        return;
      }
      const chunk = payload.subarray(offset, offset + WRITE_CHUNK_BYTES);
      offset += chunk.length;
      if (!stream.write(chunk)) {
        if (offset < payload.length && !stream.destroyed) {
          waitingDrain = true;
          stream.once("drain", pump);
        }
        return;
      }
    }
  }
  pump();
  return cancel;
}

// The capability is a private socket to this PTY's line editor, never a
// marker printed by a terminal program. The renderer cannot reach the socket.
function createOperatorDrawerControl(plan, options) {
  const createServer = options?.createServer || net.createServer;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-shell-"));
  const address = path.join(dir, "control");
  let socket = null;
  let disposed = false;
  let started = false;
  let prompt = null;
  let lastPromptId = 0;
  let pending = null;
  const server = createServer((connection) => {
    if (socket || disposed) { connection.destroy(); return; }
    socket = connection;
    connection.setEncoding("utf8");
    let buffer = "";
    connection.on("data", (data) => {
      if (socket !== connection) return;
      buffer += data;
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const frame = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (frame.length > MAX_PROTOCOL_LINE || !acceptFrame(frame)) {
          connection.destroy();
          return;
        }
        if (socket !== connection) return;
      }
      if (buffer.length > MAX_PROTOCOL_LINE) connection.destroy();
    });
    connection.on("error", () => connection.destroy());
    connection.once("close", () => {
      if (socket === connection) {
        socket = null;
        prompt = null;
        finish("unknown");
      }
    });
  });

  function finish(status) {
    if (!pending) return;
    const { resolve, timeout, cancelWrite } = pending;
    pending = null;
    if (cancelWrite) cancelWrite();
    if (timeout) clearTimeout(timeout);
    resolve(status);
  }

  function restorePromptIfCurrent(expected, activeSocket) {
    if (
      !disposed &&
      socket === activeSocket &&
      !activeSocket.destroyed &&
      Number(expected.id) === lastPromptId
    ) {
      prompt = expected;
    }
  }

  function acceptFrame(line) {
    const [op, id, arg, ...extras] = line.split("\t");
    if (extras.length || !id || !op) return false;
    if (op === "READY" && /^[1-9]\d{0,12}$/.test(id) && arg) {
      const serial = Number(id);
      if (serial <= lastPromptId) return false;
      const cwd = Buffer.from(arg, "base64").toString("utf8");
      if (
        !path.isAbsolute(cwd) || cwd.length > 512 ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(cwd) ||
        Buffer.from(cwd).toString("base64") !== arg
      ) return false;
      started = true;
      lastPromptId = serial;
      prompt = { id, cwd };
      return true;
    }
    if (arg !== undefined) return false;
    if (op === "BUSY" && /^\d+$/.test(id)) {
      if (Number(id) !== lastPromptId) return false;
      prompt = null;
      const retired = socket;
      socket = null;
      finish("busy");
      retired?.destroy();
      return true;
    }
    if (op === "SUBMITTED" || op === "REJECT") {
      if (pending?.id === id) {
        if (op === "REJECT") restorePromptIfCurrent(pending.expected, pending.activeSocket);
        finish(op === "SUBMITTED" ? "submitted" : "busy");
      }
      return true;
    }
    return false;
  }

  function ready() {
    return socket && !socket.destroyed && !pending ? prompt : null;
  }

  function close() {
    if (disposed) return;
    disposed = true;
    socket?.destroy();
    server.close();
    finish("unknown");
    fs.rmSync(dir, { recursive: true, force: true });
  }

  server.once("error", close);
  try {
    // Preserve the user's normal startup lifecycle without writing their
    // dotfiles. Normal user-shell endpoints never get this trampoline.
    const home = quoteShell(plan.env.HOME);
    for (const name of [".zshenv", ".zprofile", ".zshrc", ".zlogin", ".zlogout"]) {
      const operatorRc = `${home}/${name}`;
      const prelude = name === ".zshenv" ? "typeset +x ZDOTDIR\n" : "";
      const hook = name === ".zshrc"
        ? `\nsource ${quoteShell(SHELL_SCRIPT)} ${quoteShell(address)}\n`
        : "";
      fs.writeFileSync(path.join(dir, name), `${prelude}[[ ! -r ${operatorRc} ]] || source ${operatorRc}\n${hook}`, { mode: 0o600 });
    }
    server.listen(address);
  } catch (error) {
    close();
    throw error;
  }

  return {
    env: { ...plan.env, ZDOTDIR: dir },
    state() { return ready() ? "ready" : (started || disposed ? "busy" : "starting"); },
    ready,
    noteInput() {
      // PTY write ordering is proved by the host's tracked PTY writer (userspace -> kernel)
      // plus Zsh's zselect tty-idle check (kernel -> ZLE), so local non-submitting keys
      // never set a sticky dirty latch and submit() never retains commands on a timer.
    },
    submit(expected, dialect, command, canSend) {
      if (!expected || expected !== ready()) return Promise.resolve("busy");
      const activeSocket = socket;
      if (typeof canSend === "function" && canSend() !== true) {
        return Promise.resolve("retired");
      }
      const id = randomUUID();
      // Take the prompt out of ready() while awaiting Zsh's ack; REJECT restores
      // this exact prompt if still current. No timer retains the command.
      prompt = null;
      const encoded = Buffer.from(command).toString("base64");
      const ackWindowSec = encoded.length > 8192 ? 5 : 2;
      const ackTimeoutMs = Math.max(ACK_TIMEOUT_MS, ackWindowSec * 1000);
      return new Promise((resolve) => {
        if (disposed || socket !== activeSocket || activeSocket.destroyed) {
          resolve("busy");
          return;
        }
        if (typeof canSend === "function" && canSend() !== true) {
          restorePromptIfCurrent(expected, activeSocket);
          resolve("retired");
          return;
        }
        const timeout = setTimeout(() => {
          // Never leave a timed-out request on a readable live channel.
          close();
        }, ackTimeoutMs);
        timeout.unref();
        const pendingEntry = { id, expected, activeSocket, resolve, timeout, cancelWrite: null };
        pending = pendingEntry;
        const expires = Math.floor(Date.now() / 1000) + ackWindowSec;
        const payload = Buffer.from(`RUN\t${id}\t${expected.id}\t${dialect}\t${encoded}\t${expires}\n`, "utf8");
        pendingEntry.cancelWrite = writeChunked(activeSocket, payload, {
          canContinue: () =>
            !disposed &&
            socket === activeSocket &&
            !activeSocket.destroyed &&
            pending === pendingEntry &&
            (typeof canSend !== "function" || canSend() === true),
          onAbort(wrotePartial) {
            if (pending !== pendingEntry) return;
            prompt = null;
            if (wrotePartial) {
              if (socket === activeSocket) socket = null;
              finish("retired");
              activeSocket.destroy();
            } else {
              restorePromptIfCurrent(expected, activeSocket);
              finish("retired");
            }
          },
        });
      });
    },
    close,
  };
}

function quoteShell(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

module.exports = { createOperatorDrawerControl, writeChunked };
