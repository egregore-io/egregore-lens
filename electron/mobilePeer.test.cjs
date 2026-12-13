"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { setImmediate: tick } = require("node:timers/promises");
const { createMobilePeer } = require("./mobilePeer.cjs");

function setup(invoke, budget = { count: 0, bytes: 0 }) {
  const ws = new EventEmitter();
  const sent = [];
  const send = frame => ws.emit("message", Buffer.from(JSON.stringify(frame)), false);
  Object.assign(ws, { OPEN: 1, readyState: 1, bufferedAmount: 0, send: data => sent.push(JSON.parse(data)) });
  const peer = createMobilePeer(ws, { invoke }, budget);
  return {
    ...peer, sent, send, ws,
    listen: event => send({ type: "subscribe", event }),
    call: (command, channel_id) => send({ type: "invoke", id: command, command, args: { channel_id } }),
  };
}

test("voice traces project only known stages and correlation metadata", t => {
  const logs = t.mock.method(console, "info", () => {});
  const peer = setup(() => {});
  peer.send({type:"ping", connectionId:"a".repeat(32)});
  for (const stage of ["upload", "private"]) {
    peer.send({type:"ping", voice:{id:"b".repeat(32), at:123, stage, text:"private"}});
  }
  const output = logs.mock.calls.map(call => call.arguments.join(" ")).join("\n");
  assert.match(output, /upload/);
  assert.doesNotMatch(output, /private/);
  peer.close();
});

test("an old peer cannot starve history; closing cancels only its reads", async () => {
  const budget = { count: 0, bytes: 0 };
  let finish;
  const work = new Promise(resolve => { finish = resolve; });
  const calls = [];
  const a = setup((command, args, signal) => {
    calls.push({ command, signal });
    return work;
  }, budget);
  for (let i = 0; i < 47; i++) a.send({ type: "invoke", command: "nexus.session_transcript", id: String(i), args: {} });
  a.call("projects.action_item_update");
  a.call("nexus.prompt");
  await tick();
  const b = setup(async () => "new history", budget);
  b.call("nexus.session_transcript");
  await tick();
  expectHistory(b);
  a.close();
  assert.equal(calls.filter(c => c.signal?.aborted).length, 4);
  assert.deepEqual(calls.filter(c => !c.signal).map(c => c.command), ["projects.action_item_update", "nexus.prompt"]);
  b.call("nexus.session_transcript");
  await tick();
  expectHistory(b);
  finish();
  await tick();
  assert.equal(calls.length, 6, "the other 43 disconnected reads never reached Python");
  assert.equal(budget.count, 0);
  function expectHistory(peer) { assert.equal(peer.sent.at(-1).envelope.value, "new history"); }
});

test("one ticket detail view fits across peers during a burst without holding sends", async () => {
  const budget = { count: 0, bytes: 0 };
  let free;
  const held = new Promise(resolve => { free = resolve; });
  const writer = setup(() => held, budget);
  for (let i = 0; i < 48; i++) writer.send({ type: "invoke", command: "nexus.members", id: String(i), args: {} });
  const phone = setup(async () => "ok", budget);
  for (const command of ["projects.action_item_associations_list", "projects.action_item_updates_list",
    "comments.threads_list", "nexus.prompt"]) phone.call(command);
  writer.call("comments.threads_list");
  await tick();
  assert.equal(writer.sent.length, 0);
  assert.equal(budget.count, 4);
  assert.equal(phone.sent.length, 4);
  for (const reply of phone.sent) assert.equal(reply.envelope.value, "ok");
  phone.call("comments.threads_list");
  await tick();
  assert.equal(phone.sent[4].envelope.value, "ok");
  free();
  await tick();
  assert.equal(budget.count, 0);
});

test("logs bounded recovery codes, never client-supplied text or user data", t => {
  const info = t.mock.method(console, "info", () => {});
  const peer = setup(() => assert.fail("Unexpected invoke"));
  peer.send({ type: "ping", previousClose: { code: 1011, cause: "socket", message: "private" } });
  peer.send({ type: "ping", previousClose: { code: 4001, cause: "private" } });
  assert.equal(info.mock.calls.length, 1);
  assert.deepEqual(JSON.parse(info.mock.calls[0].arguments[1]), { code: 1011, cause: "socket" });
  assert.equal(peer.sent.length, 2);
});

test("traces one phone connection through recovery and desktop close with no raw text", t => {
  const log = t.mock.method(console, "info", () => {});
  const peer = setup(() => assert.fail("Unexpected invoke"));
  const connectionId = "a1".repeat(16);
  const previousClose = { connectionId: "b2".repeat(16), code: 1006, cause: "socket",
    ageMs: 63001, closedAt: 1765400000000, backgrounded: true, networkChanged: false,
    hidden: false, wasClean: false };
  peer.send({ type: "ping", connectionId, previousClose: { ...previousClose, reason: "private" } });
  peer.send({ type: "ping", connectionId: "private" });
  peer.ws.emit("close", 1006, Buffer.from("private"));
  const records = log.mock.calls.map(c => JSON.parse(c.arguments[1]));
  assert.deepEqual(records.map(r => r.event), ["open", "close"]);
  assert.deepEqual(records[0].previousClose, previousClose);
  assert.ok(records.every(r => r.connectionId === connectionId && r.hop === "desktop"));
  assert.equal(records[1].cause, "socket");
  assert.equal(records[1].code, 1006);
  assert(!JSON.stringify(records).includes("private"));
});

test("foreground probe stays local to this socket", () => {
  const peer = setup(() => assert.fail("Should not invoke the backend"));
  peer.send({ type: "ping" });
  assert.deepEqual(peer.sent, [{ type: "pong" }]);
});

for (const domain of ["bus", "lanes"]) {
  test(`${domain}: mobile peers never share each other's or the desktop's backend channel`, async () => {
    const calls = [];
    const invoke = async (command, args) => {
      calls.push([command, args.channel_id]);
      return { ok: true, channel: domain + ":" + args.channel_id };
    };
    const first = setup(invoke);
    const second = setup(invoke);
    const channel = domain + ":same";
    for (const peer of [first, second]) {
      peer.listen(channel);
      peer.call(domain + ".subscribe", "same");
      await tick();
      assert.equal(peer.sent[0].envelope.value.channel, channel);
    }
    const a = calls[0][1];
    const b = calls[1][1];
    assert.equal(new Set(["same", a, b]).size, 3);
    for (const peer of [first, second]) {
      peer.publish(channel, "desktop");
      peer.publish(domain + ":" + a, "first");
      peer.publish(domain + ":" + b, "second");
    }
    assert.deepEqual(first.sent.slice(1), [{ type: "event", event: channel, payload: "first" }]);
    assert.deepEqual(second.sent.slice(1), [{ type: "event", event: channel, payload: "second" }]);
    first.close();
    second.call(domain + ".unsubscribe", "same");
    await tick();
    second.close();
    assert.deepEqual(calls.slice(2), [[domain + ".unsubscribe", a], [domain + ".unsubscribe", b]]);
  });

  test(`${domain}: retiring a peer while subscribe is in flight releases the late registration`, async () => {
    let finish;
    const ack = new Promise(resolve => { finish = resolve; });
    const calls = [];
    const peer = setup(async (command, args) => {
      calls.push([command, args.channel_id]);
      return ack;
    });
    peer.listen(domain + ":c");
    peer.call(domain + ".subscribe", "c");
    peer.close();
    finish({ ok: true });
    await tick();
    assert.deepEqual(calls.slice(1), [[domain + ".unsubscribe", calls[0][1]]]);
    assert.deepEqual(peer.sent, []);
  });
}
