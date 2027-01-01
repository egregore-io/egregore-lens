const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createStreamPortBridge } = require("./streamPortBridge.cjs");

function fakePort() {
  const ee = new EventEmitter();
  return {
    posted: [],
    started: false,
    closed: false,
    on: ee.on.bind(ee),
    emitMessage: (data) => ee.emit("message", { data }),
    postMessage(msg) { this.posted.push(msg); },
    start() { this.started = true; },
    close() { this.closed = true; },
  };
}

function fakeWindow() {
  const ee = new EventEmitter();
  const sent = [];
  return {
    sent,
    isDestroyed: () => false,
    once: ee.once.bind(ee),
    removeListener: ee.removeListener.bind(ee),
    listenerCount: () => ee.listenerCount("closed"),
    close: () => ee.emit("closed"),
    webContents: {
      postMessage: (channel, msg, ports) => sent.push({ channel, msg, ports }),
    },
  };
}

test("streamPortBridge forwards events straight over port1 and enforces invoke allowlist", async () => {
  const port1 = fakePort();
  const port2 = fakePort();
  const invoked = [];
  const bridge = createStreamPortBridge({
    channelFactory: () => ({ port1, port2 }),
    invoke: async (cmd, args) => {
      invoked.push([cmd, args]);
      return { rows: [{ id: "r1" }] };
    },
  });

  const win = fakeWindow();
  bridge.attach(win);
  assert.equal(port1.started, true);
  assert.equal(win.sent.length, 1);
  assert.equal(win.sent[0].channel, "lens:stream-port");
  assert.equal(win.sent[0].ports[0], port2);

  // Direct event forwarding never calls win.webContents.postMessage again.
  assert.equal(bridge.forwardEvent("nexus:session-stream:upsert", { id: "u1" }), 1);
  assert.equal(win.sent.length, 1);
  assert.deepEqual(port1.posted[0], { type: "event", event: "nexus:session-stream:upsert", payload: { id: "u1" } });

  // Allowlisted read command invokes and replies straight over port1.
  port1.emitMessage({ type: "invoke", id: 7, cmd: "nexus.observe_tail", args: { lane: "a" } });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(invoked, [["nexus.observe_tail", { lane: "a" }]]);
  assert.deepEqual(port1.posted[1], { type: "invoke-reply", id: 7, ok: true, value: { rows: [{ id: "r1" }] } });

  // Disallowed command is rejected without calling invoke.
  port1.emitMessage({ type: "invoke", id: 8, cmd: "shell.exec", args: {} });
  assert.equal(invoked.length, 1);
  assert.deepEqual(port1.posted[2], { type: "invoke-reply", id: 8, ok: false, error: "command_not_allowed:shell.exec" });

  // Bare chat_cache_read maps to nexus.chat_cache_read at the Electron boundary.
  port1.emitMessage({ type: "invoke", id: 9, cmd: "chat_cache_read", args: { conversationKey: "c1" } });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(invoked[1], ["nexus.chat_cache_read", { conversationKey: "c1" }]);
  assert.deepEqual(port1.posted[3], { type: "invoke-reply", id: 9, ok: true, value: { rows: [{ id: "r1" }] } });

  // Reattaching replaces the old port and removes the stale closed listener.
  bridge.attach(win);
  assert.equal(win.listenerCount(), 1);
  assert.equal(port1.closed, true);

  // Window close detaches and closes the current port.
  win.close();
  assert.equal(bridge.size(), 0);
  assert.equal(win.listenerCount(), 0);
});

test("retiring the window or replacing a session during signing blocks the old command", async () => {
  const { Agent, permits } = await import("@egregore/nexus-sdk/objects");
  const { nexusWindows } = require("./nexusPort.cjs");
  const sender = new (require("node:events").EventEmitter)();
  sender.mainFrame = {};
  sender.isDestroyed = () => false;
  const event = { sender, senderFrame: sender.mainFrame };
  let nodeId = "local", connections = 0, writes = 0, sessionId = "first", signing, release;
  const windows = nexusWindows(async () => {
    connections++;
    return { daemonBootId: "boot", nodeId, capabilities: [], transport: {
      async write(bytes, options) {
        const call = JSON.parse(new TextDecoder().decode(bytes));
        if (options.operator) return Buffer.from(JSON.stringify({
          nodeId, daemonBootId: "stream", livePosition: { bootId: "stream", liveSeq: 1 },
          agents: [{ agentId: "id", name: "worker", sessionId }],
        }));
        if (!options.authorize(call)) throw Object.assign(new Error(), { state: "not_reached" });
        signing();
        await new Promise(resolve => { release = resolve; });
        if (!options.current() || !options.authorize(call)) throw Object.assign(new Error(), { state: "not_reached" });
        writes++;
        return Buffer.from(JSON.stringify({ ok: true, status: "done", result: null, callId: call.params.callId }));
      },
    } };
  }, () => ({ Agent, permits }));
  const host = await windows.hostBinding();
  for (const change of ["session", "scope", "none"]) {
    const grant = await windows.grant(event, "boot", () => true);
    const send = bytes => windows.dispatch(event, grant.generation, bytes);
    const binding = { ...grant, current: () => true, signal: new AbortController().signal, transport: { write: send } };
    const roster = await Agent.list(binding);
    const agent = new Agent(binding, roster.value.agents[0]);
    const started = new Promise(resolve => { signing = resolve; });
    const stop = agent.stop();
    await started;
    if (change === "session") {
      sessionId = "replacement";
      assert.equal((await Agent.list(binding)).state, "done");
    }
    if (change === "scope") windows.revoke(event);
    release();
    assert.equal((await stop).state === "done", change === "none");
    assert.equal(await send(Buffer.from('{"mode":"command","kind":"notification.send"}')), "not_reached");
  }
  assert.equal(connections, 1);
  assert.equal(writes, 1);
  assert.equal(host.current(), true);
  windows.reset();
  assert.equal(host.current(), false);
  nodeId = null;
  const grant = await windows.grant(event, "boot", () => true);
  const binding = { ...grant, current: () => true, signal: new AbortController().signal,
    transport: { write: bytes => windows.dispatch(event, grant.generation, bytes) } };
  const roster = await Agent.list(binding);
  assert.equal(roster.state, "done");
  assert.equal(await windows.dispatch(event, grant.generation, Buffer.from(JSON.stringify({
    mode: "query", method: "live.command", params: { callId: "stop", method: Agent.stopMethod,
      params: { agentId: "id", sessionId } },
  }))), "not_reached");
  assert.equal(writes, 1);
  windows.reset();
});

test("retiring a main-frame scope rejects a profile read still awaiting connection", async () => {
  const { nexusWindows } = require("./nexusPort.cjs");
  const sender = new (require("node:events").EventEmitter)();
  sender.mainFrame = {};
  sender.isDestroyed = () => false;
  const event = { sender, senderFrame: sender.mainFrame };
  let ready;
  const windows = nexusWindows(() => new Promise(resolve => { ready = resolve; }));
  let reads = 0;
  const read = () => windows.readLocal(event, () => ++reads);
  const pending = read();
  windows.revoke(event);
  ready({ daemonBootId: "boot" });
  await assert.rejects(pending, /Inactive window/);
  assert.equal(await read(), 1);
  assert.equal(sender.listenerCount("destroyed"), 0);
});

test("Me.read and ScriptIdentity run through both window grants and readLocal on one shared connection", async () => {
  const { Agent, Me, ScriptIdentity, permits } = await import("@egregore/nexus-sdk/objects");
  const { nexusWindows } = require("./nexusPort.cjs");
  const sender = new (require("node:events").EventEmitter)();
  sender.mainFrame = {};
  sender.isDestroyed = () => false;
  const event = { sender, senderFrame: sender.mainFrame };
  let connections = 0;
  const observed = [];
  const windows = nexusWindows(async () => {
    connections++;
    return {
      daemonBootId: "boot-me",
      nodeId: "node-local",
      capabilities: [],
      transport: {
        async write(bytes, options) {
          const call = JSON.parse(new TextDecoder().decode(bytes));
          if (options.authorize && !options.authorize(call, [])) {
            throw Object.assign(new Error("not_reached"), { state: "not_reached" });
          }
          observed.push([call.method, options.operator]);
          if (call.method === "owner.profile.get") {
            return Buffer.from(JSON.stringify({
              ownerId: "h_owner_1",
              name: "operator",
              email: "owner@example.com",
              shareEmailWithPeers: false,
              updatedAtMs: 1_797_000_000_000,
            }));
          }
          if (call.method === "metadata.get" && call.params.entity === "agent" && call.params.id === "h_owner_1") {
            return Buffer.from(JSON.stringify({
              entity: "agent",
              id: "h_owner_1",
              metadata: { displayName: "Owner Name", email: "ignored-public@example.com" },
              revision: 3,
              etag: "rev-3",
            }));
          }
          if (call.method === "local.system.list") {
            return Buffer.from(JSON.stringify([
              {
                agentId: "a_script_1",
                name: "nightly-watch",
                owner: "Supervisor",
                state: "active",
                fingerprint: { path: "/usr/local/bin/nightly-watch.py", sha256: "abc12345" },
                lastSeenAt: 1_797_000_100_000,
                createdAt: 1_796_000_000_000,
              },
            ]));
          }
          if (call.method === "local.system.show" && call.params.name === "nightly-watch") {
            return Buffer.from(JSON.stringify({
              agentId: "a_script_1",
              name: "nightly-watch",
              owner: "Supervisor",
              state: "active",
              fingerprint: { path: "/usr/local/bin/nightly-watch.py", sha256: "abc12345" },
              lastSeenAt: 1_797_000_100_000,
              createdAt: 1_796_000_000_000,
              activity: [{ event: "tier_set", at: 1_796_500_000_000, from: "agent" }],
            }));
          }
          throw Object.assign(new Error("unexpected"), { state: "refused" });
        },
      },
    };
  }, () => ({ Agent, Me, ScriptIdentity, permits }));

  const grant = await windows.grant(event, "boot-me", () => true);
  const send = bytes => windows.dispatch(event, grant.generation, bytes);
  const binding = { ...grant, current: () => true, signal: new AbortController().signal, transport: { write: send } };

  const profile = await Me.read(binding);
  assert.equal(profile.state, "done");
  assert.equal(profile.value.ownerId, "h_owner_1");
  assert.equal(profile.value.displayName, "Owner Name");
  assert.equal(profile.value.email, "owner@example.com");
  assert.equal(profile.value.revision, 3);

  const scripts = await ScriptIdentity.listDetailed(binding);
  assert.equal(scripts.state, "done");
  assert.equal(scripts.value.length, 1);
  assert.equal(scripts.value[0].name, "nightly-watch");
  assert.deepEqual(scripts.value[0].activity, [{ event: "tier_set", at: 1_796_500_000_000, from: "agent" }]);

  // Window metadata reads through permitsMe must stay strictly scoped to h_* owner IDs.
  const disallowed = await send(Buffer.from(JSON.stringify({
    mode: "query",
    method: "metadata.get",
    params: { entity: "agent", id: "a_other" },
  })));
  assert.equal(disallowed, "not_reached");

  // Trusted main-process reads share the exact same Nexus connection.
  const mainProfile = await windows.readLocal(event, localBinding => Me.read(localBinding));
  assert.equal(mainProfile.state, "done");
  assert.equal(mainProfile.value.email, "owner@example.com");

  const mainScripts = await windows.readLocal(event, localBinding => ScriptIdentity.list(localBinding));
  assert.equal(mainScripts.state, "done");
  assert.equal(mainScripts.value[0].name, "nightly-watch");

  assert.equal(connections, 1);
  assert.deepEqual(observed, [
    ["owner.profile.get", true],
    ["metadata.get", true],
    ["local.system.list", true],
    ["local.system.show", true],
    ["owner.profile.get", true],
    ["metadata.get", true],
    ["local.system.list", true],
  ]);
});

test("a launch requires a launchable local program and the same roster through signing", async () => {
  const sdk = await import("@egregore/nexus-sdk/objects");
  const { nexusWindows } = require("./nexusPort.cjs");
  const sender = Object.assign(new (require("node:events").EventEmitter)(), { mainFrame: {}, isDestroyed: () => false });
  const event = { sender, senderFrame: sender.mainFrame };
  const sent = [];
  let replace;
  const windows = nexusWindows(async () => ({
    daemonBootId: "boot", nodeId: "local", capabilities: [],
    transport: { async write(bytes, options) {
      const call = JSON.parse(new TextDecoder().decode(bytes));
      const reply = value => Buffer.from(JSON.stringify(value));
      if (call.method === sdk.Agent.roster) return reply({
        nodeId: "local", daemonBootId: "live", livePosition: { bootId: "live", liveSeq: 1 },
        agents: [{ agentId: "id", name: "worker", sessionId: "session" }],
      });
      if (call.method === sdk.Program.availabilityMethod) return reply({
        checkedAtMs: 1, harnesses: [{ kind: "codex", installed: true, signedInState: "signed_in",
          version: null, launchable: { headed: false, headless: true } }],
      });
      if (replace) await replace();
      if (!options.authorize(call)) throw Object.assign(new Error(), { state: "not_reached" });
      sent.push(call.params.method);
      return reply({ ok: true, status: "done", callId: call.params.callId, result: { sessionId: call.params.params.sessionId ?? "new" } });
    } },
  }), () => sdk);
  const grant = await windows.grant(event, "boot", () => true);
  const binding = { ...grant, signal: new AbortController().signal, current: () => true, transport: {
    async write(bytes) {
      const reply = await windows.dispatch(event, grant.generation, bytes);
      if (typeof reply === "string") throw Object.assign(new Error(), { state: reply });
      return reply;
    },
  } };
  const start = headless => sdk.Agent.start(binding, { kind: "codex", headless });
  assert.equal((await start(true)).state, "not_reached");
  const roster = await sdk.Agent.list(binding);
  assert.equal((await start(false)).state, "not_reached");
  assert.equal((await start(true)).state, "done");
  const agent = new sdk.Agent(binding, roster.value.agents[0]);
  assert.equal((await agent.resume()).state, "done");
  replace = () => sdk.Agent.list(binding);
  assert.equal((await start(true)).state, "not_reached");
  assert.equal((await agent.resume()).state, "not_reached");
  assert.deepEqual(sent, [sdk.Agent.startMethod, sdk.Agent.resumeMethod]);
  windows.reset();
});

async function loadSdkObjects() {
  return await import("@egregore/nexus-sdk/objects");
}

function makeFakeWindowEvent() {
  const sender = new (require("node:events").EventEmitter)();
  sender.mainFrame = {};
  sender.isDestroyed = () => false;
  return { sender, senderFrame: sender.mainFrame };
}

function makeWindowBinding(windows, event, grant) {
  return {
    ...grant,
    current: () => true,
    signal: new AbortController().signal,
    transport: {
      async write(bytes) {
        const res = await windows.dispatch(event, grant.generation, bytes);
        if (res === "not_reached" || res === "unknown") {
          throw Object.assign(new Error(res), { state: res });
        }
        if (res && typeof res === "object" && !(res instanceof Uint8Array) && typeof res.reason === "string") {
          throw Object.assign(new Error(res.reason), { state: "refused" });
        }
        return res;
      },
    },
  };
}

test("nexusWindows enforces per-window Account bindings, stale-signing checks, and cross-window isolation", async () => {
  const sdk = await loadSdkObjects();
  const { Agent, Account } = sdk;
  const { nexusWindows } = require("./nexusPort.cjs");

  const winA = makeFakeWindowEvent();
  const winB = makeFakeWindowEvent();
  let nodeId = "local-node";
  let removalRev = "rev-1";
  let pauseNextMutation = false;
  let onPaused = null;
  let releasePaused = null;
  let holdAccountList = false;
  let releaseAccountList = null;
  let holdAccountGet = false;
  let releaseAccountGet = null;
  let failAccountGet = false;
  const committedWrites = [];

  const windows = nexusWindows(async () => ({
    daemonBootId: "boot-acct",
    nodeId,
    capabilities: [],
    transport: {
      async write(bytes, options) {
        const call = JSON.parse(new TextDecoder().decode(bytes));
        if (!options.authorize(call)) throw Object.assign(new Error(), { state: "not_reached" });
        if (options.operator) {
          if (call.method === Agent.roster) {
            return Buffer.from(JSON.stringify({
              nodeId,
              daemonBootId: "stream-1",
              livePosition: { bootId: "stream-1", liveSeq: 1 },
              agents: [{ agentId: "a_builder", name: "builder", sessionId: "s_1" }],
            }));
          }
          if (call.method === Account.listMethod) {
            if (holdAccountList) {
              holdAccountList = false;
              await new Promise(resolve => { releaseAccountList = resolve; });
            }
            return Buffer.from(JSON.stringify({
              accounts: [{ id: "acct_1", label: "Primary", harness: "codex" }],
              providerAvailable: true,
              canRemove: true,
            }));
          }
          if (call.method === Account.getMethod) {
            if (holdAccountGet) {
              holdAccountGet = false;
              await new Promise(resolve => { releaseAccountGet = resolve; });
            }
            if (failAccountGet) {
              throw Object.assign(new Error("account not found"), { state: "refused" });
            }
            return Buffer.from(JSON.stringify({
              account: { id: call.params.id, label: "Primary", harness: "codex" },
            }));
          }
          if (call.method === Account.removalMethod) {
            return Buffer.from(JSON.stringify({
              removable: true,
              revision: removalRev,
              agents: [],
            }));
          }
          if (call.method === Account.loginHarnessesMethod) {
            return Buffer.from(JSON.stringify({
              harnesses: [{ harness: "codex", label: "Codex", modes: ["device_code"], defaultMode: "device_code" }],
            }));
          }
          if (call.method === Account.loginStatusMethod) {
            return Buffer.from(JSON.stringify({
              loginId: call.params.loginId,
              state: "pending",
              harness: "codex",
              mode: "device_code",
              accountId: "acct_1",
              expiresAt: "2026-12-30T14:00:00Z",
            }));
          }
          throw new Error(`unexpected operator query ${call.method}`);
        }

        if (pauseNextMutation) {
          pauseNextMutation = false;
          onPaused?.();
          await new Promise(resolve => { releasePaused = resolve; });
        }
        if (!options.current() || !options.authorize(call)) {
          throw Object.assign(new Error(), { state: "not_reached" });
        }
        const inner = call.params.method;
        committedWrites.push({ inner, params: call.params.params });
        if (inner === Account.renameMethod) {
          return Buffer.from(JSON.stringify({
            ok: true, status: "done", callId: call.params.callId,
            result: { account: { id: call.params.params.id, label: call.params.params.label } },
          }));
        }
        if (inner === Account.attachMethod) {
          return Buffer.from(JSON.stringify({
            ok: true, status: "done", callId: call.params.callId,
            result: { attachments: { byHarness: { codex: call.params.params.accountId } } },
          }));
        }
        if (inner === Account.loginStartMethod) {
          return Buffer.from(JSON.stringify({
            ok: true, status: "done", callId: call.params.callId,
            result: {
              loginId: "login_win_a",
              state: "pending",
              harness: "codex",
              mode: "device_code",
              accountId: call.params.params.accountId ?? "acct_1",
              expiresAt: "2026-12-30T14:00:00Z",
            },
          }));
        }
        if (inner === Account.loginCancelMethod) {
          return Buffer.from(JSON.stringify({
            ok: true, status: "done", callId: call.params.callId,
            result: {
              loginId: call.params.params.loginId,
              state: "cancelled",
              harness: "codex",
              mode: "device_code",
              accountId: "acct_1",
              expiresAt: "2026-12-30T14:00:00Z",
            },
          }));
        }
        if (inner === Account.removeMethod) {
          return Buffer.from(JSON.stringify({
            ok: true, status: "done", callId: call.params.callId,
            result: { removed: true },
          }));
        }
        throw new Error(`unexpected live.command ${inner}`);
      },
    },
  }), () => sdk);

  const grantA = await windows.grant(winA, "boot-acct", () => true);
  const grantB = await windows.grant(winB, "boot-acct", () => true);
  const bindingA = makeWindowBinding(windows, winA, grantA);
  const bindingB = makeWindowBinding(windows, winB, grantB);

  // Unbound mutations and loginStart are refused before loading rows.
  const unboundAcct = new Account(bindingA, { id: "acct_1" });
  assert.equal((await unboundAcct.rename("Early")).state, "not_reached");
  assert.equal((await Account.startLogin(bindingA, { harness: "codex" })).state, "not_reached");

  // Populate Window A rows from SDK-validated reads.
  assert.equal((await Agent.list(bindingA)).state, "done");
  const listA = await Account.list(bindingA);
  assert.equal(listA.state, "done");
  const acctA = new Account(bindingA, listA.value.accounts[0]);
  assert.equal((await acctA.rename("Renamed")).state, "done");
  assert.equal((await acctA.attachToAgent("a_builder")).state, "done");
  assert.equal((await Account.loginHarnesses(bindingA)).state, "done");
  const started = await Account.startLogin(bindingA, { harness: "codex", accountId: "acct_1" });
  assert.equal(started.state, "done");
  assert.equal(started.value.loginId, "login_win_a");
  assert.equal((await Account.loginStatus(bindingA, "login_win_a")).state, "done");

  // Window B cannot use Window A's Account, Agent, or AccountLogin bindings.
  const acctB = new Account(bindingB, { id: "acct_1" });
  assert.equal((await acctB.rename("CrossWin")).state, "not_reached");
  assert.equal((await acctB.attachToAgent("a_builder")).state, "not_reached");
  assert.equal((await Account.loginStatus(bindingB, "login_win_a")).state, "not_reached");
  assert.equal((await Account.cancelLogin(bindingB, "login_win_a")).state, "not_reached");

  // Cancel retires AccountLogin from Window A so subsequent status/cancel are refused.
  assert.equal((await Account.cancelLogin(bindingA, "login_win_a")).state, "done");
  assert.equal((await Account.loginStatus(bindingA, "login_win_a")).state, "not_reached");

  // Removal requires matching AccountRemoval revision and rechecks during signing.
  assert.equal((await acctA.remove("rev-1")).state, "not_reached");
  assert.equal((await acctA.removalPlan()).state, "done");
  assert.equal((await acctA.remove("wrong-rev")).state, "not_reached");

  pauseNextMutation = true;
  const paused = new Promise(resolve => { onPaused = resolve; });
  const staleRemove = acctA.remove("rev-1");
  await paused;
  // Refreshing removal preview to rev-2 while rev-1 is signing must block the stale remove.
  removalRev = "rev-2";
  assert.equal((await acctA.removalPlan()).state, "done");
  releasePaused();
  assert.equal((await staleRemove).state, "not_reached");

  // Held Account.get A followed by newer missing Account.get B must invalidate old Account + AccountRemoval
  // grants and reject A's late resolution instead of re-binding acct_1.
  assert.equal((await acctA.removalPlan()).state, "done");
  holdAccountGet = true;
  const heldGetA = Account.get(bindingA, "acct_1");
  await new Promise(resolve => setImmediate(resolve));
  failAccountGet = true;
  assert.equal((await Account.get(bindingA, "acct_1")).state, "refused");
  failAccountGet = false;
  releaseAccountGet();
  assert.equal((await heldGetA).state, "unknown");
  assert.equal((await acctA.rename("AfterMissingGet")).state, "not_reached");
  assert.equal((await acctA.remove("rev-2")).state, "not_reached");

  // Held Account.list A followed by newer missing Account.get B must invalidate A so A cannot bind acct_1.
  holdAccountList = true;
  const heldAccountList = Account.list(bindingA);
  await new Promise(resolve => setImmediate(resolve));
  failAccountGet = true;
  assert.equal((await Account.get(bindingA, "acct_1")).state, "refused");
  failAccountGet = false;
  releaseAccountList();
  assert.equal((await heldAccountList).state, "unknown");
  assert.equal((await acctA.rename("AfterHeldListAndMissingGet")).state, "not_reached");

  // Re-bind acct_1 and rev-2, verify signing during Account.get refresh is blocked.
  assert.equal((await Account.get(bindingA, "acct_1")).state, "done");
  assert.equal((await acctA.removalPlan()).state, "done");
  pauseNextMutation = true;
  const pausedRename = new Promise(resolve => { onPaused = resolve; });
  const staleRename = acctA.rename("DuringGetRefresh");
  await pausedRename;
  holdAccountGet = true;
  const refreshGet = Account.get(bindingA, "acct_1");
  await new Promise(resolve => setImmediate(resolve));
  releasePaused();
  assert.equal((await staleRename).state, "not_reached");
  releaseAccountGet();
  assert.equal((await refreshGet).state, "done");
  assert.equal((await acctA.removalPlan()).state, "done");

  // Start an in-flight accounts.get before removing acct_1; after remove completes, stale get must not re-bind acct_1.
  holdAccountGet = true;
  const inflightGet = Account.get(bindingA, "acct_1");
  await new Promise(resolve => setImmediate(resolve));
  // Re-bind acct_1 and rev-2? No: Account.get cleared acct_1; test list -> remove with a held get started before remove.
  releaseAccountGet();
  assert.equal((await inflightGet).state, "done");
  assert.equal((await acctA.removalPlan()).state, "done");
  assert.equal((await acctA.remove("rev-2")).state, "done");
  assert.equal((await acctA.rename("AfterRemove")).state, "not_reached");

  assert.deepEqual(
    committedWrites.map(w => w.inner),
    ["accounts.rename", "accounts.attach", "accounts.login.start", "accounts.login.cancel", "accounts.remove"],
  );
  windows.reset();

  // Fresh local daemon without nodeId keeps Account reads read-only and blocks writes.
  nodeId = null;
  const grantRo = await windows.grant(winA, "boot-acct", () => true);
  const bindingRo = makeWindowBinding(windows, winA, grantRo);
  assert.equal((await Account.list(bindingRo)).state, "done");
  assert.equal((await new Account(bindingRo, { id: "acct_1" }).rename("ReadOnly")).state, "not_reached");
  assert.equal(committedWrites.length, 5);
  windows.reset();
});

test("simultaneous Account.list and ScheduledJob.list share one in-flight read and both callers get the newest answer", async () => {
  const sdk = await loadSdkObjects();
  const { Agent, Account, ScheduledJob } = sdk;
  const { nexusWindows } = require("./nexusPort.cjs");
  const win = makeFakeWindowEvent();
  let releaseAccountList = null;
  let releaseJobList = null;
  let accountListCalls = 0;
  let jobListCalls = 0;
  let accountLabel = "Primary";
  const sampleJob = {
    id: "job_1", name: "Hourly check", kind: "reminder", target: "coordinator",
    delivery: "wake", message: "Check queue", scheduleKind: "interval", intervalSecs: 3600,
    clockHour: null, clockMinute: null, weekdays: [], runAtMs: null, timeZone: "UTC",
    misfirePolicy: "skip", ownerActorId: "h_owner", allowedActors: [], enabled: true,
    nextRunAtMs: 1_797_003_600_000, lastRunAtMs: null, lastStatus: null, lastError: null,
    createdAtMs: 1_796_000_000_000, updatedAtMs: 1_797_000_000_000,
  };
  const windows = nexusWindows(async () => ({
    daemonBootId: "boot-shared-list",
    nodeId: "local-node",
    capabilities: [],
    transport: {
      async write(bytes, options) {
        const call = JSON.parse(new TextDecoder().decode(bytes));
        if (!options.authorize(call)) throw Object.assign(new Error(), { state: "not_reached" });
        if (call.method === Agent.roster) {
          return Buffer.from(JSON.stringify({
            nodeId: "local-node", daemonBootId: "stream-shared",
            livePosition: { bootId: "stream-shared", liveSeq: 1 },
            agents: [{ agentId: "a_builder", name: "builder", sessionId: "s_1" }],
          }));
        }
        if (call.method === Account.listMethod) {
          accountListCalls += 1;
          if (accountListCalls === 1) {
            await new Promise(resolve => { releaseAccountList = resolve; });
          }
          return Buffer.from(JSON.stringify({
            accounts: [{ id: "acct_1", label: accountLabel, harness: "codex" }],
            providerAvailable: true,
            canRemove: true,
          }));
        }
        if (call.method === ScheduledJob.listMethod) {
          jobListCalls += 1;
          if (jobListCalls === 1) {
            await new Promise(resolve => { releaseJobList = resolve; });
          }
          return Buffer.from(JSON.stringify({ jobs: [sampleJob] }));
        }
        throw new Error(`unexpected query ${call.method}`);
      },
    },
  }), () => sdk);
  const grant = await windows.grant(win, "boot-shared-list", () => true);
  const binding = makeWindowBinding(windows, win, grant);
  try {
    assert.equal((await Agent.list(binding)).state, "done");

    const firstAccount = Account.list(binding);
    const secondAccount = Account.list(binding);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(accountListCalls, 1);
    const thirdAccount = Account.list(binding);
    releaseAccountList();
    const [a, b, c] = await Promise.all([firstAccount, secondAccount, thirdAccount]);
    assert.equal(accountListCalls, 1);
    assert.equal(a.state, "done");
    assert.equal(b.state, "done");
    assert.equal(c.state, "done");
    assert.equal(a.value.accounts[0].label, "Primary");
    assert.equal(b.value.accounts[0].label, "Primary");
    assert.equal(c.value.accounts[0].label, "Primary");

    accountLabel = "Renamed";
    const freshAccount = await Account.list(binding);
    assert.equal(accountListCalls, 2);
    assert.equal(freshAccount.state, "done");
    assert.equal(freshAccount.value.accounts[0].label, "Renamed");

    const firstJobs = ScheduledJob.list(binding);
    const secondJobs = ScheduledJob.list(binding);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(jobListCalls, 1);
    releaseJobList();
    const [j1, j2] = await Promise.all([firstJobs, secondJobs]);
    assert.equal(jobListCalls, 1);
    assert.equal(j1.state, "done");
    assert.equal(j2.state, "done");
    assert.equal(j1.value[0].id, "job_1");
    assert.equal(j2.value[0].id, "job_1");
  } finally {
    windows.reset();
  }
});

test("two agent list reads at the same time both get their answer, whichever comes back first", async () => {
  const sdk = await loadSdkObjects();
  const { Agent } = sdk;
  const { nexusWindows } = require("./nexusPort.cjs");
  const win = makeFakeWindowEvent();
  const waiting = [];
  const windows = nexusWindows(async () => ({
    daemonBootId: "boot-two-reads", nodeId: "local-node", capabilities: [],
    transport: {
      async write() {
        await new Promise(resolve => { waiting.push(resolve); });
        return Buffer.from(JSON.stringify({
          nodeId: "local-node", daemonBootId: "stream-two-reads",
          livePosition: { bootId: "stream-two-reads", liveSeq: 1 },
          agents: [{ agentId: "a_builder", name: "builder", sessionId: "s_1" }],
        }));
      },
    },
  }), () => sdk);
  const binding = makeWindowBinding(windows, win, await windows.grant(win, "boot-two-reads", () => true));
  try {
    for (const order of [[0, 1], [1, 0]]) {
      waiting.length = 0;
      const reads = [Agent.list(binding), Agent.list(binding)];
      while (waiting.length < 2) await new Promise(resolve => setImmediate(resolve));
      for (const index of order) { waiting[index](); await reads[index]; }
      assert.deepEqual((await Promise.all(reads)).map(read => read.state), ["done", "done"]);
    }
  } finally {
    windows.reset();
  }
});

test("nexusWindows enforces per-window ScheduledJob bindings, disables create, and blocks stale signing", async () => {
  const sdk = await loadSdkObjects();
  const { Agent, ScheduledJob } = sdk;
  const { nexusWindows } = require("./nexusPort.cjs");

  const winA = makeFakeWindowEvent();
  const winB = makeFakeWindowEvent();
  let agentSources = ["job_1"];
  let holdJobList = false;
  let releaseJobList = null;
  let holdJobGet = false;
  let releaseJobGet = null;
  let failJobGet = false;
  let holdForAgent = false;
  let releaseForAgent = null;
  let pauseNextMutation = false;
  let onPaused = null;
  let releasePaused = null;
  const committedWrites = [];

  const sampleJob = (overrides = {}) => ({
    id: "job_1",
    name: "Hourly check",
    kind: "reminder",
    target: "coordinator",
    delivery: "wake",
    message: "Check queue",
    scheduleKind: "interval",
    intervalSecs: 3600,
    clockHour: null,
    clockMinute: null,
    weekdays: [],
    runAtMs: null,
    timeZone: "UTC",
    misfirePolicy: "skip",
    ownerActorId: "h_owner",
    allowedActors: [],
    enabled: true,
    nextRunAtMs: 1_797_003_600_000,
    lastRunAtMs: null,
    lastStatus: null,
    lastError: null,
    createdAtMs: 1_796_000_000_000,
    updatedAtMs: 1_797_000_000_000,
    ...overrides,
  });

  const windows = nexusWindows(async () => ({
    daemonBootId: "boot-jobs",
    nodeId: "local-node",
    capabilities: [],
    transport: {
      async write(bytes, options) {
        const call = JSON.parse(new TextDecoder().decode(bytes));
        if (!options.authorize(call)) throw Object.assign(new Error(), { state: "not_reached" });
        if (options.operator) {
          if (call.method === Agent.roster) {
            return Buffer.from(JSON.stringify({
              nodeId: "local-node",
              daemonBootId: "stream-1",
              livePosition: { bootId: "stream-1", liveSeq: 1 },
              agents: [{ agentId: "a_coord", name: "coord", sessionId: "s_1" }],
            }));
          }
          if (call.method === ScheduledJob.listMethod) {
            if (holdJobList) {
              holdJobList = false;
              await new Promise(resolve => { releaseJobList = resolve; });
            }
            return Buffer.from(JSON.stringify({ jobs: [sampleJob()] }));
          }
          if (call.method === ScheduledJob.getMethod) {
            if (holdJobGet) {
              holdJobGet = false;
              await new Promise(resolve => { releaseJobGet = resolve; });
            }
            if (failJobGet) {
              throw Object.assign(new Error("job not found"), { state: "refused" });
            }
            return Buffer.from(JSON.stringify({ job: sampleJob({ id: call.params.id }) }));
          }
          if (call.method === ScheduledJob.forAgentMethod) {
            if (holdForAgent) {
              holdForAgent = false;
              await new Promise(resolve => { releaseForAgent = resolve; });
            }
            return Buffer.from(JSON.stringify({
              agentId: call.params.agentId,
              items: agentSources.map(source => ({
                source,
                kind: "nexus_job",
                fromOutside: false,
                title: source,
                summary: "",
                schedule: null,
                nextRunAt: null,
                paused: false,
                provenSender: true,
                enabled: true,
                mutedBy: null,
                mutedAt: null,
                lastDeliveredAt: null,
                deliveredToday: 0,
                failure: null,
                otherReceivers: [],
                lastSeenAt: null,
              })),
            }));
          }
          throw new Error(`unexpected operator query ${call.method}`);
        }

        if (pauseNextMutation) {
          pauseNextMutation = false;
          onPaused?.();
          await new Promise(resolve => { releasePaused = resolve; });
        }
        if (!options.current() || !options.authorize(call)) {
          throw Object.assign(new Error(), { state: "not_reached" });
        }
        const inner = call.params.method;
        committedWrites.push({ inner, params: call.params.params });
        if (inner === ScheduledJob.pauseMethod) {
          return Buffer.from(JSON.stringify({
            ok: true, status: "done", callId: call.params.callId,
            result: { job: sampleJob({ id: call.params.params.id, enabled: false }) },
          }));
        }
        if (inner === ScheduledJob.setMutedMethod) {
          return Buffer.from(JSON.stringify({
            ok: true, status: "done", callId: call.params.callId,
            result: {
              source: call.params.params.source,
              agentId: call.params.params.agentId,
              enabled: call.params.params.enabled,
              mutedBy: "operator",
              mutedAt: 1_797_000_000_000,
            },
          }));
        }
        if (inner === ScheduledJob.deleteMethod) {
          return Buffer.from(JSON.stringify({
            ok: true, status: "done", callId: call.params.callId,
            result: { deleted: true, id: call.params.params.id },
          }));
        }
        throw new Error(`unexpected live.command ${inner}`);
      },
    },
  }), () => sdk);

  const grantA = await windows.grant(winA, "boot-jobs", () => true);
  const grantB = await windows.grant(winB, "boot-jobs", () => true);
  const bindingA = makeWindowBinding(windows, winA, grantA);
  const bindingB = makeWindowBinding(windows, winB, grantB);

  // Load ScheduledJob, Agent, and JobSource in Window A.
  assert.equal((await Agent.list(bindingA)).state, "done");
  const listA = await ScheduledJob.list(bindingA);
  assert.equal(listA.state, "done");
  const jobA = new ScheduledJob(bindingA, listA.value[0]);

  // jobs.create stays disabled and executable field updates are refused.
  assert.equal((await ScheduledJob.create(bindingA, { name: "Blocked" })).state, "not_reached");
  assert.equal((await jobA.update({ program: "/bin/sh" })).state, "not_reached");
  assert.equal((await jobA.update({ args: ["-c", "id"] })).state, "not_reached");
  assert.equal((await jobA.update({ cwd: "/tmp" })).state, "not_reached");

  // Duplicate jobs.for_agent entries return unknown and bind nothing.
  agentSources = ["dup_source", "dup_source"];
  assert.equal((await ScheduledJob.forAgent(bindingA, "a_coord")).state, "unknown");
  assert.equal((await ScheduledJob.setMuted(bindingA, "dup_source", "a_coord", false)).state, "not_reached");

  // Valid forAgent binds exact (agentId, source) pair.
  agentSources = ["job_1"];
  assert.equal((await ScheduledJob.forAgent(bindingA, "a_coord")).state, "done");
  assert.equal((await jobA.pause()).state, "done");
  assert.equal((await ScheduledJob.setMuted(bindingA, "job_1", "a_coord", false)).state, "done");

  // Cross-window calls from Window B are refused.
  const jobB = new ScheduledJob(bindingB, { id: "job_1" });
  assert.equal((await jobB.pause()).state, "not_reached");
  assert.equal((await ScheduledJob.setMuted(bindingB, "job_1", "a_coord", false)).state, "not_reached");

  // Stale signing: refreshing forAgent without job_1 while setMuted is signing blocks the stale write.
  pauseNextMutation = true;
  const paused = new Promise(resolve => { onPaused = resolve; });
  const staleMute = ScheduledJob.setMuted(bindingA, "job_1", "a_coord", true);
  await paused;
  agentSources = [];
  assert.equal((await ScheduledJob.forAgent(bindingA, "a_coord")).state, "done");
  releasePaused();
  assert.equal((await staleMute).state, "not_reached");

  // Held ScheduledJob.get A followed by newer missing B invalidates job_1 and blocks late A from re-binding.
  holdJobGet = true;
  const heldJobGetA = jobA.get();
  await new Promise(resolve => setImmediate(resolve));
  failJobGet = true;
  assert.equal((await jobA.get()).state, "refused");
  failJobGet = false;
  releaseJobGet();
  assert.equal((await heldJobGetA).state, "unknown");
  assert.equal((await jobA.pause()).state, "not_reached");

  // Held ScheduledJob.list A followed by newer missing ScheduledJob.get B must invalidate A so A cannot bind job_1.
  holdJobList = true;
  const heldJobList = ScheduledJob.list(bindingA);
  await new Promise(resolve => setImmediate(resolve));
  failJobGet = true;
  assert.equal((await jobA.get()).state, "refused");
  failJobGet = false;
  releaseJobList();
  assert.equal((await heldJobList).state, "unknown");
  assert.equal((await jobA.pause()).state, "not_reached");

  // Re-bind job_1 via get, then verify signing during get refresh is blocked.
  assert.equal((await jobA.get()).state, "done");
  pauseNextMutation = true;
  const pausedJobPause = new Promise(resolve => { onPaused = resolve; });
  const stalePause = jobA.pause();
  await pausedJobPause;
  holdJobGet = true;
  const refreshJobGet = jobA.get();
  await new Promise(resolve => setImmediate(resolve));
  releasePaused();
  assert.equal((await stalePause).state, "not_reached");
  releaseJobGet();
  assert.equal((await refreshJobGet).state, "done");

  // 1. With (a_coord, job_1) bound, deleting job_1 immediately clears matching JobSource grants.
  agentSources = ["job_1"];
  assert.equal((await ScheduledJob.forAgent(bindingA, "a_coord")).state, "done");
  assert.equal((await jobA.delete()).state, "done");
  assert.equal((await jobA.pause()).state, "not_reached");
  assert.equal((await ScheduledJob.setMuted(bindingA, "job_1", "a_coord", false)).state, "not_reached");

  // 2. A held pre-delete jobs.for_agent across jobs.delete returns unknown and cannot re-bind (a_coord, job_1).
  assert.equal((await ScheduledJob.list(bindingA)).state, "done");
  holdForAgent = true;
  const heldPreDeleteForAgent = ScheduledJob.forAgent(bindingA, "a_coord");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await jobA.delete()).state, "done");
  releaseForAgent();
  assert.equal((await heldPreDeleteForAgent).state, "unknown");
  assert.equal((await ScheduledJob.setMuted(bindingA, "job_1", "a_coord", false)).state, "not_reached");

  // 3. A fresh post-delete authoritative for_agent read may re-bind historical mute controls if returned.
  assert.equal((await ScheduledJob.forAgent(bindingA, "a_coord")).state, "done");
  assert.equal((await ScheduledJob.setMuted(bindingA, "job_1", "a_coord", false)).state, "done");

  assert.deepEqual(
    committedWrites.map(w => w.inner),
    ["jobs.pause", "jobs.set_muted", "jobs.delete", "jobs.delete", "jobs.set_muted"],
  );
  windows.reset();
});

test("nexusWindows gates durable ToolRight commands on bound Agent/ToolRightGlobal, refuses unrelated commands, and retires on failed refresh or read-only node", async () => {
  const { nexusWindows } = require("./nexusPort.cjs");
  const sdk = await import("@egregore/nexus-sdk/objects");
  const { Agent, ToolRight } = sdk;

  const makeWin = () => {
    const sender = new EventEmitter();
    sender.mainFrame = {};
    sender.isDestroyed = () => false;
    return { sender, senderFrame: sender.mainFrame };
  };
  const winA = makeWin();
  const winB = makeWin();

  let failGlobal = false;
  let globalProviders = [
    {
      providerId: "playwright",
      displayName: "Playwright",
      online: true,
      enabled: true,
      tools: [{ toolId: "browser_click", wireName: "playwright__browser_click", enabled: true }],
    },
  ];
  let rosterAgents = [{ agentId: "a_coord", name: "coord", sessionId: "s_1" }];
  let pauseNextCommand = false;
  let onPaused = null;
  let releasePaused = null;
  const committedCommands = [];

  const windows = nexusWindows(async () => ({
    daemonBootId: "boot-tool-rights",
    nodeId: "local-node",
    capabilities: [],
    transport: {
      async write(bytes, options) {
        const call = JSON.parse(new TextDecoder().decode(bytes));
        if (!options.authorize(call)) throw Object.assign(new Error(), { state: "not_reached" });
        if (call.mode === "query") {
          assert.equal(options.operator, true);
          if (call.method === Agent.roster) {
            return Buffer.from(JSON.stringify({
              nodeId: "local-node",
              daemonBootId: "boot-tool-rights",
              livePosition: { bootId: "boot-tool-rights", liveSeq: 1 },
              agents: rosterAgents,
            }));
          }
          if (call.method === ToolRight.globalMethod) {
            if (failGlobal) {
              throw Object.assign(new Error("mcp hub offline"), { state: "refused" });
            }
            return Buffer.from(JSON.stringify({
              revision: 2,
              defaultPolicy: "allow_local",
              migrationVersion: 1,
              enforceDenyAll: false,
              disabledProviders: [],
              disabledTools: [],
              providers: globalProviders,
            }));
          }
          if (call.method === ToolRight.listMethod) {
            return Buffer.from(JSON.stringify({
              revision: 2,
              defaultPolicy: "allow_local",
              grants: [],
            }));
          }
          throw new Error(`unexpected query ${call.method}`);
        }
        if (call.mode === "command") {
          assert.equal(options.operator, true);
          if (pauseNextCommand) {
            pauseNextCommand = false;
            onPaused?.();
            await new Promise(resolve => { releasePaused = resolve; });
          }
          if (!options.current() || !options.authorize(call)) {
            throw Object.assign(new Error(), { state: "not_reached" });
          }
          committedCommands.push({ kind: call.kind, params: call.params });
          if (call.kind === ToolRight.grantMethod || call.kind === ToolRight.revokeMethod) {
            const effect = call.kind === ToolRight.grantMethod ? "allow" : "deny";
            return Buffer.from(JSON.stringify({
              revision: 3,
              changed: true,
              entry: {
                agentId: call.params.agent,
                agentName: "coord",
                target: call.params.target.replace("__", "/"),
                effect,
                updatedAt: 1_797_000_000_000,
                updatedBy: "lens",
              },
            }));
          }
          if (call.kind === ToolRight.resetMethod) {
            return Buffer.from(JSON.stringify({
              revision: 4,
              agentId: call.params.agent,
              agentName: "coord",
              removedCount: 1,
            }));
          }
          if (call.kind === ToolRight.setGlobalMethod) {
            return Buffer.from(JSON.stringify({
              revision: 5,
              target: call.params.target.replace("__", "/"),
              enabled: call.params.enabled,
              changed: true,
              notifiedSessions: 1,
            }));
          }
          throw new Error(`unexpected command ${call.kind}`);
        }
        throw new Error(`unexpected call mode ${call.mode}`);
      },
    },
  }), () => sdk);

  const grantA = await windows.grant(winA, "boot-tool-rights", () => true);
  const grantB = await windows.grant(winB, "boot-tool-rights", () => true);
  const bindingA = makeWindowBinding(windows, winA, grantA);
  const bindingB = makeWindowBinding(windows, winB, grantB);

  // Unrelated durable commands (notification.send, arbitrary kind) are strictly refused.
  const sendNotif = Buffer.from(JSON.stringify({
    mode: "command",
    kind: "notification.send",
    commandId: "cmd_notif_1",
    idempotencyKey: "cmd_notif_1",
    params: { target: "a_coord", body: "hi" },
  }));
  assert.equal(await windows.dispatch(winA, grantA.generation, sendNotif), "not_reached");

  // Unbound Agent and ToolRightGlobal refuse all four ToolRight durable writes.
  const trA = new ToolRight(bindingA, { agentId: "a_coord" });
  assert.equal((await trA.grant("playwright")).state, "not_reached");
  assert.equal((await trA.revoke("playwright")).state, "not_reached");
  assert.equal((await trA.reset()).state, "not_reached");
  assert.equal((await ToolRight.setGlobal(bindingA, "playwright", false)).state, "not_reached");
  assert.equal(committedCommands.length, 0);

  // Binding Agent and ToolRightGlobal in Window A allows all four durable writes in Window A only.
  assert.equal((await Agent.list(bindingA)).state, "done");
  assert.equal((await ToolRight.global(bindingA)).state, "done");
  assert.equal((await trA.grant("playwright")).state, "done");
  assert.equal((await trA.revoke("playwright__browser_click")).state, "done");
  assert.equal((await trA.reset({ target: "playwright" })).state, "done");
  assert.equal((await ToolRight.setGlobal(bindingA, "playwright/browser_click", false)).state, "done");

  // Unbound target and Window B cross-window attempts are refused with zero writes.
  assert.equal((await ToolRight.setGlobal(bindingA, "unknown_provider", false)).state, "not_reached");
  const trB = new ToolRight(bindingB, { agentId: "a_coord" });
  assert.equal((await trB.grant("playwright")).state, "not_reached");
  assert.equal((await ToolRight.setGlobal(bindingB, "playwright", false)).state, "not_reached");

  // Failed mcp_hub.global refresh immediately retires prior ToolRightGlobal grants.
  failGlobal = true;
  assert.equal((await ToolRight.global(bindingA)).state, "refused");
  failGlobal = false;
  assert.equal((await ToolRight.setGlobal(bindingA, "playwright", true)).state, "not_reached");

  // Stale mid-flight recheck: refreshing ToolRight.global while setGlobal is paused blocks the stale write.
  assert.equal((await ToolRight.global(bindingA)).state, "done");
  pauseNextCommand = true;
  const pausedGlobal = new Promise(resolve => { onPaused = resolve; });
  const staleGlobal = ToolRight.setGlobal(bindingA, "playwright", false);
  await pausedGlobal;
  globalProviders = [];
  assert.equal((await ToolRight.global(bindingA)).state, "done");
  releasePaused();
  assert.equal((await staleGlobal).state, "not_reached");

  // Stale mid-flight recheck for Agent-bound grant: refreshing roster without a_coord blocks the stale write.
  pauseNextCommand = true;
  const pausedGrant = new Promise(resolve => { onPaused = resolve; });
  const staleGrant = trA.grant("playwright");
  await pausedGrant;
  rosterAgents = [];
  assert.equal((await Agent.list(bindingA)).state, "done");
  releasePaused();
  assert.equal((await staleGrant).state, "not_reached");

  assert.deepEqual(
    committedCommands.map(c => c.kind),
    [ToolRight.grantMethod, ToolRight.revokeMethod, ToolRight.resetMethod, ToolRight.setGlobalMethod],
  );
  windows.reset();

  // A read-only daemon (nodeId === null) permits ToolRight reads but refuses durable writes.
  const readOnlyWrites = [];
  const readOnlyWindows = nexusWindows(async () => ({
    daemonBootId: "boot-ro",
    nodeId: null,
    capabilities: [],
    transport: {
      async write(bytes, options) {
        const call = JSON.parse(new TextDecoder().decode(bytes));
        if (!options.authorize(call)) throw Object.assign(new Error(), { state: "not_reached" });
        if (call.mode === "command") {
          readOnlyWrites.push(call.kind);
          throw new Error("read-only daemon must not receive durable commands");
        }
        if (call.method === ToolRight.globalMethod) {
          return Buffer.from(JSON.stringify({
            revision: 1,
            defaultPolicy: "allow_local",
            providers: [{ providerId: "playwright", displayName: "Playwright", online: true, enabled: true, tools: [] }],
          }));
        }
        throw new Error(`unexpected ro query ${call.method}`);
      },
    },
  }), () => sdk);
  const winRo = makeWin();
  const grantRo = await readOnlyWindows.grant(winRo, "boot-ro", () => true);
  const bindingRo = makeWindowBinding(readOnlyWindows, winRo, grantRo);
  assert.equal((await ToolRight.global(bindingRo)).state, "done");
  assert.equal((await ToolRight.setGlobal(bindingRo, "playwright", false)).state, "not_reached");
  assert.deepEqual(readOnlyWrites, []);
  readOnlyWindows.reset();
});
