"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { EventEmitter, once } = require("node:events");
const { test } = require("node:test");
const { createMobilePeer } = require("./mobilePeer.cjs");

const history = "nexus.session_transcript";
const args = { sessionId: "fixture" };
const revision = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const seed = { v: 1, base: null };
const rows = Array.from({ length: 60 }, (_, id) => ({ id, body: "old row ".repeat(50) }));

function peer(invoke, budget = { count: 0, bytes: 0 }) {
  const ws = new EventEmitter();
  Object.assign(ws, {
    OPEN: 1, readyState: 1, bufferedAmount: 0,
    send(data) {
      const frame = JSON.parse(data);
      ws.emit(frame.id, frame);
    },
  });
  const api = createMobilePeer(ws, { invoke }, budget);
  return {
    close: api.close,
    async read(replica, overrides = {}) {
      const request = { id: "r", type: "invoke", command: history, args, replica, ...overrides };
      const frame = once(ws, request.id);
      ws.emit("message", Buffer.from(JSON.stringify(request)), false);
      return (await frame)[0];
    },
  };
}

test("phones cannot invoke local installation controls or read sign-in material", async () => {
  const calls = [];
  const phone = peer(async command => { calls.push(command); });
  for (const command of ["nexus.harness_installations", "nexus.harness_install_action",
    "nexus.opencode_keys", "nexus.opencode_key_check", "nexus.opencode_key_save", "nexus.opencode_key_remove"]) {
    const denied = await phone.read(null, { command, args: { kind: "claude", action: "start" } });
    assert.match(denied.envelope.message, /on your computer/);
  }
  assert.deepEqual(calls, []);
  phone.close();
});

test("registry replicas transfer only changed models and deny phone settings edits", async () => {
  let value = { models: ["whisper", "kokoro"].map(name => ({
    name, type: "speech", enabled: true, location: "node", revision: "a".repeat(64),
  })) };
  const calls = [];
  const phone = peer(async command => { calls.push(command); return value; });
  const request = { command: "nexus.model_registry", args: {} };
  const initial = await phone.read(seed, request);
  assert.equal(initial.replica?.revision, revision(value));
  const changed = { ...value.models[1], enabled: false, revision: "b".repeat(64) };
  value = { models: [value.models[0], changed] };
  const delta = await phone.read({ v: 1, base: initial.replica.revision }, request);
  assert.deepEqual(delta.replica.ops, [[["models"], 1, 1, [changed]]]);
  const denied = await phone.read(null, { command: "nexus.voice_configure", args: {} });
  assert.match(denied.envelope.message, /desktop/);
  const legacy = await phone.read(null, { command: "nexus.voice_models", args: {} });
  assert.deepEqual(legacy.envelope.value.models, [
    {name:"whisper", type:"speech", keyRef:null},
    {name:"kokoro", type:"speech", keyRef:"secret://disabled"},
  ]);
  assert.deepEqual(calls, Array(3).fill(request.command));
});

test("reconnect: reads are authoritative; unchanged, appended and shifted histories omit old rows", async () => {
  const budget = { count: 0, bytes: 0 };
  let calls = 0;
  let value = { events: rows, seq: rows.length };
  const invoke = async (command, payload) => {
    calls++;
    assert.equal(command, history);
    assert.deepEqual(payload, args);
    return value;
  };
  const first = peer(invoke, budget);
  const initial = await first.read(seed);
  assert.deepEqual(initial.envelope.value, value);
  assert.deepEqual(initial.replica, { v: 1, revision: revision(value) });
  first.close();
  const next = peer(invoke, budget);
  const old = { v: 1, base: initial.replica.revision };
  const same = await next.read(old);
  assert.deepEqual(same.envelope, { __lensInvokeResult: true, value: null });
  assert.deepEqual(same.replica, { ...old, revision: old.base, ops: [] });
  const tail = { id: 60, body: "New row" };
  value = { events: [...rows, tail], seq: 61 };
  const append = await next.read(old);
  assert.equal(append.replica.revision, revision(value));
  assert.deepEqual(append.replica.ops, [[["events"], 60, 0, [tail]], [["seq"], 61]]);
  value = { events: [...rows.slice(1), tail], seq: 61 };
  const shift = await next.read(old);
  assert.equal(shift.replica.base, old.base);
  assert.ok(JSON.stringify(shift).length < 500);
  const copy = structuredClone(rows);
  for (const [[key], start, count, items] of shift.replica.ops) {
    if (key === "events") copy.splice(start, count, ...items);
  }
  assert.deepEqual(copy, value.events);
  assert.equal(calls, 4);
});

test("missing or differently scoped baselines never elide authorized data; failures never use stale data", async () => {
  const invoke = async () => rows;
  const a = peer(invoke);
  const old = { v: 1, base: revision(rows) };
  await a.read(seed);
  for (const reply of [
    await a.read(old, { args: { sessionId: "different" } }),
    await a.read(old, { command: "nexus.thread_history" }),
    await peer(invoke).read(old),
  ]) {
    assert.deepEqual(reply.envelope.value, rows);
    assert.deepEqual(reply.replica, { v: 1, revision: old.base });
  }
  const failure = await peer(async () => { throw new Error("Denied"); }).read(old);
  assert.deepEqual(failure.envelope, { __lensInvokeResult: false, message: "Denied" });
  assert.equal(failure.replica, undefined);
});

test("legacy requests, invalid hints, and mutations retain the original IPC envelope", async () => {
  const a = peer(async () => rows);
  for (const reply of [
    await a.read(undefined), await a.read({ v: 2, base: null }), await a.read({ v: 1, base: "invalid" }),
    await a.read(seed, { command: "nexus.prompt" }),
  ]) {
    assert.deepEqual(reply, { id: "r", type: "result", envelope: { __lensInvokeResult: true, value: rows } });
  }
});

test("a missing key replaces only its branch using the new response", async () => {
  let value = { events: rows, meta: { prior: "removed", pending: true } };
  const a = peer(async () => value);
  const { replica } = await a.read(seed);
  value = { events: rows, meta: { pending: false } };
  const next = await a.read({ v: 1, base: replica.revision });
  assert.deepEqual(next.replica.ops, [[["meta"], { pending: false }]]);
  assert.equal(JSON.stringify(next).includes("removed"), false);
});

test("eviction, indexing limits, and expensive patches degrade to full values", async () => {
  let value = rows;
  const a = peer(async () => value);
  const old = { v: 1, base: (await a.read(seed)).replica.revision };
  value = [{ id: "small" }];
  const small = await a.read(old);
  assert.deepEqual(small.envelope.value, value);
  assert.equal(small.replica.ops, undefined);
  for (let i = 0; i < 96; i++) await a.read(seed, { args: { i } });
  value = rows;
  const evicted = await a.read(old);
  assert.deepEqual(evicted.envelope.value, rows);
  assert.equal(evicted.replica.base, undefined);
  value = Array(9000).fill(0);
  const oversized = await a.read(seed);
  assert.deepEqual(oversized.envelope.value, value);
  assert.equal(oversized.replica, undefined);
});

test("a send does not wait for a pending opted-in read", async () => {
  let resolve;
  const read = new Promise(done => { resolve = done; });
  const a = peer(async command => command === history ? read : "sent");
  const pending = a.read(seed);
  const send = await a.read(undefined, { command: "nexus.dm", id: "send" });
  assert.equal(send.envelope.value, "sent");
  resolve(rows);
  assert.equal((await pending).replica.revision, revision(rows));
});

test("a live tail comes whole once; after that only what differs, also from another mount", async () => {
  let events = rows;
  const phone = peer(async () => ({ live: true, events }));
  const tail = { command: "nexus.observe_tail" };
  const chat = { name: "River", agentId: "a", sessionId: "s", gateway: "https://fixture.invalid" };
  const first = await phone.read(seed, { ...tail, args: { ...chat, observerEpoch: 1 } });
  assert.deepEqual(first.envelope.value.events, rows);
  events = [...rows.slice(1), { id: 60, body: "new" }];
  const next = await phone.read({ v: 1, base: first.replica.revision }, { ...tail, args: { ...chat, observerEpoch: 2, withSubmissions: true } });
  assert.equal(next.envelope.value, null);
  assert.deepEqual(next.replica.ops, [[["events"], 0, 1, []], [["events"], 59, 0, [{ id: 60, body: "new" }]]]);
  const other = await phone.read({ v: 1, base: first.replica.revision }, { ...tail, args: { ...chat, sessionId: "t" } });
  assert.equal(other.envelope.value.events.length, 60);
  phone.close();
});
