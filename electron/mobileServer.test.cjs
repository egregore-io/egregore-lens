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
const { startMobileServer } = require("./mobileServer.cjs");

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
    dist, tempRoot: path.join(dir, "tmp"), sessionsRoot: dir, timeoutMs: 35000,
    invoke: async (command, args) => ({ command, args }),
  };
  return { dir, socketPath, options };
}

async function launch(t, overrides) {
  const { options, socketPath } = fixture(t);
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

test("off by default; unsafe paths, shared directories and occupied paths fail closed", async t => {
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
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    packageName: "io.egregorelabs.lens.phone",
    sha256CertFingerprint: "90:EF:57:C9:A5:F0:A6:E3:50:9A:82:87:C8:84:4A:71:07:A4:FF:AA:C1:0D:AC:6C:9E:5A:BC:2E:CE:24:41:0D",
  });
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
