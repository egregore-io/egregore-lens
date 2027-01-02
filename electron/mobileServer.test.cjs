"use strict";
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const WebSocket = require("ws");
const { startMobileServer, seedMobileAssets } = require("./mobileServer.cjs");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-mobile-"));
  const dist = path.join(dir, "dist");
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), "workbench");
  fs.writeFileSync(path.join(dist, "assets/view.js"), "view");
  fs.symlinkSync(path.join(dir, "private.js"), path.join(dist, "link.js"));
  fs.writeFileSync(path.join(dir, "private.js"), "private");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, "state", "lens.sock");
  const options = {
    env: { LENS_MOBILE_ENABLED: "1", LENS_MOBILE_SOCKET: socketPath, NEXUS_HOME: path.join(dir, "nexus") },
    verifyPeer: async () => () => true,
    dist, tempRoot: path.join(dir, "tmp"), sessionsRoot: dir, timeoutMs: 35000,
    invoke: async (command, args) => ({ command, args }),
  };
  return { dir, socketPath, options };
}

async function launch(t, overrides) {
  const { options, socketPath } = fixture(t);
  if (overrides?.phoneChat && process.platform === "linux") delete options.env.LENS_MOBILE_ENABLED;
  const server = await startMobileServer({ ...options, ...overrides });
  t.after(() => server.close());
  async function connect(headers) {
    const ws = new WebSocket("ws://localhost/lens/socket", {
      headers, createConnection: () => net.connect({ path: socketPath }), perMessageDeflate: false,
    });
    await once(ws, "open");
    return ws;
  }
  return { options, socketPath, server, connect };
}

function get(socketPath, url, headers, method = "GET") {
  return new Promise((resolve, reject) => {
    http.get({ socketPath, path: url, method, headers, agent: false }, (res) => {
      let body = "";
      res.on("data", chunk => body += chunk);
      res.on("end", () => resolve({ body, status: res.statusCode, headers: res.headers }));
    }).on("error", reject);
  });
}

async function receive(ws) { return JSON.parse((await once(ws, "message"))[0]); }
async function request(ws, command, args = {}, type = "invoke") {
  ws.send(JSON.stringify({ type, id: "a", command, args }));
  const result = await receive(ws);
  assert.equal(result.type, "result");
  assert.equal(result.id, "a");
  return result.envelope;
}

test("registered mockups use authenticated Lens asset service, never executable HTML", async t => {
  const { options, socketPath, connect } = await launch(t);
  const ws = await connect();
  t.after(() => ws.terminate());
  const filePath = path.join(options.dist, "index.html");
  const { value } = await request(ws, "mockupOpen", { filePath }, "desktop");
  const url = "/lens/mockup-data" + new URL(value.url).pathname;
  const result = await get(socketPath, url);
  assert.equal(result.body, "workbench");
  assert.equal(result.headers["content-type"], "application/octet-stream");
  assert.equal((await get(socketPath, url, { origin: "https://example.org" })).status, 403);
  await request(ws, "mockupClose", { token: value.token }, "desktop");
  assert.equal((await get(socketPath, url)).status, 404);
});

test("explicitly disabled or unsafe paths, shared directories and occupied paths fail closed", async t => {
  const { options, socketPath } = fixture(t);
  const start = (file) => startMobileServer({ ...options, env: { ...options.env, LENS_MOBILE_SOCKET: file } });
  assert.equal(await startMobileServer({ ...options, env: { ...options.env, LENS_MOBILE_ENABLED: "0" } }), null);
  assert.ok(!fs.existsSync(path.dirname(socketPath)));
  await assert.rejects(start("relative.sock"));
  fs.mkdirSync(path.dirname(socketPath));
  fs.chmodSync(path.dirname(socketPath), 0o755);
  await assert.rejects(start(socketPath));
  fs.chmodSync(path.dirname(socketPath), 0o700);
  fs.writeFileSync(socketPath, "keep");
  await assert.rejects(start(socketPath));
  assert.equal(fs.readFileSync(socketPath, "utf8"), "keep");
});

test("Android app link follows mobile opt-in in the configured Nexus home only", async t => {
  const { options } = fixture(t);
  const disabled = { ...options, env: { ...options.env, LENS_MOBILE_ENABLED: undefined } };
  const dir = path.join(options.env.NEXUS_HOME, "android-app-links.d");
  const file = path.join(dir, "lens.json");
  await startMobileServer(disabled);
  assert.equal(fs.existsSync(dir), false);
  const server = await startMobileServer(options);
  t.after(() => server.close());
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), [
    {
      packageName: "io.egregorelabs.lens.phone",
      sha256CertFingerprint: "90:EF:57:C9:A5:F0:A6:E3:50:9A:82:87:C8:84:4A:71:07:A4:FF:AA:C1:0D:AC:6C:9E:5A:BC:2E:CE:24:41:0D",
    },
    {
      packageName: "io.egregorelabs.lens.phone",
      sha256CertFingerprint: "46:F8:59:B2:97:DC:F4:52:3F:A7:84:A7:42:D8:B7:D5:6B:5F:87:50:B7:CE:46:D6:9E:04:70:3C:AC:E3:46:34",
    },
  ]);
  server.close();
  const other = path.join(dir, "other.json");
  fs.writeFileSync(other, "leave alone", { mode: 0o600 });
  await startMobileServer(disabled);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(other, "utf8"), "leave alone");
});

test("Android app link refuses redirected homes, directories and files on enable and disable", async t => {
  const { options, dir } = fixture(t);
  const home = options.env.NEXUS_HOME;
  const links = path.join(home, "android-app-links.d");
  const file = path.join(links, "lens.json");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(outside, { mode: 0o700 });
  const target = path.join(outside, "lens.json");
  fs.writeFileSync(target, "unchanged", { mode: 0o600 });
  for (const name of [home, links, file]) {
    fs.symlinkSync(name === file ? target : outside, name);
    for (const enabled of ["0", "1"]) {
      await assert.rejects(startMobileServer({ ...options, env: { ...options.env, LENS_MOBILE_ENABLED: enabled } }), /Android app link/);
      assert.ok(fs.lstatSync(name).isSymbolicLink());
      assert.equal(fs.readFileSync(target, "utf8"), "unchanged");
    }
    fs.unlinkSync(name);
    if (name !== file) fs.mkdirSync(name, { mode: 0o700 });
  }
});

test("private socket serves only built Lens files; second service cannot displace it", async t => {
  const { options, socketPath, server, connect } = await launch(t);
  assert.equal(fs.statSync(path.dirname(socketPath)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  await assert.rejects(startMobileServer(options));
  assert.equal((await get(socketPath, "/lens/")).body, "workbench");
  const view = await get(socketPath, "/lens/assets/view.js");
  assert.equal(view.body, "view");
  assert.match(view.headers["content-type"], /javascript/);
  assert.equal((await get(socketPath, "/lens/", {}, "HEAD")).body, "");
  for (const url of ["/", "/lens/../private.js", "/lens/%2e%2e/private.js", "/lens/link.js", "/lens/socket"]) {
    assert.equal((await get(socketPath, url)).status, 404);
  }
  assert.equal((await get(socketPath, "/lens/", { Origin: "https://remote.example" })).status, 403);
  await assert.rejects(connect({ Origin: "https://remote.example" }));
  await assert.rejects(connect({ Host: "remote.example" }));
  const ws = await connect();
  const closed = once(ws, "close");
  await server.close();
  await closed;
  assert.ok(!fs.existsSync(socketPath));
});

test("only the previous renderer's hashed chunks survive replacement for 24h, including restarts", async t => {
  const { dir, options, socketPath } = fixture(t);
  const assets = path.join(options.dist, "assets");
  const old = "ExplorerSurface-ahLB4_IN.js";
  const url = "/lens/assets/" + old;
  fs.writeFileSync(path.join(assets, old), "old module");
  fs.symlinkSync(path.join(dir, "private.js"), path.join(assets, "private-abcdefgh.js"));
  fs.writeFileSync(path.join(assets, "data-abcdefgh.json"), "old data");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let server = await startMobileServer(options);
  t.after(() => server.close());
  server.close();
  fs.rmSync(assets, { recursive: true });
  fs.mkdirSync(assets);
  fs.writeFileSync(path.join(options.dist, "index.html"), "new entry");
  server = await startMobileServer(options);
  assert.equal((await get(socketPath, "/lens/")).body, "new entry");
  assert.equal((await get(socketPath, url)).body, "old module");
  assert.equal((await get(socketPath, url, {}, "HEAD")).status, 200);
  for (const file of ["private-abcdefgh.js", "view.js", "data-abcdefgh.json"]) {
    assert.equal((await get(socketPath, "/lens/assets/" + file)).status, 404);
  }
  server.close();
  now += 23 * 3600000;
  server = await startMobileServer(options);
  assert.equal((await get(socketPath, url)).body, "old module");
  now += 3600000;
  assert.equal((await get(socketPath, url)).status, 404);
});

test("pre-upgrade seed rotates out on the second install; cache redirects are rejected", async t => {
  const { dir, options, socketPath } = fixture(t);
  fs.mkdirSync(path.dirname(socketPath), { mode: 0o700 });
  const root = socketPath + ".assets";
  fs.symlinkSync(dir, root);
  await assert.rejects(seedMobileAssets(options.dist, socketPath), /Invalid mobile asset cache/);
  fs.unlinkSync(root);
  const assets = path.join(options.dist, "assets");
  const a = "first-abcdefgh.js", b = "second-12345678.css";
  fs.writeFileSync(path.join(assets, a), "first");
  await seedMobileAssets(options.dist, socketPath);
  fs.unlinkSync(path.join(assets, a));
  fs.writeFileSync(path.join(assets, b), "second");
  let server = await startMobileServer(options);
  t.after(() => server.close());
  assert.equal((await get(socketPath, "/lens/assets/" + a)).body, "first");
  server.close();
  fs.unlinkSync(path.join(assets, b));
  server = await startMobileServer(options);
  assert.equal((await get(socketPath, "/lens/assets/" + a)).status, 404);
  assert.equal((await get(socketPath, "/lens/assets/" + b)).body, "second");
});

test("release cache serves the matching sibling renderer without a host/dist link", async t => {
  const { dir, options, socketPath } = fixture(t);
  const release = path.join(dir, "a".repeat(64));
  const host = path.join(release, "host");
  fs.mkdirSync(host, { recursive: true });
  fs.renameSync(options.dist, path.join(release, "renderer"));
  const dist = path.join(host, "dist");
  const server = await startMobileServer({ ...options, dist });
  t.after(() => server.close());
  assert.equal((await get(socketPath, "/lens/")).body, "workbench");
  assert.equal((await get(socketPath, "/lens/assets/view.js")).body, "view");
  assert.equal((await get(socketPath, "/lens/link.js")).status, 404);
  assert.equal(fs.existsSync(dist), false);
});

test("release cache prefers host/dist and does not search arbitrary siblings", async t => {
  const { dir, options, socketPath } = fixture(t);
  const host = path.join(dir, "host");
  fs.mkdirSync(host);
  fs.renameSync(options.dist, path.join(dir, "renderer"));
  await assert.rejects(startMobileServer({ ...options, dist: path.join(host, "dist") }), { code: "ENOENT" });

  const release = path.join(dir, "b".repeat(64));
  fs.mkdirSync(path.join(release, "host"), { recursive: true });
  fs.renameSync(path.join(dir, "renderer"), path.join(release, "renderer"));
  const dist = path.join(release, "host", "dist");
  fs.mkdirSync(dist);
  await assert.rejects(startMobileServer({ ...options, dist }));
  fs.writeFileSync(path.join(dist, "index.html"), "packaged");
  const server = await startMobileServer({ ...options, dist });
  t.after(() => server.close());
  assert.equal((await get(socketPath, "/lens/")).body, "packaged");
});

test("release cache accepts the existing dist link but not a redirected fallback", async t => {
  const { dir, options, socketPath } = fixture(t);
  const release = path.join(dir, "c".repeat(64));
  const dist = path.join(release, "host", "dist");
  const renderer = path.join(release, "renderer");
  fs.mkdirSync(path.dirname(dist), { recursive: true });
  fs.symlinkSync(options.dist, renderer);
  await assert.rejects(startMobileServer({ ...options, dist }), /Invalid Lens release layout/);
  fs.unlinkSync(renderer);
  fs.renameSync(options.dist, renderer);
  fs.symlinkSync("../renderer", dist);
  const server = await startMobileServer({ ...options, dist });
  t.after(() => server.close());
  assert.equal((await get(socketPath, "/lens/")).body, "workbench");
});

test("mobile clients cannot monopolize all 96 shared bridge slots", async t => {
  let finish;
  const held = new Promise(resolve => { finish = resolve; });
  let calls = 0;
  const { connect } = await launch(t, { invoke: async () => { calls++; await held; } });
  const ws = await connect();
  for (let id = 0; id <= 48; id++) {
    ws.send(JSON.stringify({ type: "invoke", id: String(id), command: "projects.list", args: {} }));
  }
  const rejected = await receive(ws);
  assert.equal(calls, 48);
  assert.equal(rejected.id, "48");
  assert.equal(rejected.envelope.__lensInvokeResult, false);
  finish();
});

test("send admission is independent of reads across mobile peers and bounded itself", async t => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  t.after(release);
  const commands = [];
  const { connect } = await launch(t, { invoke: async command => {
    commands.push(command);
    if (command !== "nexus.prompt") await held;
    return "accepted";
  } });
  const reader = await connect();
  const sender = await connect();
  for (let i = 0; i < 48; i++) {
    reader.send(JSON.stringify({ type: "invoke", id: String(i), command: "nexus.members", args: {} }));
  }
  assert.equal((await request(reader, "nexus.members")).__lensInvokeResult, false);
  const prompt = await request(sender, "nexus.prompt");
  assert.equal(prompt.value, "accepted");
  for (let i = 0; i < 16; i++) {
    sender.send(JSON.stringify({ type: "invoke", id: String(i), command: "nexus.dm", args: {} }));
  }
  const refused = await request(sender, "nexus.dm");
  assert.equal(refused.code, "NOT_ADMITTED");
  assert.equal(commands.filter(name => name === "nexus.dm").length, 16);
  assert.equal(commands.filter(name => name === "nexus.prompt").length, 1);
  release();
});

test("send traces correlate peer timing and hashed client ids without forwarding metadata to Python", async t => {
  const info = t.mock.method(console, "info", () => {});
  const { connect } = await launch(t);
  const ws = await connect();
  const traceId = "abcdef01".repeat(4);
  const socketAt = Date.now();
  const tapAt = socketAt - 45;
  const args = { message: "private body", clientMessageId: "private id" };
  const frame = { type: "invoke", id: "a", command: "nexus.prompt", traceId, tapAt, socketAt, args };
  for (const input of [{ ...frame, command: "nexus.members" }, { ...frame, traceId: "private value" }, frame]) {
    ws.send(JSON.stringify(input));
    const response = await receive(ws);
    assert.deepEqual(response.envelope.value, { command: input.command, args });
  }
  const logs = info.mock.calls.filter(call => call.arguments[0] === "lens-send").map(call => JSON.parse(call.arguments[1]));
  assert.deepEqual(logs.map(e => e.stage), ["peer.receive", "peer.invoke", "peer.reply"]);
  const clientHash = require("node:crypto").createHash("sha256").update(args.clientMessageId).digest("hex").slice(0, 16);
  for (const entry of logs) {
    assert.equal(entry.traceId, traceId);
    assert.equal(entry.clientHash, clientHash);
    assert.equal(entry.tapAt, tapAt);
    assert.equal(entry.socketAt, socketAt);
    assert.equal(entry.waitMs, 45);
    assert.ok(entry.elapsedMs >= 0);
    assert.ok(Number.isSafeInteger(entry.atMs));
  }
  assert.ok(!JSON.stringify(logs).includes("private"));
});

test("send traces stop at disconnect rather than reporting a late reply", async t => {
  const info = t.mock.method(console, "info", () => {});
  let release;
  const held = new Promise(resolve => { release = resolve; });
  t.after(release);
  const { connect } = await launch(t, { invoke: async () => held });
  const ws = await connect();
  const at = Date.now();
  ws.send(JSON.stringify({
    type: "invoke", id: "a", command: "nexus.dm", traceId: "a".repeat(32), tapAt: at, socketAt: at, args: {},
  }));
  ws.send(JSON.stringify({ type: "ping" }));
  assert.equal((await receive(ws)).type, "pong");
  ws.close();
  await once(ws, "close");
  release();
  await new Promise(resolve => setImmediate(resolve));
  const logs = info.mock.calls.filter(call => call.arguments[0] === "lens-send").map(call => JSON.parse(call.arguments[1]));
  assert.deepEqual(logs.map(e => e.stage), ["peer.receive", "peer.invoke", "peer.disconnect"]);
});

test("uploads stay in private Lens temporary storage; images reuse Lens image checks", async t => {
  const { options, connect } = await launch(t);
  const ws = await connect();
  const upload = { name: "../sample.txt", mimeType: "text/plain", base64: "YWJj" };
  const saved = await request(ws, "writeFileAttachment", upload, "desktop");
  assert.ok(saved.value.startsWith(options.tempRoot + path.sep));
  assert.equal(fs.readFileSync(saved.value, "utf8"), "abc");
  assert.equal(fs.statSync(saved.value).mode & 0o777, 0o600);
  assert.equal((await request(ws, "writeImageAttachment", upload, "desktop")).__lensInvokeResult, false);
  const image = await request(ws, "writeImageAttachment", { ...upload, mimeType: "image/png" }, "desktop");
  const read = await request(ws, "readImageDataUrl", { filePath: image.value }, "desktop");
  assert.equal(read.value, "data:image/png;base64,YWJj");
});

test("mobile attachments persist in durable dataHome while keeping legacy tempRoot readable", async t => {
  const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), "lens-durable-data-"));
  t.after(() => fs.rmSync(dataHome, { recursive: true, force: true }));
  const { options, connect } = await launch(t, { dataHome });
  const ws = await connect();
  const upload = { name: "photo.png", mimeType: "image/png", base64: "YWJj" };
  const image = await request(ws, "writeImageAttachment", upload, "desktop");
  assert.ok(image.value.startsWith(path.join(dataHome, "attachments", "mobile") + path.sep));
  const readDurable = await request(ws, "readImageDataUrl", { filePath: image.value }, "desktop");
  assert.equal(readDurable.value, "data:image/png;base64,YWJj");

  // Pre-attachments still present in tempRoot remain readable during transition.
  const legacyDir = path.join(options.tempRoot, "attachments");
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacyFile = path.join(legacyDir, "legacy.png");
  fs.writeFileSync(legacyFile, "xyz");
  const readLegacy = await request(ws, "readImageDataUrl", { filePath: legacyFile }, "desktop");
  assert.equal(readLegacy.value, "data:image/png;base64,eHl6");
});

test("mobile uploads handle symlinked dataHome and emit lens.attachments.written logs", async t => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), "lens-symlink-data-"));
  const realDataHome = path.join(outer, "real-home");
  const linkDataHome = path.join(outer, "link-home");
  fs.mkdirSync(realDataHome, { recursive: true, mode: 0o700 });
  fs.symlinkSync(realDataHome, linkDataHome);
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));

  const loggedEvents = [];
  const { connect } = await launch(t, {
    dataHome: linkDataHome,
    invoke: async (command, args) => {
      if (command === "logs.append_nexus_events") {
        for (const entry of args?.entries || []) loggedEvents.push(entry);
        return { ok: true };
      }
      return { ok: true };
    },
  });
  const ws = await connect();

  // Single-frame image upload through symlinked dataHome.
  const img = await request(ws, "writeImageAttachment", { name: "cam.png", mimeType: "image/png", base64: "YWJj" }, "desktop");
  assert.equal(img.__lensInvokeResult, true);
  assert.ok(img.value.startsWith(path.join(fs.realpathSync(realDataHome), "attachments", "mobile") + path.sep));
  const readBack = await request(ws, "readImageDataUrl", { filePath: img.value }, "desktop");
  assert.equal(readBack.value, "data:image/png;base64,YWJj");

  // Chunked file upload through symlinked dataHome.
  const started = await request(ws, "uploadAttachmentStart", { name: "notes.txt", mimeType: "text/plain", size: 3, image: false }, "desktop");
  await request(ws, "uploadAttachmentChunk", { uploadId: started.value.uploadId, offset: 0, base64: "eHl6" }, "desktop");
  const finished = await request(ws, "uploadAttachmentFinish", { uploadId: started.value.uploadId }, "desktop");
  assert.equal(finished.__lensInvokeResult, true);

  await new Promise(resolve => setImmediate(resolve));
  const writtenLogs = loggedEvents.filter(e => e.event === "lens.attachments.written");
  assert.equal(writtenLogs.length, 2);
  assert.equal(writtenLogs[0].data.kind, "image");
  assert.equal(writtenLogs[0].data.chunked, false);
  assert.equal(writtenLogs[1].data.kind, "file");
  assert.equal(writtenLogs[1].data.chunked, true);
});

test("local terminal output, input and lifetime belong to one connection", async t => {
  let attachment;
  const writes = [];
  let disposed;
  const closed = new Promise(resolve => { disposed = resolve; });
  const { connect } = await launch(t, {
    createHost: () => ({
      sessionCount: () => 0,
      attach(input) {
        attachment = input;
        return { write: data => writes.push(data), detach() {} };
      },
      closeOwnedBy: disposed,
    }),
  });
  const ws = await connect();
  const other = await connect();
  for (const client of [ws, other]) client.send(JSON.stringify({ type: "subscribe", event: "terminal:frame" }));
  const input = { endpointId: "local-shell", profile: "user-shell", env: { bad: true } };
  const { value: { attachId } } = await request(ws, "terminalAttach", input, "desktop");
  assert.equal(attachment.env, undefined);
  attachment.onFrame({ kind: "output", chunk: "Hi" });
  assert.deepEqual((await receive(ws)).payload, { attachId, kind: "output", chunk: "Hi" });
  await request(other, "terminalInput", { attachId, data: "foreign" }, "desktop");
  await request(ws, "terminalInput", { attachId, data: "local" }, "desktop");
  assert.deepEqual(writes, ["local"]);
  ws.close();
  assert.equal(await closed, attachment.ownerId);
});

test("backend terminal leases filter output and release on disconnect", async t => {
  let release;
  const released = new Promise(resolve => { release = resolve; });
  const { connect, server } = await launch(t, {
    invoke: async (command, args) => {
      if (command === "provider.terminal_attach") return { attachId: "handle" };
      if (command === "provider.terminal_detach") release(args);
      return {};
    },
  });
  const ws = await connect();
  const sub = { type: "subscribe", event: "provider:terminal" };
  ws.send(JSON.stringify(sub));
  await request(ws, "provider.terminal_attach");
  server.publish(sub.event, { attachId: "other" });
  server.publish(sub.event, { attachId: "handle" });
  assert.equal((await receive(ws)).payload.attachId, "handle");
  assert.equal((await request(ws, "provider.terminal_input", { attachId: "other" })).__lensInvokeResult, false);
  ws.close();
  assert.deepEqual(await released, { attachId: "handle" });
});

test("shared invoke envelopes, exact subscriptions, scoped desktop verbs and malformed frames", async t => {
  const { server, connect } = await launch(t, {
    invoke: async (command, args) => {
      if (command === "projects.list") return args;
      throw Object.assign(new Error("not accepted"), { code: "NOT_ADMITTED" });
    },
  });
  const ws = await connect();
  const sub = type => ws.send(JSON.stringify({ type, event: "agui" }));
  sub("subscribe");
  assert.deepEqual(await request(ws, "projects.list", { project: "a" }), { __lensInvokeResult: true, value: { project: "a" } });
  server.publish("other", {});
  server.publish("agui", { session_id: "s1", task_id: "t2" });
  assert.deepEqual(await receive(ws), { type: "event", event: "agui", payload: { session_id: "s1", task_id: "t2" } });
  sub("unsubscribe");
  assert.deepEqual(await request(ws, "projects.edit"), {
    __lensInvokeResult: false, code: "NOT_ADMITTED", label: "projects.edit", message: "not accepted",
  });
  server.publish("agui", {});
  assert.equal((await request(ws, "openExternal", {}, "desktop")).__lensInvokeResult, false);
  ws.send("{");
  assert.equal((await once(ws, "close"))[0], 1008);
});

test("recovers a stale owned Unix socket left after a hard kill and serves updated assets", async t => {
  const { spawn } = require("node:child_process");
  const { options, socketPath } = fixture(t);
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });

  // Spawn a child listener and SIGKILL it so the kernel leaves a real stale socket inode.
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const net = require("node:net"); const s = net.createServer(); s.listen(${JSON.stringify(socketPath)}, () => process.stdout.write("READY\\n"));`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`helper exited early: ${code}`)));
  });
  child.kill("SIGKILL");
  await once(child, "exit");

  // Confirm the leftover socket exists and refuses connections (the exact failure mode).
  assert.equal(fs.lstatSync(socketPath).isSocket(), true);
  await assert.rejects(
    new Promise((resolve, reject) => {
      const s = net.createConnection({ path: socketPath }, resolve);
      s.once("error", reject);
    }),
    { code: "ECONNREFUSED" },
  );

  // Starting mobile server recovers the stale socket cleanly and serves the build.
  fs.writeFileSync(path.join(options.dist, "index.html"), "updated release");
  const server = await startMobileServer(options);
  t.after(() => server.close());
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  assert.equal((await get(socketPath, "/lens/")).body, "updated release");
});

test("never displaces an active socket, symlink to stale socket, or probe-timeout socket", async t => {
  const { dir, options, socketPath } = fixture(t);
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });

  // 1. Symlink pointing to a stale socket must be rejected without unlinking either path.
  const staleTarget = path.join(dir, "stale-target.sock");
  const holder = net.createServer();
  await new Promise((resolve) => holder.listen(staleTarget, resolve));
  // Create a symlink at socketPath pointing to staleTarget, then close holder (Wait: close unlinks staleTarget,
  // so verify symlink rejection directly regardless of target).
  fs.symlinkSync(staleTarget, socketPath);
  await assert.rejects(startMobileServer(options), { code: "EADDRINUSE" });
  assert.equal(fs.lstatSync(socketPath).isSymbolicLink(), true);
  holder.close();
  fs.unlinkSync(socketPath);

  // 2. Active listener is never displaced (even with stale-recovery enabled).
  const active = await startMobileServer(options);
  t.after(() => active.close());
  await assert.rejects(startMobileServer(options), { code: "EADDRINUSE" });
  assert.equal((await get(socketPath, "/lens/")).body, "workbench");

  // 3. Probe timeout fails closed and never unlinks the existing socket.
  await assert.rejects(
    startMobileServer({ ...options, _probeUnixSocket: async () => "timeout" }),
    { code: "EADDRINUSE" },
  );
  assert.equal((await get(socketPath, "/lens/")).body, "workbench");

  // 4. TOCTOU guard: if the socket inode changes during probe, fail closed without unlinking the new socket.
  let replacement;
  t.after(() => replacement?.close());
  await assert.rejects(
    startMobileServer({
      ...options,
      _probeUnixSocket: async () => {
        // Simulate another process replacing socketPath while our probe was in flight.
        active.close();
        replacement = net.createServer();
        await new Promise((resolve) => replacement.listen(socketPath, resolve));
        return "stale";
      },
    }),
    { code: "EADDRINUSE" },
  );
  assert.equal(fs.lstatSync(socketPath).isSocket(), true);
});

test("concurrent recovery against a stale socket yields exactly one winner and never displaces it", async t => {
  const { spawn } = require("node:child_process");
  const { options, socketPath } = fixture(t);
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });

  const child = spawn(
    process.execPath,
    [
      "-e",
      `const net = require("node:net"); const s = net.createServer(); s.listen(${JSON.stringify(socketPath)}, () => process.stdout.write("READY\\n"));`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`helper exited early: ${code}`)));
  });
  child.kill("SIGKILL");
  await once(child, "exit");

  const results = await Promise.allSettled([
    startMobileServer(options),
    startMobileServer(options),
  ]);
  const winners = results.filter((r) => r.status === "fulfilled").map((r) => r.value);
  const losers = results.filter((r) => r.status === "rejected");
  for (const w of winners) t.after(() => w.close());

  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.equal(losers[0].reason.code, "EADDRINUSE");
  assert.equal((await get(socketPath, "/lens/")).body, "workbench");
});

test("clears a dead-PID recovery lockfile, rejects a symlinked lockfile, and cleans up on SIGTERM", async t => {
  const { spawn } = require("node:child_process");
  const { dir, options, socketPath } = fixture(t);
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });

  // Leave a real stale socket from a killed helper process.
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const net = require("node:net"); const s = net.createServer(); s.listen(${JSON.stringify(socketPath)}, () => process.stdout.write("READY\\n"));`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`helper exited early: ${code}`)));
  });
  const deadPid = child.pid;
  child.kill("SIGKILL");
  await once(child, "exit");

  // 1. A symlink at lens.sock.lock must fail closed without unlinking either target or symlink.
  const lockPath = socketPath + ".lock";
  const decoy = path.join(dir, "decoy.txt");
  fs.writeFileSync(decoy, "keep-decoy", { mode: 0o600 });
  fs.symlinkSync(decoy, lockPath);
  await assert.rejects(startMobileServer(options), { code: "EADDRINUSE" });
  assert.equal(fs.lstatSync(lockPath).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(decoy, "utf8"), "keep-decoy");
  fs.unlinkSync(lockPath);

  // 2. A regular owned lockfile holding a dead PID is cleared and stale lens.sock recovers cleanly.
  fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid, at: Date.now() }) + "\n", { mode: 0o600 });
  const server = await startMobileServer(options);
  t.after(() => server.close());
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal((await get(socketPath, "/lens/")).body, "workbench");

  // 3. electron/main.cjs registers SIGTERM/SIGINT handlers that close mobileServer and call app.quit() once.
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const proc = new EventEmitter();
  Object.assign(proc, {
    env: { NODE_ENV: "development", LENS_MOBILE_ENABLED: "1" },
    argv: [],
    platform: process.platform,
    stdout: { write() {} },
    stderr: { write() {} },
  });
  let readyCallback = null;
  let quitCalls = 0;
  let closedCalls = 0;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const electronStub = {
    app: {
      isPackaged: false,
      getPath: () => dir,
      whenReady: () => ({ then: (fn) => { readyCallback = fn; } }),
      on() {},
      quit() { quitCalls += 1; },
    },
    BrowserWindow: Object.assign(function FakeWindow() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, send() {}, isDestroyed: () => false };
      this.loadURL = () => Promise.resolve();
      this.on = () => {};
    }, { getAllWindows: () => [] }),
    dialog: {},
    ipcMain: { handle() {}, on() {} },
    session: { fromPartition: () => ({}) },
    shell: { openExternal() {} },
  };
  const inert = {
    "./mainWindowPlacement.cjs": { mainWindowPlacement: () => ({ options: {}, attach() {} }) },
    "./mobileServer.cjs": { startMobileServer: async () => { markStarted(); return { publish() {}, close() { closedCalls += 1; } }; } },
    "./artifactServer.cjs": { createArtifactServerRegistry: () => ({ stopAll() {} }) },
    "./browserGuestHost.cjs": { createBrowserGuestHost: () => ({}) },
    "./browserGuestSecurity.cjs": { installBrowserGuestSecurity() {} },
    "./sharedDiscussions.cjs": require("./__tests__/quietDiscussions.cjs"),
    "./sharedProjects.cjs": require("./__tests__/quietProjects.cjs"),
    "./coreSettings.cjs": require("./__tests__/quietSettings.cjs"),
    "./terminalPtyHost.cjs": { createTerminalPtyHost: () => ({}) },
    "./exportSlidesPdf.cjs": { exportSlidesPdf: () => ({}) },
    "./mockupHost.cjs": { installMockupHost: () => ({}) },
    "./mockupPicker.cjs": { createMockupPicking: () => ({}) },
    "./dataHome.cjs": { ...require("./dataHome.cjs"), prepareDataHome() {} },
    "./nexusSupervisor.cjs": {
      createNexusSupervisor: () => ({
        start: async () => ({ state: "disabled", ownership: "none" }),
        stop: async () => ({ forced: false, alreadyExited: true }),
        restart: async () => ({ state: "disabled", ownership: "none" }),
        checkHealth: async () => ({ state: "disabled", ownership: "none" }),
        isRunning: () => false,
        getStatus: () => ({ state: "disabled", ownership: "none" }),
      }),
    },
    "node:child_process": {
      spawn: () => Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        stdin: { end() {}, destroyed: false, writableEnded: false },
        exitCode: null,
        signalCode: null,
        kill() {},
      }),
    },
    "node:readline": { createInterface: () => new EventEmitter() },
  };
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, "main.cjs"), "utf8"),
    {
      require: (id) => (id === "electron" ? electronStub : inert[id] ?? require(id)),
      __dirname,
      URL,
      URLSearchParams,
      Buffer,
      setTimeout,
      clearTimeout,
      console: { ...console, error() {} },
      process: proc,
    },
    { filename: "electron/main.cjs" },
  );
  readyCallback();
  // Startup is deferred past first paint. Wait for the server and its assignment.
  await started;
  await new Promise((resolve) => setImmediate(resolve));
  proc.emit("SIGTERM");
  proc.emit("SIGINT");
  assert.equal(closedCalls, 1);
  assert.equal(quitCalls, 1);
});

test("chunked mobile uploads stream an 18 MiB .m4a and a PDF, reject >100 MiB, and clean up on disconnect", async t => {
  const { createHash } = require("node:crypto");
  const { connect, options } = await launch(t);
  const ws = await connect();

  // 1) Real 18 MiB .m4a streamed in chunks
  const m4aSize = 18 * 1024 * 1024;
  const m4a = Buffer.alloc(m4aSize);
  for (let i = 0; i < m4a.length; i += 4096) {
    m4a.writeUInt32BE(i, i);
  }
  const expectedM4aHash = createHash("sha256").update(m4a).digest("hex");

  const started = await request(ws, "uploadAttachmentStart", {
    name: "voice-memo.m4a",
    mimeType: "audio/mp4",
    size: m4aSize,
    image: false,
  }, "desktop");
  assert.equal(started.__lensInvokeResult, true);
  assert.ok(started.value.uploadId);
  const chunkSize = started.value.chunkSize;
  assert.equal(started.value.maxBytes, 100 * 1024 * 1024);

  let offset = 0;
  let chunkCount = 0;
  while (offset < m4aSize) {
    const end = Math.min(m4aSize, offset + chunkSize);
    const chunkReply = await request(ws, "uploadAttachmentChunk", {
      uploadId: started.value.uploadId,
      offset,
      base64: m4a.subarray(offset, end).toString("base64"),
    }, "desktop");
    assert.equal(chunkReply.__lensInvokeResult, true);
    assert.equal(chunkReply.value.received, end);
    offset = end;
    chunkCount += 1;
  }
  assert.ok(chunkCount >= 9, `expected multiple chunks, got ${chunkCount}`);

  const finished = await request(ws, "uploadAttachmentFinish", {
    uploadId: started.value.uploadId,
  }, "desktop");
  assert.equal(finished.__lensInvokeResult, true);
  assert.ok(finished.value.endsWith("voice-memo.m4a"));
  assert.equal(fs.lstatSync(finished.value).mode & 0o777, 0o600);
  const storedM4aHash = createHash("sha256").update(fs.readFileSync(finished.value)).digest("hex");
  assert.equal(storedM4aHash, expectedM4aHash);

  // 2) Real PDF streamed in chunks
  const pdf = Buffer.from("%PDF-1.7\n" + "x".repeat(1_500_000) + "\n%%EOF\n");
  const pdfStart = await request(ws, "uploadAttachmentStart", {
    name: "proposal.pdf",
    mimeType: "application/pdf",
    size: pdf.length,
    image: false,
  }, "desktop");
  assert.equal(pdfStart.__lensInvokeResult, true);
  for (let pos = 0; pos < pdf.length; pos += pdfStart.value.chunkSize) {
    const end = Math.min(pdf.length, pos + pdfStart.value.chunkSize);
    const reply = await request(ws, "uploadAttachmentChunk", {
      uploadId: pdfStart.value.uploadId,
      offset: pos,
      base64: pdf.subarray(pos, end).toString("base64"),
    }, "desktop");
    assert.equal(reply.__lensInvokeResult, true);
  }
  const pdfDone = await request(ws, "uploadAttachmentFinish", {
    uploadId: pdfStart.value.uploadId,
  }, "desktop");
  assert.equal(pdfDone.__lensInvokeResult, true);
  assert.ok(pdfDone.value.endsWith("proposal.pdf"));
  assert.deepEqual(fs.readFileSync(pdfDone.value), pdf);

  // 3) Reject > 100 MiB with a clear message
  const tooBig = await request(ws, "uploadAttachmentStart", {
    name: "huge.m4a",
    mimeType: "audio/mp4",
    size: 101 * 1024 * 1024,
    image: false,
  }, "desktop");
  assert.equal(tooBig.__lensInvokeResult, false);
  assert.match(tooBig.message, /100 MB/);

  // 4) Mid-upload disconnect cleans up the partial .part-* file
  const mobileDir = path.join(options.tempRoot, "attachments", "mobile");
  const partialStart = await request(ws, "uploadAttachmentStart", {
    name: "aborted.m4a",
    mimeType: "audio/mp4",
    size: 2 * 1024 * 1024,
    image: false,
  }, "desktop");
  assert.equal(partialStart.__lensInvokeResult, true);
  assert.ok(fs.readdirSync(mobileDir).some(name => name.startsWith(".part-")));
  ws.close();
  await once(ws, "close");
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(fs.readdirSync(mobileDir).some(name => name.startsWith(".part-")), false);
});

test("static transfer traces report only fixed categories and completed byte counts", async t => {
  const { options, socketPath } = await launch(t);
  const log = t.mock.method(console, "info", () => {});
  fs.writeFileSync(path.join(options.dist, "assets/main-abCD1234.css"), "private");
  await get(socketPath, "/lens/?private");
  await get(socketPath, "/lens/assets/main-abCD1234.css?private");
  await get(socketPath, "/lens/assets/private-abCD1234.js");
  const rows = log.mock.calls.filter(c => c.arguments[0] === "lens-static").map(c => JSON.parse(c.arguments[1]));
  assert.deepEqual(rows.map(r => [r.asset, r.status, r.bytes]), [
    ["entry", 200, 9], ["main.css", 200, 7], ["chunk.js", 404, 0],
  ]);
  assert.ok(rows.every(r => r.event === "finish" && r.durationMs >= 0));
  assert(!JSON.stringify(rows).includes("private"));
});

test("mobile upgrade requires the kernel peer to match the live Gateway", {
  skip: process.platform !== "linux",
}, async t => {
  const { verifyGatewayPeer } = require("./mobileGatewayPeer.cjs");
  let expected = -1;
  const { connect } = await launch(t, {
    verifyPeer: socket => verifyGatewayPeer(socket, "/usr/bin/python3", pid => () => pid === expected),
  });
  await assert.rejects(connect());
  expected = process.pid;
  const ws = await connect();
  expected = -1;
  await once(ws, "close");
});

test("owner phone reads the local roster, history and live answers through a restricted subscription", async t => {
  const { createBridgeLiveHost } = require("./bridgeLiveHost.cjs");
  let emit;
  const calls = [];
  const host = createBridgeLiveHost({
    nexusHome: "/fixture",
    load: () => ({ createBridgeLiveClient({ onEvent }) {
      emit = onEvent;
      return {
        start: () => emit({ type: "status", status: { available: true, daemonBootId: "boot" } }),
        request: async (method, params) => {
          calls.push([method, params]);
          if (params.method === "agent.acp.state") return {
            version: 1, backend: "acp", revision: 1, binding: writer,
            session: { configOptions: [{ id: "model", category: "model" }, { id: "other" }] },
          };
          return method === "live.command" ? { callId: params.callId, status: "done", ok: true } : { turns: [] };
        },
        stop() {},
      };
    } }),
  });
  const writer = { agentId: "writer", name: "writer", sessionId: "chat" };
  const { phoneQuestions } = require("./mobileChat.cjs");
  const roster = async () => ({ agents: [writer] });
  const waiting = { requestId: "ask", agentId: "writer", sessionId: "chat", runtimeId: "run", method: "session/request_permission",
    params: { options: [{ optionId: "once", kind: "allow_once" }, { optionId: "forever", kind: "allow_always" }] } };
  const open = [waiting], answered = [];
  class Question {
    static pending = async () => ({ state: "done", value: { ok: true, items: open } });
    constructor(_binding, target) { this.target = target; }
    async answer(payload) { answered.push([this.target, payload]); open.length = 0; return { state: "done", value: { requestId: "ask" } }; }
  }
  const { connect } = await launch(t, { phoneChat: {
    subscribe: host.subscribePhone, request: host.phoneRequest, status: host.getStatus, roster,
    questions: phoneQuestions({ bind: async () => ({ current: () => true }), Question: () => Question, roster }),
  } });
  const ws = await connect();
  t.after(() => { ws.terminate(); host.stop(); });
  ws.send(JSON.stringify({ type: "subscribe", event: "phoneChat" }));
  assert.equal((await receive(ws)).payload.status.available, true);
  assert.deepEqual((await request(ws, "phoneChat.roster")).value, { agents: [writer] });
  const query = params => request(ws, "phoneChat.request", { method: "core.query", params });
  const history = { method: "session.history", params: { agentId: "writer", sessionId: "chat", limitTurns: 20 } };
  assert.deepEqual((await query(history)).value.result.turns, []);
  assert.equal((await query({ method: "send_now" })).value.kind, "forbidden");
  assert.equal((await request(ws, "nexus.unknown")).__lensInvokeResult, false);
  assert.equal((await request(ws, "terminalInput", {}, "desktop")).__lensInvokeResult, false);
  for (const command of ["board.item_get", "board.item_update", "projects.project_doc_write", "comments.entry_append"]) {
    assert.equal((await request(ws, command)).__lensInvokeResult, true, command);
  }
  assert.doesNotMatch((await request(ws, "readWorkspaceImageDataUrl", {}, "desktop")).message, /Unavailable on this phone/);
  assert.match((await request(ws, "workspace.read_binary_file_chunk")).message, /full path/);
  assert.equal(calls.length, 1);
  // The phone hears that its waiting messages have gone out, and only asks about one exact session.
  const waits = { agentId: "writer", name: "writer", expectedSessionId: "chat" };
  assert.equal((await query({ method: "local.sessionQueue.read", params: { ...waits, project: "other" } })).value.ok, true);
  assert.deepEqual(calls.pop(), ["core.query", { method: "local.sessionQueue.read", params: waits }]);
  assert.equal((await query({ method: "local.sessionQueue.read", params: { agentId: "writer" } })).value.kind, "forbidden");
  assert.equal((await query({ method: "local.sessionQueue.mutate", params: { request: waits } })).value.kind, "forbidden");
  emit({ type: "event", event: "live.accounts", data: {} });
  emit({ type: "event", event: "live.piece", data: { sessionId: "chat" } });
  assert.equal((await receive(ws)).payload.event, "live.piece");
  const tap = async method => {
    const frame = await request(ws, "phoneChat.request", {
      method: "live.command", params: { callId: method, method, params: {
        ...writer, expectedSessionId: "chat", clientMessageId: method, text: "hello", model: "local",
      } },
    });
    return frame.value;
  };
  for (const method of ["chat.prompt", "chat.stop", "agent.model"]) {
    assert.equal((await tap(method)).result.status, "done");
  }
  assert.equal((await tap("agent.spawn")).kind, "not_sent");
  const catalog = () => query({ method: "agent.acp.state", params: { agentId: "writer", expectedSessionId: "chat" } });
  assert.deepEqual((await catalog()).value.result.session.configOptions, [{ id: "model", category: "model" }]);
  // What an agent asks reaches the phone, and one valid answer goes back.
  assert.equal((await request(ws, "nexus.hook_requests_watch")).__lensInvokeResult, true);
  for (const command of ["nexus.agent_auto_approve_set", "nexus.agent_config_read"]) {
    assert.equal((await request(ws, command)).__lensInvokeResult, false, command);
  }
  assert.deepEqual((await request(ws, "phoneChat.questions")).value, [waiting]);
  const answer = async (optionId, change) => (await request(ws, "phoneChat.answer", {
    callId: "tap", requestId: "ask", agentId: "writer", sessionId: "chat", ...change,
    payload: { method: waiting.method, runtimeId: "run", outcome: { outcome: "selected", optionId } },
  })).value;
  assert.equal((await answer("forever")).reason, "invalid");
  assert.equal((await answer("once", { agentId: "other" })).reason, "not_local");
  assert.equal((await answer("once", { requestId: "gone" })).reason, "already_settled");
  writer.computer = "linked";
  assert.equal((await answer("once")).reason, "not_local");
  delete writer.computer;
  assert.deepEqual(answered, []);
  assert.equal((await answer("once")).state, "done");
  assert.deepEqual(answered, [[{ requestId: "ask", sessionId: "chat" },
    { method: waiting.method, runtimeId: "run", outcome: { outcome: "selected", optionId: "once" } }]]);
  assert.equal((await answer("once")).reason, "already_settled");
  writer.computer = "linked";
  assert.equal((await catalog()).value.ok, false);
  assert.equal((await tap("chat.prompt")).kind, "not_sent");
  assert.deepEqual(calls.slice(1, 4).map(([, command]) => command.method), ["chat.prompt", "chat.stop", "agent.model"]);
  assert.equal(calls[2][1].params.text, undefined);
});

test("a phone reads the pieces of a PDF or a film and of no other file", async t => {
  const asked = [];
  const { connect, options } = await launch(t, { invoke: async command => { asked.push(command); } });
  const ws = await connect();
  t.after(() => ws.terminate());
  const dir = options.sessionsRoot;
  const box = (kind, ...parts) => {
    const body = Buffer.concat(parts.map(part => Buffer.from(part, "latin1")));
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length + 8);
    head.write(kind, 4, "latin1");
    return Buffer.concat([head, body]).toString("latin1");
  };
  const movie = (brand, holds) => box("ftyp", brand, "\0\0\0\0") + box("mdat", "x".repeat(70_000)) +
    box("moov", box("trak", box("mdia", box("hdlr", "\0".repeat(8), holds, "\0".repeat(12)))));
  const webm = codec => `\x1a\x45\xdf\xa3\x42\x82\x84webm\x86\x85${codec}`;
  const read = (name, body, args = {}) => {
    fs.writeFileSync(path.join(dir, name), body, "latin1");
    return request(ws, "workspace.read_binary_file_chunk", { path: path.join(dir, name), offset: 0, length: 8, ...args });
  };
  for (const [name, body] of [["plan.pdf", "%PDF-1.7 synthetic"], ["clip.mp4", movie("isom", "vide")], ["clip.webm", webm("V_VP9")],
    ["clip.ogv", "OggS\0\x02\x80theora"]]) {
    const answer = await read(name, body);
    assert.equal(answer.__lensInvokeResult, true, name);
    assert.equal(Buffer.from(answer.value.data_base64, "base64").toString("latin1"), body.slice(0, 8), name);
    assert.deepEqual([answer.value.total_bytes, answer.value.eof], [body.length, false], name);
  }
  const rest = await read("plan.pdf", "%PDF-1.7 synthetic", { offset: 8, length: 99 });
  assert.deepEqual([rest.value.size_bytes, rest.value.eof], [10, true]);
  for (const [name, body] of [["still.avif", box("ftyp", "avif", "\0\0\0\0") + box("meta", "\0".repeat(20))], ["still.mp4", box("ftyp", "avif", "\0\0\0\0")],
    ["song.m4a", movie("M4A ", "soun")], ["song.mp4", movie("isom", "soun")], ["song.ogg", "OggS\0\x02\x01vorbis"], ["song.webm", webm("A_OPUS")],
    ["data.db", "SQLite format 3\0"], ["key.pdf", "PRIVATE KEY synthetic"], ["empty.pdf", ""]]) {
    const answer = await read(name, body);
    assert.equal(answer.__lensInvokeResult, false, name);
    assert.match(answer.message, /Only PDF and video files/, name);
  }
  fs.truncateSync(path.join(dir, "plan.pdf"), 50 * 1024 * 1024 + 1);
  assert.match((await request(ws, "workspace.read_binary_file_chunk", { path: path.join(dir, "plan.pdf") })).message, /50 MiB/);
  const long = await read("long.pdf", "%PDF-" + "x".repeat(2 * 1024 * 1024), { length: 9 * 1024 * 1024 });
  assert.equal(long.value.size_bytes, 1024 * 1024);
  assert.deepEqual(asked, []);
});
