const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");

const MAX_PROTOCOL_LINE = 4096;
const ACK_TIMEOUT_MS = 2000;
const INPUT_SETTLE_MS = 30;
const WRITE_CHUNK_BYTES = 4096;
const SHELL_SCRIPT = path.join(__dirname, "operatorDrawer.zsh");

function writeChunked(stream, payload) {
  let offset = 0;
  function pump() {
    while (offset < payload.length) {
      if (stream.destroyed) return;
      const chunk = payload.subarray(offset, offset + WRITE_CHUNK_BYTES);
      offset += chunk.length;
      if (!stream.write(chunk)) {
        stream.once("drain", pump);
        return;
      }
    }
  }
  pump();
}

// The capability is a private socket to this PTY's line editor, never a
// marker printed by a terminal program. The renderer cannot reach the socket.
function createOperatorDrawerControl(plan) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-shell-"));
  const address = path.join(dir, "control");
  let socket = null;
  let disposed = false;
  let started = false;
  let prompt = null;
  let lastPromptId = 0;
  let lastInputAt = 0;
  let pending = null;
  const server = net.createServer((connection) => {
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
        finish(pending?.settling ? "busy" : "unknown");
      }
    });
  });

  function finish(status) {
    if (!pending) return;
    const { resolve, timeout } = pending;
    pending = null;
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
      if (pending?.settling) finish("busy");
      started = true;
      lastPromptId = serial;
      prompt = { id, cwd };
      lastInputAt = 0;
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
      if (pending?.id === id && !pending.settling) {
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
    finish(pending?.settling ? "busy" : "unknown");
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
      // Record recent PTY writes so submit() waits briefly for bytes to reach
      // Zsh's line editor (BUFFER/PENDING) instead of permanently marking an
      // empty prompt busy after Backspace, Ctrl+U, Ctrl+L, Esc, or VT replies.
      if (prompt || pending?.settling) lastInputAt = performance.now();
      if (pending?.settling) {
        restorePromptIfCurrent(pending.expected, pending.activeSocket);
        finish("busy");
      }
    },
    submit(expected, dialect, command) {
      if (!expected || expected !== ready()) return Promise.resolve("busy");
      const activeSocket = socket;
      const id = randomUUID();
      // Take the prompt out of ready() while this request settles / awaits ack;
      // the editor checks prompt id and live empty BUFFER/PENDING at acceptance.
      prompt = null;
      const encoded = Buffer.from(command).toString("base64");
      const ackWindowSec = encoded.length > 8192 ? 5 : 2;
      const ackTimeoutMs = Math.max(ACK_TIMEOUT_MS, ackWindowSec * 1000);
      return new Promise((resolve) => {
        const sendNow = () => {
          if (!pending || pending.id !== id) return;
          if (disposed || socket !== activeSocket || activeSocket.destroyed) {
            finish("busy");
            return;
          }
          pending.settling = false;
          const timeout = setTimeout(() => {
            // Never leave a timed-out request on a readable live channel.
            close();
          }, ackTimeoutMs);
          timeout.unref();
          pending.timeout = timeout;
          const expires = Math.floor(Date.now() / 1000) + ackWindowSec;
          const payload = Buffer.from(`RUN\t${id}\t${expected.id}\t${dialect}\t${encoded}\t${expires}\n`, "utf8");
          writeChunked(activeSocket, payload);
        };
        const elapsed = lastInputAt > 0 ? Math.max(0, performance.now() - lastInputAt) : INPUT_SETTLE_MS;
        const settleRemaining = INPUT_SETTLE_MS - elapsed;
        if (settleRemaining > 0) {
          const settleTimer = setTimeout(sendNow, settleRemaining);
          settleTimer.unref();
          pending = { id, expected, activeSocket, settling: true, resolve, timeout: settleTimer };
        } else {
          pending = { id, expected, activeSocket, settling: false, resolve, timeout: null };
          sendNow();
        }
      });
    },
    close,
  };
}

function quoteShell(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

module.exports = { createOperatorDrawerControl };
