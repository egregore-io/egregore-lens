"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { setImmediate: tick } = require("node:timers/promises");
const { createMobilePeer, sanitizeMobileErrorMessage } = require("./mobilePeer.cjs");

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

test("phone DLQ Retry and X run as sends while this peer's ordinary slots are full", async () => {
  const budget = { count: 0, bytes: 0 };
  let free;
  const held = new Promise(resolve => { free = resolve; });
  const calls = [];
  const peer = setup(command => {
    calls.push(command);
    return command.startsWith("nexus.dlq_") ? { count: 1 } : held;
  }, budget);
  for (let i = 0; i < 48; i++) peer.send({ type: "invoke", command: "nexus.members", id: String(i), args: {} });
  peer.call("nexus.dlq_retry");
  peer.call("nexus.dlq_discard");
  await tick();
  assert.deepEqual(calls.filter(command => command !== "nexus.members"), ["nexus.dlq_retry", "nexus.dlq_discard"]);
  assert.deepEqual(peer.sent.map(frame => frame.envelope), [
    { __lensInvokeResult: true, value: { count: 1 } },
    { __lensInvokeResult: true, value: { count: 1 } },
  ]);
  free();
  await tick();
  peer.close();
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

test("decision and project/nerve-center reads throttle in-flight instead of exhausting global budget", async () => {
  const budget = { count: 0, bytes: 0 };
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const active = [];
  const peer = setup(async (command, _args, signal) => {
    active.push({ command, hasSignal: Boolean(signal) });
    await hold;
    return "ok";
  }, budget);
  const commands = [
    "projects.action_decision_get",
    "board.shared_discussions_enabled",
    "projects.action_decisions_list",
    "projects.project_doc_read",
    "projects.get_project",
    "projects.project_activity_list",
    "comments.decision_summaries",
    "projects.project_docs_list",
  ];
  for (let i = 0; i < 48; i++) {
    peer.send({ type: "invoke", id: `r-${i}`, command: commands[i % commands.length], args: { project_id: `p-${i}` } });
  }
  await tick();
  // Safe reads must throttle to 4 concurrent Python calls, never tripping "Mobile bridge is busy."
  assert.equal(active.length, 4);
  assert.equal(budget.count, 4);
  assert.ok(active.every(entry => entry.hasSignal));
  assert.equal(peer.sent.length, 0);
  // Decision reads also reserve a ticket slot while the peer's 48 ordinary slots are full.
  peer.send({ type: "invoke", id: "dec-slot", command: "projects.action_decisions_list", args: { project_id: "p-main" } });
  await tick();
  assert.equal(peer.sent.length, 0);
  release();
  for (let i = 0; i < 20 && peer.sent.length < 49; i++) await tick();
  assert.equal(peer.sent.length, 49);
  assert.ok(peer.sent.every(frame => frame.envelope.__lensInvokeResult === true && frame.envelope.value === "ok"));
  assert.equal(budget.count, 0);
  peer.close();
});

test("sanitizes wire-prefixed, Python, HTTP, and busy errors before replying to mobile clients", async () => {
  assert.equal(
    sanitizeMobileErrorMessage("Error invoking remote method 'lens:invoke': Error: projects.action_item_update: ValueError: Title is required"),
    "Title is required",
  );
  assert.equal(
    sanitizeMobileErrorMessage("nexus.dm_agent: RuntimeError: Agent is offline"),
    "Agent is offline",
  );
  assert.equal(
    sanitizeMobileErrorMessage('HTTP 502 http://127.0.0.1:4100/api/v1/dm: {"detail":{"message":"Relay unreachable"}}'),
    "Relay unreachable",
  );
  assert.equal(
    sanitizeMobileErrorMessage("Mobile bridge is busy."),
    "Your computer is busy right now. Please try again in a moment.",
  );
  assert.equal(
    sanitizeMobileErrorMessage("projects.get_project timed out after 30000ms"),
    "That request timed out. Please try again.",
  );

  const peer = setup(async (command) => {
    if (command === "projects.action_item_update") {
      throw new Error("Error invoking remote method 'lens:invoke': Error: projects.action_item_update: ValueError: Ticket not found");
    }
    const err = new Error("nexus.dm_agent was not admitted");
    err.code = "NOT_ADMITTED";
    throw err;
  });

  peer.send({ type: "invoke", id: "e1", command: "projects.action_item_update", args: {} });
  peer.send({ type: "invoke", id: "e2", command: "nexus.dm_agent", args: {} });
  await tick();

  assert.equal(peer.sent.length, 2);
  assert.deepEqual(peer.sent[0].envelope, { __lensInvokeResult: false, message: "Ticket not found" });
  assert.equal(peer.sent[1].envelope.__lensInvokeResult, false);
  assert.equal(peer.sent[1].envelope.code, "NOT_ADMITTED");
  assert.equal(peer.sent[1].envelope.message, "Your computer couldn't accept that right now. Please try again.");
  assert.doesNotMatch(peer.sent[1].envelope.message, /nexus\.dm_agent/);
  peer.close();
});

test("stamps trusted per-peer observerClientId, blocks direct release, and releases on close", async () => {
  const calls = [];
  const peer = setup(async (command, args) => {
    calls.push({ command, args });
    return { ok: true };
  });

  peer.send({
    type: "invoke",
    id: "obs-1",
    command: "nexus.observe_tail",
    args: { name: "triage", observerClientId: "desktop-1" },
  });
  peer.send({
    type: "invoke",
    id: "park-1",
    command: "nexus.observe_park",
    args: { name: "triage", observerClientId: "spoofed" },
  });
  peer.send({
    type: "invoke",
    id: "rel-spoof",
    command: "nexus.observe_release_client",
    args: { observerClientId: "desktop-1" },
  });
  peer.send({
    type: "invoke",
    id: "prompt-spoof",
    command: "nexus.prompt",
    args: { name: "triage", message: "hi", observerClientId: "spoofed-pin" },
  });
  peer.send({
    type: "invoke",
    id: "steer-spoof",
    command: "nexus.steer",
    args: { name: "triage", message: "pivot", observerClientId: "spoofed-pin" },
  });
  await tick();

  assert.equal(calls.length, 4);
  assert.match(calls[0].args.observerClientId, /^mobile-/);
  assert.equal(calls[1].args.observerClientId, calls[0].args.observerClientId);
  assert.notEqual(calls[0].args.observerClientId, "desktop-1");
  assert.equal(calls[2].command, "nexus.prompt");
  assert.equal(Object.prototype.hasOwnProperty.call(calls[2].args, "observerClientId"), false);
  assert.equal(calls[3].command, "nexus.steer");
  assert.equal(Object.prototype.hasOwnProperty.call(calls[3].args, "observerClientId"), false);
  const spoofReply = peer.sent.find(frame => frame.id === "rel-spoof");
  assert.equal(spoofReply?.envelope?.__lensInvokeResult, false);

  peer.close();
  await tick();
  assert.equal(calls.length, 5);
  assert.equal(calls[4].command, "nexus.observe_release_client");
  assert.deepEqual(calls[4].args, { observerClientId: calls[0].args.observerClientId });
});

test("first RPC diagnostics are connection-scoped, bounded and omit private fields", async t => {
  const log = t.mock.method(console, "info", () => {});
  const peer = setup(async () => ({ secret: "private" }));
  peer.send({type:"ping", connectionId:"c".repeat(32)});
  peer.listen("private");
  for (let i=0; i<10; i++) {
    peer.call(i ? "private.command" : "nexus.members", "private");
    await tick();
  }
  const records = log.mock.calls.map(c => JSON.parse(c.arguments[1]));
  assert.equal(records.filter(r => r.event === "rpc_start").length, 8);
  assert.equal(records.filter(r => r.event === "rpc_result").length, 8);
  assert.equal(records.find(r => r.event === "rpc_start").operation, "nexus.members");
  assert.ok(records.every(r => r.connectionId === "c".repeat(32)));
  assert(!JSON.stringify(records).includes("private"));
});

test("bootstrap traces accept each fixed stage once after the opening ping", t => {
  const log = t.mock.method(console, "info", () => {});
  const peer = setup(async () => ({}));
  const connectionId = "d".repeat(32);
  peer.send({ type: "ping", connectionId, bootStage: "paint" });
  const chat = ["chat_surface_mounted", "first_transcript_rows"];
  for (const bootStage of ["pong", "private", "pong", { private: true }, "css_ready", "paint", ...chat, ...chat]) {
    peer.send({ type: "ping", bootStage, secret: "private" });
  }
  const records = log.mock.calls.map(c => JSON.parse(c.arguments[1]));
  assert.deepEqual(records.filter(r => r.event === "bootstrap").map(r => r.stage), ["pong", "css_ready", "paint", ...chat]);
  assert.ok(records.every(r => r.connectionId === connectionId));
  assert(!JSON.stringify(records).includes("private"));
});

test("registration ACKs beyond RPC eight have a separate bounded, payload-free trace", async t => {
  const log = t.mock.method(console, "info", () => {});
  const peer = setup(async command => ({ ok: command === "lanes.subscribe", snapshot: "private" }));
  peer.send({ type: "ping", connectionId: "d".repeat(32) });
  for (let i = 0; i < 10; i++) {
    peer.call("private.command", "private");
    await tick();
  }
  for (let i = 0; i < 34; i++) {
    const domain = i % 2 ? "bus" : "lanes";
    peer.listen(domain + ":private" + i);
    peer.call(domain + ".subscribe", "private" + i);
    await tick();
  }
  const records = log.mock.calls.map(c => JSON.parse(c.arguments[1]));
  const starts = records.filter(r => r.event === "rpc_start" && r.ordinal > 8);
  const results = records.filter(r => r.event === "rpc_result" && r.ordinal > 8);
  assert.equal(starts.length, 32);
  assert.equal(results.length, 32);
  for (const [i, result] of results.entries()) {
    assert.equal(result.ordinal, 11 + i);
    assert.equal(starts[i].operation, i % 2 ? "bus.subscribe" : "lanes.subscribe");
    assert.equal(result.ack, i % 2 === 0);
    assert.ok(result.peerMs >= starts[i].peerMs && result.elapsedMs >= 0);
  }
  assert(!JSON.stringify(records).includes("private"));
  peer.close();
});

test("foreground and network recovery accept only bounded integer timings", t => {
  const log = t.mock.method(console, "info", () => {});
  for (const [cause, retryMs, handshakeMs] of [
    ["foreground", 0, 86_400_000], ["network", 15, 721], ["network", -1, 86_400_001],
    ["foreground", "private", 0.5],
  ]) {
    const peer = setup(() => assert.fail("Unexpected invoke"));
    peer.send({ type: "ping", previousClose: { code: 1006, cause, retryMs, handshakeMs } });
  }
  assert.deepEqual(log.mock.calls.map(c => JSON.parse(c.arguments[1])), [
    { code: 1006, cause: "foreground", retryMs: 0, handshakeMs: 86_400_000 },
    { code: 1006, cause: "network", retryMs: 15, handshakeMs: 721 },
    { code: 1006, cause: "network" },
    { code: 1006, cause: "foreground" },
  ]);
});

test("a peer without the owner binding cannot assert a role or route phone discussions", async () => {
  const peer = setup(() => assert.fail("unexpected Python invoke"));
  for (const command of ["comments.capabilities", "comments.discussion"]) {
    peer.send({ type: "invoke", id: command, command, args: { role: "owner", operation: "append", args: [] } });
    await tick();
    assert.equal(peer.sent.at(-1).envelope.__lensInvokeResult, false);
  }
  peer.close();
});
