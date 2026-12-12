"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { setImmediate: tick } = require("node:timers/promises");
const { createMobilePeer } = require("./mobilePeer.cjs");

function setup(invoke) {
  const ws = new EventEmitter();
  const sent = [];
  const send = frame => ws.emit("message", Buffer.from(JSON.stringify(frame)), false);
  Object.assign(ws, { OPEN: 1, readyState: 1, bufferedAmount: 0, send: data => sent.push(JSON.parse(data)) });
  const peer = createMobilePeer(ws, { invoke }, { count: 0, bytes: 0 });
  return {
    ...peer, sent, send,
    listen: event => send({ type: "subscribe", event }),
    call: (command, channel_id) => send({ type: "invoke", id: command, command, args: { channel_id } }),
  };
}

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
