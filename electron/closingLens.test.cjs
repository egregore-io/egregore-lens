"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { closeUnseen, comeForward, profileOf, startWhenAlone } = require("./closingLens.cjs");
const { installGracefulBridgeQuit } = require("./bridgeShutdown.cjs");

const posix = { skip: process.platform === "win32" };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// A stand-in Nexus. It notes when it starts and ends, and takes `needs` ms to shut down (never with a negative number).
const NEXUS = `
const fs = require("node:fs"), net = require("node:net"), path = require("node:path");
const home = process.env.NEXUS_HOME, note = word => fs.appendFileSync(path.join(home, "notes"), word + " " + process.pid + " " + Date.now() + "\\n");
const needs = Number(process.argv[2]);
let ending = false;
const end = how => { if (ending) return; ending = true; note(how); if (needs >= 0) setTimeout(() => { note("ended"); process.exit(0); }, needs); };
process.on("SIGTERM", () => end("signal"));
const socket = path.join(home, "ipc-" + process.pid);
net.createServer(s => { let got = Buffer.alloc(0); s.on("error", () => {}); s.on("data", chunk => { got = Buffer.concat([got, chunk]);
  if (got.length < 4 || got.length < 4 + got.readUInt32BE(0)) return;
  const { token, call, requestId, operatorProof } = JSON.parse(got.subarray(4));
  const accepted = operatorProof?.action === "daemon.ipc" && token === "made-up" && call.method === "local.daemon.shutdown" && call.params.processId === process.pid;
  const daemonBootId = "boot_" + process.pid;
  const result = call.method === "local.operator.proof.register" ? { daemonBootId, attestation: {
    daemonBootId, pubkey: call.params.pubkey, pid: process.ppid, issuedAtMs: Date.now(),
    expiresAtMs: Date.now() + 600000, sig: "fixture" } } : { accepted };
  const body = Buffer.from(JSON.stringify({ version: 1, requestId, result })), head = Buffer.alloc(4); head.writeUInt32BE(body.length); s.end(Buffer.concat([head, body]));
  if (accepted) end("asked"); }); }).listen(socket, () => {
  fs.writeFileSync(path.join(home, "daemon-ipc-endpoint.json"), JSON.stringify({ path: socket, pid: process.pid, token: "made-up", daemonBootId: "boot_" + process.pid }));
  note("started"); });
`;
// Lens as far as its Nexus goes, in a process of its own.
const LENS = `
const [from, home, needs, askFirst] = process.argv.slice(2);
const supervisor = require(from).createNexusSupervisor({ nexusHome: home, env: { PATH: process.env.PATH }, writeStderr: null, startupPollMs: 20, askFirst: askFirst === "true",
  resolveRuntime: () => ({ ok: true, bundleDir: home, binaryPath: process.execPath }), daemonArgs: [home + "/nexus.cjs", needs], ensureBundledPlugins: async () => {},
  probeHttp: async () => ({ ok: true }), gatewayUrl: "" });
const say = word => process.stdout.write(word + "\\n");
process.stdin.on("data", async () => { const done = supervisor.stop(); const { forced } = await done; say(forced ? "forced" : "in order"); process.exit(0); });
supervisor.start().then(({ pid }) => say("open " + pid));
`;

function room(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "lens-closing-"));
  fs.writeFileSync(path.join(home, "nexus.cjs"), NEXUS);
  fs.writeFileSync(path.join(home, "lens.cjs"), LENS);
  const notes = () => {
    try {
      return fs.readFileSync(path.join(home, "notes"), "utf8").trim().split("\n").map((line) => {
        const [word, pid, at] = line.split(" ");
        return { word, pid: Number(pid), at: Number(at) };
      });
    } catch { return []; }
  };
  const open = async ({ needs = 0, askFirst = false } = {}) => {
    const child = spawn(process.execPath, [path.join(home, "lens.cjs"), require.resolve("./nexusSupervisor.cjs"), home, String(needs), String(askFirst)],
      { stdio: ["pipe", "pipe", "inherit"] });
    t.after(() => child.kill("SIGKILL"));
    let said = "";
    child.stdout.on("data", (chunk) => { said += chunk; });
    while (!said.includes("\n")) await Promise.race([once(child.stdout, "data"), once(child, "exit").then(() => { throw new Error("The stand-in Lens did not open"); })]);
    const pid = Number(said.split(" ")[1]);
    return { pid, async close() {
      const began = Date.now();
      child.stdin.write("close");
      await once(child, "close");
      return { took: Date.now() - began, how: said.trim().split("\n")[1] };
    } };
  };
  t.after(() => {
    for (const { pid } of notes()) if (alive(pid)) process.kill(pid, "SIGKILL");
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, notes, open };
}

for (const [needs, least, most] of [[1_000, 1_000, 3_000], [5_000, 5_000, 7_000]]) {
  test(`a Nexus that needs ${needs} ms ends in order, and Lens ends right after it`, { concurrency: true, ...posix }, async (t) => {
    const { open, notes } = room(t);
    const lens = await open({ needs });
    const { took, how } = await lens.close();
    assert.equal(how, "in order");
    assert.ok(took >= least && took < most, String(took));
    assert.deepEqual(notes().map(({ word }) => word), ["started", "signal", "ended"]);
  });
}

test("a Nexus that never ends is ended after eight seconds", posix, async (t) => {
  const { open } = room(t);
  const lens = await open({ needs: -1 });
  const { took, how } = await lens.close();
  assert.equal(how, "forced");
  assert.ok(took >= 8_000 && took < 10_000, String(took));
  assert.equal(alive(lens.pid), false);
});

test("where a signal would end it at once, Nexus is asked over its own connection", posix, async (t) => {
  const { open, notes } = room(t);
  const lens = await open({ needs: 1_000, askFirst: true });
  assert.equal((await lens.close()).how, "in order");
  assert.deepEqual(notes().map(({ word }) => word), ["started", "asked", "ended"]);
});

/** One profile on disk. Each `lens()` is a process on it: only one of them holds the lock. */
function computer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-profile-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let holder = null;
  let time = 0;
  const mark = path.join(dir, "lens-closing");
  function lens(answer = () => undefined) {
    const me = { calls: [], said: [], forward: 0 };
    me.app = {
      getPath: () => dir,
      requestSingleInstanceLock() {
        holder ??= me;
        if (holder !== me) holder.forward += 1;
        return holder === me;
      },
      exit() { me.calls.push("exit"); me.gone(); },
    };
    me.gone = () => { if (holder === me) holder = null; };
    me.profile = profileOf(me.app);
    const dialog = { showMessageBox: ({ message, buttons, signal }) => new Promise((resolve) => {
      me.said.push([message, ...buttons]);
      const response = answer(message);
      if (response !== undefined) return resolve({ response });
      signal?.addEventListener("abort", () => resolve({ response: 0 }));
    }) };
    me.start = () => startWhenAlone({ app: me.app, profile: me.profile, dialog, start: () => { me.calls.push("start"); },
      now: () => time, wait: async (ms) => { time += ms; await new Promise(setImmediate); } });
    return me;
  }
  return { lens, mark, holder: () => holder };
}
const after = async (turns) => { for (let turn = 0; turn < turns; turn++) await new Promise(setImmediate); };

test("Lens starts alone, also with a mark that a crash left, and one that starts beside it ends without a word", async (t) => {
  const { lens, mark, holder } = computer(t);
  fs.writeFileSync(mark, "");
  const open = lens();
  await open.start();
  assert.deepEqual([open.calls, holder() === open, fs.existsSync(mark)], [["start"], true, false]);
  const beside = lens();
  await beside.start();
  assert.deepEqual([beside.calls, beside.said, open.forward], [["exit"], [], 1]);
});

test("the window that Lens opened first comes forward, also from the task bar", () => {
  const calls = [];
  const win = (id, minimized) => ({ id, isMinimized: () => minimized, ...Object.fromEntries(["restore", "show", "focus"].map((name) => [name, () => calls.push(name + " " + id)])) });
  comeForward([win(7, false), win(2, true)]);
  assert.deepEqual(calls, ["restore 2", "show 2", "focus 2"]);
  comeForward([]);
});

test("a Lens that is started while the windows disappear waits, and starts when the closing one has ended", async (t) => {
  const { lens } = computer(t);
  const closing = lens();
  await closing.start();
  const next = lens();
  let started;
  closeUnseen(closing.profile, [{ hide() { started = next.start(); }, close() {} }]);
  await after(10);
  assert.deepEqual([next.calls, next.said], [[], []]);
  closing.gone();
  await started;
  assert.deepEqual([next.calls, next.said], [["start"], []]);
});

test("of two that wait one starts, and the other finds it open and ends", async (t) => {
  const { lens } = computer(t);
  const closing = lens();
  await closing.start();
  closeUnseen(closing.profile, []);
  const waiting = [lens(), lens()];
  const done = waiting.map((one) => one.start());
  await after(5);
  closing.gone();
  await Promise.all(done);
  assert.deepEqual(waiting.map(({ calls }) => calls).sort(), [["exit"], ["start"]]);
});

test("a longer wait shows that Lens is starting, then that the other is still closing, and never starts beside it", async (t) => {
  const { lens } = computer(t);
  const closing = lens();
  await closing.start();
  closeUnseen(closing.profile, []);
  const signs = [["Lens is starting.", "Cancel"], ["Lens is still closing.", "Try again", "Cancel"]];

  const cancelled = lens(() => 0);
  await cancelled.start();
  assert.deepEqual([cancelled.calls, cancelled.said], [["exit"], signs.slice(0, 1)]);
  const never = lens((message) => (message === "Lens is still closing." ? 1 : undefined));
  await never.start();
  assert.deepEqual([never.calls, never.said], [["exit"], signs]);
  const again = lens((message) => { if (message !== "Lens is still closing.") return undefined; closing.gone(); return 0; });
  await again.start();
  assert.deepEqual([again.calls, again.said], [["start"], signs]);
});

test("on closing the mark comes first, the windows go once, and Lens ends when its Nexus has", async (t) => {
  const { lens, mark } = computer(t);
  const { profile } = lens();
  const calls = [];
  const events = new EventEmitter();
  let nexusEnds;
  const win = { hide: () => calls.push("hide " + fs.existsSync(mark)), close: () => calls.push("close") };
  installGracefulBridgeQuit({
    app: { on: (name, run) => events.on(name, run), quit: () => calls.push("quit") },
    bridge: { isRunning: () => true, stopGracefully: async () => {} },
    extraStoppers: [{ isRunning: () => true, stop: (...limit) => { calls.push("nexus " + limit.length); return new Promise((resolve) => { nexusEnds = resolve; }); } }],
    onQuitting: () => closeUnseen(profile, [win]),
  });
  events.emit("before-quit", { preventDefault() {} });
  events.emit("before-quit", { preventDefault() {} });
  await after(2);
  assert.deepEqual([...calls].sort(), ["close", "hide true", "nexus 0"]);
  nexusEnds();
  await after(2);
  assert.equal(calls.at(-1), "quit");
  // Lens from source keeps no mark.
  closeUnseen(null, [win]);
  assert.equal(calls.at(-1), "close");
});

test("only a working supervised Linux child needs confirmation, with a safe choice on roster failure", async () => {
  const { createQuitGuard } = require("./closingLens.cjs");
  for (const [platform, ownership, activity, expected] of [
    ["linux", "supervised", [], ["quit"]],
    ["linux", "supervised", null, ["ask"]],
    ["linux", "service", [{}], []],
    ["linux", "adopted", [{}], []],
    ["win32", "supervised", [{}], []],
  ]) {
    const calls = [];
    const guard = createQuitGuard({
      platform, getStatus: () => ({ ownership, pid: 42 }),
      query: async () => ({ ok: !!activity, workingAgents: activity }),
      dialog: { showMessageBox: async () => { calls.push("ask"); return { response: 0 }; } },
      quit: () => calls.push("quit"), bypass: () => false,
    });
    let prevented = false;
    guard({ preventDefault() { prevented = true; } });
    await after(2);
    assert.equal(prevented, expected.length > 0);
    assert.deepEqual(calls, expected);
  }
});
