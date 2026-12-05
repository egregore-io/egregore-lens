const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const hook = path.join(__dirname, "operatorDrawer.zsh");
const zsh = "/usr/bin/zsh";
const script = "/usr/bin/script";
const encode = (text) => Buffer.from(text).toString("base64");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const shQuote = (value) => "'" + value.replace(/'/g, "'\\''") + "'";

async function until(read, reason) {
  for (let i = 0; i < 200; i++) {
    const value = read();
    if (value) return value;
    await wait(10);
  }
  assert.fail(typeof reason === "function" ? reason() : reason);
}

test("Zsh drawer runs only in a fresh empty top-level editor and keeps one live shell", {
  skip: ![zsh, script, "/usr/bin/bash", "/usr/bin/base64"].every((file) => fs.existsSync(file)),
  timeout: 12_000,
}, async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-zle-")));
  const socketPath = path.join(dir, "run.sock");
  const nested = path.join(dir, "next");
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(dir, ".zshrc"), [
    "unset LENS_OPERATOR_SHELL_SOCKET",
    "PROMPT='lens-op$ '",
    "HISTFILE=/dev/null",
    `source ${shQuote(hook)} ${shQuote(socketPath)}`,
  ].join("\n"));
  const sockets = [];
  const records = [];
  const server = net.createServer((socket) => {
    const capture = { socket, bytes: [], closed: false };
    sockets.push(socket);
    records.push(capture);
    socket.on("data", (chunk) => capture.bytes.push(chunk));
    socket.on("close", () => { capture.closed = true; });
    socket.on("error", () => {});
  });
  let terminal;
  let output = "";
  try {
    server.listen(socketPath);
    await once(server, "listening");
    terminal = childProcess.spawn(script, ["-q", "-f", "-e", "-c", shQuote(zsh) + " -i", "/dev/null"], {
      cwd: dir,
      env: { TERM: "xterm-256color", PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: dir, ZDOTDIR: dir },
      stdio: ["pipe", "pipe", "pipe"],
    });
    terminal.stdout.on("data", (chunk) => { output += chunk; });
    terminal.stderr.on("data", (chunk) => { output += chunk; });
    const lines = () => records.flatMap((capture) => Buffer.concat(capture.bytes).toString().split("\n").slice(0, -1));
    const ready = () => lines().filter((line) => line.startsWith("READY\t")).map((line) => line.split("\t"));
    const send = (name, prompt, language, text, deadline = Math.floor(Date.now() / 1000) + 2) =>
      sockets.at(-1).write(["RUN", name, prompt, language, encode(text), deadline].join("\t") + "\n");
    const first = await until(() => ready()[0], () => `an initial ZLE prompt never arrived: ${JSON.stringify(output)}`);
    assert.equal(Buffer.from(first[2], "base64").toString(), dir);

    send("first", first[1], "shell", `export LENS_DRAWER_TEST=persistent; cd ${shQuote(nested)}; printf 'SETTLED-%s\\n' "$$"`);
    await until(() => lines().includes("STAGED\tfirst"), "the first command did not stage");
    assert.equal(ready().length, 1, "staging did not execute");
    assert.ok(!lines().includes("BUSY\t" + first[1]), "staging did not submit the line");
    assert.doesNotMatch(output, /(?:^|\n)SETTLED-\d+\r?\n/);
    terminal.stdin.write("\r");
    const second = await until(() => ready()[1], () => `the first run never returned to a prompt: ${JSON.stringify({ output, lines: lines() })}`);
    assert.ok(lines().includes("BUSY\t" + first[1]));
    assert.notEqual(first[1], second[1]);
    assert.equal(Buffer.from(second[2], "base64").toString(), nested);
    const pidMatch = await until(() => output.match(/(?:^|\n)SETTLED-(\d+)\r?\n/), "first command did not complete");

    send("old", first[1], "shell", "printf 'unexpected-old\\n'");
    await until(() => lines().includes("REJECT\told"), "old approval was not refused");
    send("expired", second[1], "shell", "printf 'unexpected-expired\\n'", 1);
    await until(() => lines().includes("REJECT\texpired"), "expired approval was not refused");
    send("future", second[1], "shell", "printf 'unexpected-future\\n'", Math.floor(Date.now() / 1000) + 60);
    await until(() => lines().includes("REJECT\tfuture"), "out-of-range future approval was not refused");
    terminal.stdin.write("printf unfinished_line");
    await until(() => output.includes("unfinished_line"), "dirty line was not visible");
    send("dirty", second[1], "shell", "printf 'unexpected-dirty\\n'");
    await until(() => lines().includes("REJECT\tdirty"), "an unfinished line was not refused");
    terminal.stdin.write("\x15");
    // Enter on an empty line deliberately advances the witness, regardless
    // of how the user's Ctrl+U binding edited the dirty buffer.
    terminal.stdin.write("\r");
    const third = await until(() => ready()[2], "the cleared line did not return to a prompt");

    const secret = "lens-noecho-sentinel";
    const bashBlock = [
      "read -rsp 'Enter hidden test input: ' value",
      "printf '\\nBASH-%s:%s\\n' \"$PPID\" \"$LENS_DRAWER_TEST\"",
      "for descriptor in /proc/$$/fd/*; do",
      "  case \"$(/usr/bin/readlink \"$descriptor\")\" in socket:*) printf 'FD-%s\\n' socket;; esac",
      "done",
    ].join("\n");
    send("second", third[1], "bash", bashBlock);
    await until(() => lines().includes("STAGED\tsecond"), "the Bash block did not stage");
    terminal.stdin.write("\r");
    await until(() => lines().includes("BUSY\t" + third[1]) && /\r?\nEnter hidden test input: /.test(output), "the Bash block did not begin a no-echo read");
    await until(() => records[2]?.closed, "the foreground command inherited its prompt connection");
    assert.equal(records.length, 3, "no new prompt connection exists during a foreground read");
    terminal.stdin.write(secret + "\r");
    await until(() => ready()[3], "the Bash block never returned to the same shell");
    send("late", third[1], "shell", "printf 'unexpected-late\\n'");
    await until(() => lines().includes("REJECT\tlate"), "the request sent during a foreground read was not refused");
    assert.match(output, new RegExp("(?:^|\\n)BASH-" + pidMatch[1] + ":persistent\\r?\\n"));
    assert.ok(!output.includes(secret));
    assert.doesNotMatch(output, /unexpected-(?:old|dirty|late|expired|future)/);
    assert.doesNotMatch(output, /(?:^|\n)FD-socket\r?\n/, "the control socket must not reach child commands");
  } finally {
    for (const socket of sockets) socket.destroy();
    if (terminal && terminal.exitCode === null && terminal.signalCode === null) {
      terminal.stdin.end("exit\r");
      const stopped = once(terminal, "exit");
      await Promise.race([stopped, wait(350)]);
      if (terminal.exitCode === null && terminal.signalCode === null) terminal.kill("SIGTERM");
    }
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
