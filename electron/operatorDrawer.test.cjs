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
    "export LENS_DRAWER_NORMAL_TTY=$(stty -g)",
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
    await until(() => lines().includes("SUBMITTED\tfirst"), () => `the first command was not submitted: ${JSON.stringify({ output, lines: lines() })}`);
    const second = await until(() => ready()[1], () => `the first run never returned to a prompt: ${JSON.stringify({ output, lines: lines() })}`);
    assert.ok(lines().includes("BUSY\t" + first[1]));
    assert.notEqual(first[1], second[1]);
    assert.equal(Buffer.from(second[2], "base64").toString(), nested);
    const pidMatch = await until(() => output.match(/(?:^|\n)SETTLED-(\d+)\r?\n/), "first command did not complete");

    send("old", first[1], "shell", "printf 'unexpected-old\\n'");
    await until(() => lines().includes("REJECT\told"), "old approval was not refused");
    send("first", second[1], "shell", "printf 'unexpected-repeated\\n'");
    await until(() => lines().includes("REJECT\tfirst"), "the submitted id could be replayed at a new prompt");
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
    await until(() => lines().includes("SUBMITTED\tsecond"), "the Bash block was not submitted");
    await until(() => lines().includes("BUSY\t" + third[1]) && /\r?\nEnter hidden test input: /.test(output), "the Bash block did not begin a no-echo read");
    await until(() => records[2]?.closed, "the foreground command inherited its prompt connection");
    assert.equal(records.length, 3, "no new prompt connection exists during a foreground read");
    terminal.stdin.write(secret + "\r");
    const fourth = await until(() => ready()[3], "the Bash block never returned to the same shell");
    send("late", third[1], "shell", "printf 'unexpected-late\\n'");
    await until(() => lines().includes("REJECT\tlate"), "the request sent during a foreground read was not refused");
    assert.match(output, new RegExp("(?:^|\\n)BASH-" + pidMatch[1] + ":persistent\\r?\\n"));
    assert.ok(!output.includes(secret));
    assert.doesNotMatch(output, /unexpected-(?:old|repeated|dirty|late|expired|future)/);
    assert.doesNotMatch(output, /(?:^|\n)FD-socket\r?\n/, "the control socket must not reach child commands");

    send("third", fourth[1], "sh", [
      "printf 'TTY-%s\\n' \"$(test -t 0 && test \"$(stty -g)\" = \"$LENS_DRAWER_NORMAL_TTY\" && printf SAME || printf DIFFERENT)\"",
      "printf '%s\\n' 'Enter ordinary test input:'",
      "IFS= read -r value",
      "printf 'SH-ANSWER:%s\\n' \"$value\"",
    ].join("\n"));
    await until(() => /\nEnter ordinary test input:\r?\n/.test(output), "the sh block did not prompt");
    terminal.stdin.write("ordinary-input\r");
    const fifth = await until(() => ready()[4], () => `the sh block never returned to a fresh prompt: ${JSON.stringify(output)}`);
    assert.match(output, /\nSH-ANSWER:ordinary-input\r?\n/);
    assert.match(output, /\nTTY-SAME\r?\n/);

    send("fourth", fifth[1], "sh", "printf 'SLEEPING\\n'; sleep 5");
    await until(() => /\nSLEEPING\r?\n/.test(output), "the foreground block did not begin");
    terminal.stdin.write("\x03");
    const sixth = await until(() => ready()[5], () => `Ctrl+C did not return control to Zsh: ${JSON.stringify(output)}`);
    send("after-interrupt", sixth[1], "shell", "printf 'RECOVERED-%s\\n' \"$$\"");
    await until(() => output.includes(`RECOVERED-${pidMatch[1]}\r\n`), "Run could not reuse the same shell after Ctrl+C");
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

test("T-1088: non-submitting keys, Backspace/Ctrl+U to empty, Esc in vi-mode, and REJECT recovery do not leave an idle Shell stuck busy", {
  skip: ![zsh, script, "/usr/bin/base64"].every((file) => fs.existsSync(file)),
  timeout: 12_000,
}, async () => {
  const { createOperatorDrawerControl } = require("./operatorDrawerControl.cjs");
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-t1088-")));
  fs.writeFileSync(path.join(home, ".zshrc"), [
    "PROMPT='t1088$ '",
    "HISTFILE=/dev/null",
    "bindkey -v",
  ].join("\n"));
  const control = createOperatorDrawerControl({
    env: {
      HOME: home,
      USER: "test",
      LOGNAME: "test",
      SHELL: zsh,
      TERM: "xterm-256color",
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
    },
  });
  let terminal;
  let output = "";
  try {
    // Use SHELL=/bin/sh only for script(1)'s wrapper so ZDOTDIR reaches the inner zsh directly.
    terminal = childProcess.spawn(script, ["-q", "-f", "-e", "-c", shQuote(zsh) + " -i", "/dev/null"], {
      cwd: home,
      env: { ...control.env, SHELL: "/bin/sh" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    terminal.stdout.on("data", (chunk) => { output += chunk; });
    terminal.stderr.on("data", (chunk) => { output += chunk; });

    const waitReady = (reason) => until(() => control.ready(), () => `${reason}: state=${control.state()} out=${JSON.stringify(output.slice(-300))}`);
    const type = (data) => { control.noteInput(); terminal.stdin.write(data); };
    // Helper: submit once ZLE has drained our prior synthetic stdin write through script(1) into ZLE.
    // Note: if Run arrives while bytes are still unread in the kernel PTY buffer, Zsh's zselect
    // fails closed with REJECT and restores prompt without executing.
    const submitWhenDrained = async (command, reason) => {
      for (let i = 0; i < 80; i++) {
        const current = await waitReady(reason);
        const status = await control.submit(current, "shell", command);
        if (status === "submitted") return status;
        assert.equal(status, "busy");
        await wait(10);
      }
      assert.fail(`${reason}: Run stayed busy after draining`);
    };

    let prompt = await waitReady("initial prompt");

    // 1. Real unfinished local input MUST still refuse as busy (zero execution),
    //    and MUST restore prompt so clearing the line recovers without Enter.
    type("unfinished_cmd");
    await until(() => output.includes("unfinished_cmd"), "unfinished input did not echo");
    assert.equal(await control.submit(prompt, "shell", "printf 'UNEXPECTED_DIRTY\\n'"), "busy");
    assert.equal(control.state(), "ready");

    // 2. Clearing with Ctrl+U (no Enter!) leaves an empty prompt -> Run succeeds!
    type("\x15");
    assert.equal(await submitWhenDrained("printf 'OK-CTRL-U\\n'", "after Ctrl+U"), "submitted");
    await until(() => output.includes("OK-CTRL-U\r\n"), "command after Ctrl+U did not run");
    prompt = await waitReady("after Ctrl+U command");

    // 3. Typing a character then Backspace back to empty (no Enter!) -> Run succeeds!
    type("a\x7f");
    assert.equal(await submitWhenDrained("printf 'OK-BACKSPACE\\n'", "after a+Backspace"), "submitted");
    await until(() => output.includes("OK-BACKSPACE\r\n"), "command after a+Backspace did not run");
    prompt = await waitReady("after Backspace command");

    // 4. Ctrl+L (clear screen) on empty prompt -> Run succeeds!
    type("\x0c");
    assert.equal(await submitWhenDrained("printf 'OK-CTRL-L\\n'", "after Ctrl+L"), "submitted");
    await until(() => output.includes("OK-CTRL-L\r\n"), "command after Ctrl+L did not run");
    prompt = await waitReady("after Ctrl+L command");

    // 5. Esc into vi command mode (vicmd) on empty prompt: settles after KEYTIMEOUT (400ms) -> Run succeeds!
    type("\x1b");
    await wait(450);
    assert.equal(await submitWhenDrained("printf 'OK-VI-ESC\\n'", "after Esc"), "submitted");
    await until(() => output.includes("OK-VI-ESC\r\n"), "command after Esc in vi-mode did not run");
    prompt = await waitReady("after Esc command");

    // 6. Real foreground work still reports busy until interrupted!
    assert.equal(await control.submit(prompt, "shell", "printf 'RUNNING_FG\\n'; sleep 5"), "submitted");
    await until(() => output.includes("RUNNING_FG\r\n"), "foreground command did not start");
    assert.equal(control.state(), "busy");
    assert.equal(control.ready(), null);
    type("\x03");
    prompt = await waitReady("after Ctrl+C on foreground work");
    assert.equal(await control.submit(prompt, "shell", "printf 'OK-AFTER-FG\\n'"), "submitted");
    await until(() => output.includes("OK-AFTER-FG\r\n"), "command after foreground Ctrl+C did not run");
    assert.ok(!output.includes("UNEXPECTED_DIRTY"));
  } finally {
    if (terminal && terminal.exitCode === null && terminal.signalCode === null) {
      terminal.stdin.end("exit\r");
      const stopped = once(terminal, "exit");
      await Promise.race([stopped, wait(350)]);
      if (terminal.exitCode === null && terminal.signalCode === null) terminal.kill("SIGTERM");
    }
    control.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("T-1088 r4 P1: unsettled multi-key prefix (bindkey gx with only g typed), Ctrl+X prefix, and numeric prefix refuse Run", {
  skip: ![zsh, script, "/usr/bin/base64"].every((file) => fs.existsSync(file)),
  timeout: 12_000,
}, async () => {
  const { createOperatorDrawerControl } = require("./operatorDrawerControl.cjs");
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-t1088-prefix-")));
  fs.writeFileSync(path.join(home, ".zshrc"), [
    "PROMPT='t1088p$ '",
    "HISTFILE=/dev/null",
    "bindkey -e",
    "KEYTIMEOUT=100",
    "_gx_widget() { LBUFFER+='GX_COMPLETE'; }",
    "zle -N _gx_widget",
    "bindkey 'gx' _gx_widget",
  ].join("\n"));
  const control = createOperatorDrawerControl({
    env: {
      HOME: home,
      USER: "test",
      LOGNAME: "test",
      SHELL: zsh,
      TERM: "xterm-256color",
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
    },
  });
  let terminal;
  let output = "";
  try {
    terminal = childProcess.spawn(script, ["-q", "-f", "-e", "-c", shQuote(zsh) + " -i", "/dev/null"], {
      cwd: home,
      env: { ...control.env, SHELL: "/bin/sh" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    terminal.stdout.on("data", (chunk) => { output += chunk; });
    terminal.stderr.on("data", (chunk) => { output += chunk; });

    const waitReady = (reason) => until(() => control.ready(), () => `${reason}: state=${control.state()} out=${JSON.stringify(output.slice(-300))}`);
    const type = (data) => { control.noteInput(); terminal.stdin.write(data); };
    const submitWhenDrained = async (command, reason) => {
      for (let i = 0; i < 80; i++) {
        const current = await waitReady(reason);
        const status = await control.submit(current, "shell", command);
        if (status === "submitted") return status;
        assert.equal(status, "busy");
        await wait(10);
      }
      assert.fail(`${reason}: Run stayed busy after draining`);
    };

    let prompt = await waitReady("initial prompt");

    // 1. Exact Bob repro: bindkey 'gx', only 'g' typed -> empty BUFFER/PENDING/tty,
    //    but KEYS='g' is unsettled. Run MUST reject without executing before 'x'.
    type("g");
    await wait(60);
    assert.equal(await control.submit(prompt, "shell", "printf 'UNEXPECTED_GX_RUN\\n'"), "busy");
    assert.equal(control.state(), "ready");
    assert.ok(!output.includes("UNEXPECTED_GX_RUN"));

    // Completing 'x' resolves the 'gx' binding into GX_COMPLETE; Run still refuses while buffer is non-empty.
    type("x");
    await until(() => output.includes("GX_COMPLETE"), "gx binding did not complete");
    assert.equal(await control.submit(prompt, "shell", "printf 'UNEXPECTED_AFTER_GX\\n'"), "busy");
    type("\x15");
    assert.equal(await submitWhenDrained("printf 'OK-AFTER-GX\\n'", "after clearing GX_COMPLETE"), "submitted");
    await until(() => output.includes("OK-AFTER-GX\r\n"), "command after clearing gx did not run");
    prompt = await waitReady("after gx command");

    // 2. Emacs Ctrl+X prefix -> Run MUST reject until aborted (Ctrl+G).
    type("\x18");
    await wait(60);
    assert.equal(await control.submit(prompt, "shell", "printf 'UNEXPECTED_CTRL_X\\n'"), "busy");
    type("\x07");
    assert.equal(await submitWhenDrained("printf 'OK-AFTER-CTRL-X\\n'", "after Ctrl+G"), "submitted");
    await until(() => output.includes("OK-AFTER-CTRL-X\r\n"), "command after Ctrl+X abort did not run");
    prompt = await waitReady("after Ctrl+X command");

    // 3. Numeric argument prefix (ESC 5) -> Run MUST reject until aborted (Ctrl+G triggers send-break -> new prompt).
    type("\x1b5");
    await wait(60);
    assert.equal(await control.submit(prompt, "shell", "printf 'UNEXPECTED_NUMERIC\\n'"), "busy");
    const prevPromptId = Number(prompt.id);
    type("\x07");
    prompt = await until(
      () => {
        const current = control.ready();
        return current && Number(current.id) > prevPromptId ? current : null;
      },
      () => `after Ctrl+G send-break: state=${control.state()}`,
    );
    assert.equal(await control.submit(prompt, "shell", "printf 'OK-AFTER-NUMERIC\\n'"), "submitted");
    await until(() => output.includes("OK-AFTER-NUMERIC\r\n"), "command after numeric abort did not run");

    assert.ok(!output.includes("UNEXPECTED_GX_RUN"));
    assert.ok(!output.includes("UNEXPECTED_AFTER_GX"));
    assert.ok(!output.includes("UNEXPECTED_CTRL_X"));
    assert.ok(!output.includes("UNEXPECTED_NUMERIC"));
  } finally {
    if (terminal && terminal.exitCode === null && terminal.signalCode === null) {
      terminal.stdin.end("exit\r");
      const stopped = once(terminal, "exit");
      await Promise.race([stopped, wait(350)]);
      if (terminal.exitCode === null && terminal.signalCode === null) terminal.kill("SIGTERM");
    }
    control.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
