"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  createBridgeLiveHost,
  EVENT_CHANNEL,
  REQUEST_CHANNEL,
  SUBSCRIBE_CHANNEL,
} = require("./bridgeLiveHost.cjs");

function createFakeIpcMain() {
  const handlers = new Map();
  const listeners = new Map();
  return {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
    on(channel, fn) {
      listeners.set(channel, fn);
    },
    invoke(channel, event, payload) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`No handler for ${channel}`);
      return fn(event, payload);
    },
    send(channel, event, payload) {
      const fn = listeners.get(channel);
      if (!fn) throw new Error(`No listener for ${channel}`);
      return fn(event, payload);
    },
  };
}

describe("bridgeLiveHost IPC request allowlist", () => {
  it("recovers only this local viewer’s previously dismissed prompts without mutating the journal", () => {
    const { DatabaseSync } = require("node:sqlite");
    const fs = require("node:fs");
    const path = require("node:path");
    const { previousDismissals } = require("./queueDismissals.cjs");
    const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "dismissals-"));
    try {
      const dir = path.join(root, "plugins", "lens.nexus", "data");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "lens.plugins.lens.nexus.submission-inspection.db");
      const db = new DatabaseSync(file);
      db.exec("CREATE TABLE queue_dismissal_acks(viewer,agent,session,command,client,evidence)");
      const viewer = { name: "operator", project: "default", nodeId: "n_local" };
      const scope = { ...viewer, gateway: "http://127.0.0.1:4100" };
      const owner = require("node:crypto").createHash("sha256")
        .update('["nexus-queue-dismissal-viewer","http://127.0.0.1:4100",["local-operator","operator","default"]]')
        .digest("hex");
      db.prepare("INSERT INTO queue_dismissal_acks VALUES (?, 'a', 's', 'original', 'first', 'other')").run(owner);
      db.prepare("INSERT INTO queue_dismissal_acks VALUES (?, 'a', 's', 'alias', 'alias', 'other')").run(owner);
      db.close();
      const before = fs.readFileSync(file);
      const lane = { agentId: "a", expectedSessionId: "s" };
      const queue = { sessionId: "s", commands: [
        { commandId: "original", clientMessageId: "first", state: "failed" },
        { commandId: "kept", clientMessageId: "second", state: "failed" },
      ] };
      assert.deepEqual(previousDismissals(root, scope, viewer, lane, queue).map(row => row.commandId), ["original"]);
      const mixed = { ...queue, commands: [
        { commandId: "original", clientMessageId: "different", correlationOwned: true },
        { commandId: "other", clientMessageId: "first", correlationOwned: true },
        { commandId: "first", clientMessageId: "first", correlationOwned: true },
        { commandId: "mapped", clientMessageId: "alias", correlationOwned: true },
      ] };
      assert.deepEqual(previousDismissals(root, scope, viewer, lane, mixed).map(row => row.commandId),
        ["first", "mapped"]);
      assert.deepEqual(previousDismissals(root, scope, { ...viewer, name: "other" }, lane, queue), []);
      assert.deepEqual(previousDismissals(root, scope, viewer, { ...lane, agentId: "other" }, queue), []);
      assert.deepEqual(fs.readFileSync(file), before);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("binds queue changes to the subscribed desktop project and an exact revision", async () => {
    const writes = [];
    const host = createBridgeLiveHost({
      nexusHome: "/tmp/fake-nexus-home",
      load: () => ({ createBridgeLiveClient: ({ onEvent }) => ({
        start: () => onEvent({ type: "status", status: { available: true, daemonBootId: "boot" } }),
        stop() {},
        async request(method, params, options) {
          if (params.method === "whoami") return { project: "active" };
          writes.push({ method, params, options });
          return {};
        },
      }) }),
    });
    const ipc = createFakeIpcMain();
    host.connect(ipc, () => {});
    const event = { sender: { isDestroyed: () => false, send() {}, once() {} } };
    ipc.send(SUBSCRIBE_CHANNEL, event);
    const change = request => ipc.invoke(REQUEST_CHANNEL, event, {
      method: "core.query", params: { method: "local.sessionQueue.mutate",
        params: { project: "other", now: -1, request } },
    });
    const lane = { agentId: "a", expectedSessionId: "s", clientMutationId: "change" };
    const cancel = { ...lane, action: "cancel", commandId: "cmd", expectedRevision: 1 };
    assert.equal((await change({ ...cancel, expectedSessionId: "" })).ok, false);
    assert.equal((await change({ ...cancel, node: "peer" })).ok, false);
    assert.equal((await change({ ...lane, action: "reorder", commandIds: ["cmd"], expectedRevisions: [] })).ok, false);
    assert.equal((await change(cancel)).ok, true);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].params.params.project, "active");
    assert.ok(writes[0].params.params.now > 0);
    assert.deepEqual(writes[0].params.params.request, cancel);
    assert.deepEqual(writes[0].options, { command: true });
  });

  it("allows exact allowlisted queries and inner live commands while refusing core.command, unlisted commands, and spoofing", async () => {
    const forwarded = [];
    const host = createBridgeLiveHost({
      nexusHome: "/tmp/fake-nexus-home",
      load: () => ({
        createBridgeLiveClient: () => ({
          start() {},
          stop() {},
          async request(method, params, options) {
            forwarded.push({ method, params, options });
            return { ok: true, method, params };
          },
        }),
      }),
    });

    const ipcMain = createFakeIpcMain();
    host.connect(ipcMain, () => {});
    const event = { sender: { isDestroyed: () => false, send() {}, once() {} } };

    // Allowed read-only requests pass through.
    const pingRes = await ipcMain.invoke(REQUEST_CHANNEL, event, { method: "ping", params: {} });
    assert.equal(pingRes.ok, true);

    for (const queryMethod of [
      "whoami",
      "session.history",
      "session.history.block",
      "local.sessionQueue.read",
      "local.daemon.sendNowCapability",
      "questions.pending",
      "agent.acp.state",
      "agent.doctor",
      "agent.runtime.list",
      "local.runtime.subagentsRecent",
      "channels.list",
      "thread.history",
      "dm.history",
      "dm.recency",
      "messages.read",
      "messages.search",
      "thread.metadata.get",
      "session.commands",
      "session.skills",
      "agent.access",
      "agent.activity",
    ]) {
      const res = await ipcMain.invoke(REQUEST_CHANNEL, event, {
        method: "core.query",
        params: { method: queryMethod, params: { sessionId: "s_1" } },
      });
      assert.equal(res.ok, true, `expected core.query ${queryMethod} to be allowed`);
    }

    const press = params => ipcMain.invoke(REQUEST_CHANNEL, event, {
      method: "core.query", params: { method: "send_now", params },
    });
    const session = { agentId: "a_1", name: "worker", expectedSessionId: "s_1" };
    assert.equal((await press({ name: "worker" })).ok, false);
    assert.equal((await press({ ...session, node: "peer" })).ok, false);
    assert.equal((await press(session)).ok, true);
    assert.deepEqual(forwarded.at(-1).options, { command: true });

    const factsRes = await ipcMain.invoke(REQUEST_CHANNEL, event, {
      method: "session.facts",
      params: { sessionId: "s_1" },
    });
    assert.equal(factsRes.ok, true);

    const walReadRes = await ipcMain.invoke(REQUEST_CHANNEL, event, {
      method: "live.wal.read",
      params: { sessionId: "s_1" },
    });
    assert.equal(walReadRes.ok, true);

    // Local terminal bridge verbs pass through and strip any renderer-supplied operatorProof.
    const termAttachRes = await ipcMain.invoke(REQUEST_CHANNEL, event, {
      method: "terminal.attach",
      params: { sessionId: "s_1", agentId: "a_1", operatorProof: { forged: true } },
    });
    assert.equal(termAttachRes.ok, true);
    assert.equal("operatorProof" in forwarded.at(-1).params, false);
    for (const termMethod of ["terminal.start", "terminal.input", "terminal.resize", "terminal.detach"]) {
      const res = await ipcMain.invoke(REQUEST_CHANNEL, event, {
        method: termMethod,
        params: { attachId: "bterm_1" },
      });
      assert.equal(res.ok, true, `expected ${termMethod} to be allowed`);
    }

    // Exact allowlisted inner live commands pass through, stripping any renderer-supplied operatorProof.
    for (const innerCmd of [
      "chat.send",
      "chat.stop",
      "chat.steer",
      "chat.compact",
      "question.answer",
      "agent.model",
      "agent.effort",
      "agent.evict",
      "agent.delete",
      "agent.restart",
      "agent.rename",
      "agent.kill",
      "agent.switch_mode",
      "agent.avatar.set",
      "agent.job_role.set",
      "session.fork",
      "session.rewind",
      "session.command",
      "message.post",
      "message.dm",
      "thread.new",
      "thread.rename",
      "thread.delete",
      "thread.archive",
      "thread.addMember",
      "thread.removeMember",
      "thread.metadata.set",
      "topic.subscribe",
      "topic.unsubscribe",
      "unread.seen",
    ]) {
      const res = await ipcMain.invoke(REQUEST_CHANNEL, event, {
        method: "live.command",
        params: {
          callId: `call_${innerCmd}`,
          method: innerCmd,
          params: {},
          operatorProof: { forged: true },
        },
      });
      assert.equal(res.ok, true, `expected live.command ${innerCmd} to be allowed`);
    }

    const statusRes = await ipcMain.invoke(REQUEST_CHANNEL, event, {
      method: "live.command.status",
      params: { callId: "call_chat.send", operatorProof: { forged: true } },
    });
    assert.equal(statusRes.ok, true);

    const compactRes = await ipcMain.invoke(REQUEST_CHANNEL, event, {
      method: "session.compact",
      params: { sessionId: "s_1", callId: "compact_1" },
    });
    assert.equal(compactRes.ok, true);

    // Confirm renderer-supplied operatorProof was stripped before reaching the main-process client.
    for (const item of forwarded) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(item.params, "operatorProof"),
        false,
        `expected operatorProof to be stripped for ${item.method}`,
      );
    }

    // Outer core.command, unlisted inner live.command methods, and unapproved queries are strictly refused.
    for (const blocked of [
      { method: "core.command", params: { kind: "admin.delete", params: { agentId: "a_1" } } },
      { method: "live.command", params: { callId: "c_del", method: "admin.delete", params: { agentId: "a_1" } } },
      { method: "live.command", params: { callId: "c_spawn", method: "admin.spawn", params: {} } },
      { method: "live.command", params: { callId: "c_empty", method: "", params: {} } },
      { method: "live.command", params: {} },
      { method: "core.query", params: { method: "local.operator.token", params: {} } },
      { method: "core.query", params: { method: "local.operator.proof.register", params: {} } },
      { method: "core.query", params: { method: "harness.availability", params: {} } },
      { method: "core.query", params: { method: "harness.models", params: { kind: "claude" } } },
      { method: "core.query", params: { method: "accounts.list", params: {} } },
      { method: "core.query", params: { method: "mcp_hub.list", params: {} } },
      { method: "core.query", params: { method: "mcp_hub.global", params: {} } },
      { method: "live.command", params: { callId: "c_acct", method: "accounts.rename", params: { id: "a", label: "b" } } },
      { method: "live.command", params: { callId: "c_login", method: "accounts.login.start", params: { harness: "codex" } } },
      { method: "live.command", params: { callId: "c_mcp_grant", method: "mcp_hub.grant", params: { agent: "a_1", target: "playwright" } } },
      { method: "live.command", params: { callId: "c_mcp_global", method: "mcp_hub.set_global", params: { target: "playwright", enabled: false } } },
      { method: "sql.exec", params: { sql: "SELECT 1" } },
      { method: "storage.write", params: {} },
    ]) {
      const res = await ipcMain.invoke(REQUEST_CHANNEL, event, blocked);
      assert.equal(res.ok, false, `expected ${blocked.method}/${blocked.params?.method ?? ""} to be refused`);
      assert.equal(res.kind, "forbidden");
    }


    for (const method of ["agent.spawn", "agent.stop", "agent.resume", "chat.prompt"]) {
      assert.equal((await ipcMain.invoke(REQUEST_CHANNEL, event, {
        method: "live.command", params: { callId: "old-route", method, params: {} },
      })).ok, false);
    }
    assert.equal(forwarded.length, 62);
    assert.equal((await ipcMain.invoke(REQUEST_CHANNEL, event, {
      method: "core.query", params: { method: "agents.roster", params: {} },
    })).ok, false);
    host.stop();
  });

  it("delivers up-to-date in-progress turn pieces and live state to a second window joining an hour later without disturbing the first window", () => {
    let emitFromClient = null;
    const ready = [];
    const host = createBridgeLiveHost({
      onDeliveryReady: (agentId) => ready.push(agentId),
      nexusHome: "/tmp/fake-nexus-home",
      load: () => ({
        createBridgeLiveClient: ({ onEvent }) => {
          emitFromClient = onEvent;
          return {
            start() {},
            stop() {},
            resetOffsets() {},
            async request() { return { ok: true }; },
          };
        },
      }),
    });

    const ipcMain = createFakeIpcMain();
    host.connect(ipcMain, () => {});

    const makeWindow = () => {
      const received = [];
      const destroyHandlers = [];
      return {
        received,
        event: {
          sender: {
            isDestroyed: () => false,
            send(channel, payload) {
              if (channel === EVENT_CHANNEL) received.push(payload);
            },
            once(ev, fn) {
              if (ev === "destroyed") destroyHandlers.push(fn);
            },
          },
        },
        destroy() {
          for (const fn of destroyHandlers) fn();
        },
      };
    };

    // 09:00 — Window 1 subscribes at boot and receives boot Turn T0.
    const win1 = makeWindow();
    ipcMain.send(SUBSCRIBE_CHANNEL, win1.event);
    const bootStatus = {
      available: true,
      daemonBootId: "boot_multi_win",
      capabilities: ["live_wal", "live_events", "agents"],
      liveStatus: "connected",
    };
    emitFromClient({ type: "status", status: bootStatus });
    emitFromClient({
      type: "subscribed",
      daemonBootId: "boot_multi_win",
      cutoffSeq: 10,
      snapshot: {
        bootId: "live-stream",
        openTurns: [
          {
            sessionId: "s_1",
            turnId: "turn_boot_old",
            frames: [
              {
                event: "live.piece",
                sessionId: "s_1",
                agentId: "a_1",
                liveSeq: 8,
                bridgeSeq: 8,
                data: { pieceKind: "text", turnId: "turn_boot_old", pieceSeq: 1, payload: { text: "Old boot turn" } },
              },
            ],
          },
        ],
        recordedTurns: [],
      },
      replay: [
        {
          walKey: "wal_boot_old",
          nextOffset: 1,
          frames: [
            {
              event: "live.piece",
              sessionId: "s_1",
              agentId: "a_1",
              liveSeq: 8,
              bridgeSeq: 8,
              data: { pieceKind: "text", turnId: "turn_boot_old", pieceSeq: 1, payload: { text: "Old boot turn" } },
            },
          ],
        },
      ],
    });

    const win1SubscribedBefore = win1.received.filter((m) => m.type === "subscribed").length;
    assert.equal(win1SubscribedBefore, 1);

    // 09:05 — Boot Turn T0 completes and is durably recorded.
    emitFromClient({
      type: "event",
      event: "live.turn_recorded",
      data: {
        sessionId: "s_1",
        agentId: "a_1",
        liveSeq: 11,
        bridgeSeq: 11,
        data: { turnId: "turn_boot_old", complete: true, expectedPieces: 1, recordedPieces: 1, missingPieces: [] },
      },
    });

    const failure = { action: "recording_fallback_notice", sessionId: "s_1",
      agentId: "a_1", severity: "error", reason: "proxy_backup_write_failed", startedAt: 100, createdAt: 100 };
    const recovery = { ...failure, severity: "info", reason: "proxy_backup_write_resumed", createdAt: 110 };
    const unread = data => emitFromClient({ type: "event", event: "live.unread", data: { bootId: "live-stream", data } });
    unread(failure);
    const nativeFailure = { ...failure, reason: "native_recording_write_failed" };
    unread(nativeFailure);
    unread({ ...recovery, reason: "native_recording_write_resumed" });
    unread(nativeFailure);
    emitFromClient({ type: "event", event: "live.snapshot",
      data: { bootId: "foreign", data: { channelHeads: [recovery] } } });
    unread({ ...recovery, startedAt: 90 });
    unread({ ...recovery, agentId: "other" });
    unread({ ...failure, sessionId: "recovered" });
    unread({ ...recovery, sessionId: "recovered" });
    unread({ ...failure, sessionId: "recovered" });
    for (let i = 0; i < 513; i++) unread({ sessionId: "busy-" + i, unreadCount: 1 });
    // 09:30 — Live agent status & unread updates arrive.
    emitFromClient({
      type: "event",
      event: "live.agent_status",
      data: { agentId: "a_1", sessionId: "s_1", liveSeq: 40, bridgeSeq: 40, data: { presence: "busy" } },
    });
    emitFromClient({
      type: "event",
      event: "live.unread",
      data: { agentId: "a_1", sessionId: "s_1", liveSeq: 41, bridgeSeq: 41, data: { unreadCount: 3 } },
    });

    assert.deepEqual(ready, [null, "a_1"]);

    // 10:00 (1 hour later) — Turn T1 is mid-answer: prompt + first half of answer arrive on Window 1.
    const piece1 = {
      event: "live.piece",
      sessionId: "s_1",
      agentId: "a_1",
      liveSeq: 101,
      bridgeSeq: 101,
      occurredAt: 3_600_000,
      data: { pieceKind: "user_input", turnId: "turn_live_mid", pieceSeq: 1, payload: { text: "Explain it" } },
    };
    const piece2 = {
      event: "live.piece",
      sessionId: "s_1",
      agentId: "a_1",
      liveSeq: 102,
      bridgeSeq: 102,
      occurredAt: 3_600_500,
      data: { pieceKind: "text", turnId: "turn_live_mid", pieceSeq: 2, payload: { text: "First half, " } },
    };
    emitFromClient({ type: "event", event: "live.piece", data: piece1 });
    emitFromClient({ type: "event", event: "live.piece", data: piece2 });

    // An incomplete receipt for an earlier unsaved turn T_incomplete must NOT evict it.
    emitFromClient({
      type: "event",
      event: "live.piece",
      data: {
        event: "live.piece",
        sessionId: "s_2",
        agentId: "a_2",
        liveSeq: 103,
        bridgeSeq: 103,
        data: { pieceKind: "text", turnId: "turn_unsaved_keep", pieceSeq: 1, payload: { text: "Keep me" } },
      },
    });
    emitFromClient({
      type: "event",
      event: "live.turn_recorded",
      data: {
        sessionId: "s_2",
        agentId: "a_2",
        liveSeq: 104,
        bridgeSeq: 104,
        data: { turnId: "turn_unsaved_keep", complete: false, missingPieces: [2] },
      },
    });

    // 10:00:01 — Window 2 opens in the middle of Turn T1.
    const win2 = makeWindow();
    ipcMain.send(SUBSCRIBE_CHANNEL, win2.event);

    // Window 1 must NOT be disturbed with an extra `subscribed` event.
    assert.equal(win1.received.filter((m) => m.type === "subscribed").length, 1);

    const win2Sub = win2.received.find((m) => m.type === "subscribed");
    assert.ok(win2Sub, "Window 2 must receive an up-to-date subscribed catch-up");
    assert.equal(win2Sub.cutoffSeq, 104);

    // Window 2 must NOT receive stale completed boot turn `turn_boot_old` in openTurns or replay.
    assert.deepEqual(win2Sub.replay, [], "second-window catchup must keep disk WAL replay out of replay");
    const win2OpenTurns = Array.isArray(win2Sub.snapshot?.openTurns) ? win2Sub.snapshot.openTurns : [];
    const win2OpenFrames = win2OpenTurns.flatMap((entry) => entry.frames || []);
    assert.equal(
      win2OpenFrames.some((f) => f.data?.turnId === "turn_boot_old"),
      false,
      "completed boot turn must not be replayed as open",
    );

    // Window 2 MUST have both pieces 1 & 2 of the mid-stream answer `turn_live_mid` AND unsaved `turn_unsaved_keep`.
    const midFrames = win2OpenFrames.filter((f) => f.data?.turnId === "turn_live_mid");
    assert.deepEqual(
      midFrames.map((f) => [f.data?.pieceSeq, f.data?.pieceKind, f.data?.payload?.text]),
      [
        [1, "user_input", "Explain it"],
        [2, "text", "First half, "],
      ],
    );
    assert.equal(
      win2OpenFrames.some((f) => f.data?.turnId === "turn_unsaved_keep"),
      true,
      "incomplete receipt must never evict unsaved turn from late-window catch-up",
    );

    assert.equal(win2Sub.snapshot.bootId, "live-stream");
    assert.deepEqual(win2Sub.snapshot.channelHeads.map(head => [head.sessionId, head.reason]), [
      ["s_1", "proxy_backup_write_failed"],
      ["s_1", "native_recording_write_resumed"],
      ["recovered", "proxy_backup_write_resumed"],
    ]);
    // Window 2 MUST also receive latest live state events (agent_status, unread).
    assert.ok(
      win2.received.some((m) => m.type === "event" && m.event === "live.agent_status" && m.data?.data?.presence === "busy"),
      "Window 2 must receive latest live.agent_status",
    );
    assert.ok(
      win2.received.some((m) => m.type === "event" && m.event === "live.unread" && m.data?.data?.unreadCount === 3),
      "Window 2 must receive latest live.unread",
    );

    // 10:00:02 — Second half of answer + turn_end stream live to BOTH windows.
    const piece3 = {
      event: "live.piece",
      sessionId: "s_1",
      agentId: "a_1",
      liveSeq: 105,
      bridgeSeq: 105,
      data: { pieceKind: "text", turnId: "turn_live_mid", pieceSeq: 3, payload: { text: "second half." } },
    };
    const piece4 = {
      event: "live.piece",
      sessionId: "s_1",
      agentId: "a_1",
      liveSeq: 106,
      bridgeSeq: 106,
      data: { pieceKind: "turn_end", turnId: "turn_live_mid", pieceSeq: 4, pieceCount: 4, payload: { status: "completed" } },
    };
    emitFromClient({ type: "event", event: "live.piece", data: piece3 });
    emitFromClient({ type: "event", event: "live.piece", data: piece4 });

    const win2LiveAfterJoin = win2.received
      .filter((m) => m.type === "event" && m.event === "live.piece" && m.data?.data?.turnId === "turn_live_mid")
      .map((m) => m.data.data.pieceSeq);
    assert.deepEqual(win2LiveAfterJoin, [3, 4]);

    const win1AllMidSeqs = win1.received
      .filter((m) => m.type === "event" && m.event === "live.piece" && m.data?.data?.turnId === "turn_live_mid")
      .map((m) => m.data.data.pieceSeq);
    assert.deepEqual(win1AllMidSeqs, [1, 2, 3, 4]);

    host.stop();
  });

  it("evicts oldest ended open turns when cached frame payloads exceed MAX_CACHED_BYTES", async () => {
    const { MAX_CACHED_BYTES } = require("./bridgeLiveHost.cjs");
    let emitFromClient = null;
    const host = createBridgeLiveHost({
      nexusHome: "/tmp/fake-nexus-home",
      load: () => ({
        createBridgeLiveClient: ({ onEvent }) => {
          emitFromClient = onEvent;
          return {
            start() {},
            stop() {},
            async request() {
              return { ok: true };
            },
          };
        },
      }),
    });

    const ipcMain = createFakeIpcMain();
    host.connect(ipcMain, () => {});
    const win1 = { received: [] };
    const sender1 = { isDestroyed: () => false, send: (_ch, msg) => win1.received.push(msg), once() {} };
    ipcMain.send(SUBSCRIBE_CHANNEL, { sender: sender1 });

    emitFromClient({
      type: "subscribed",
      daemonBootId: "boot_bytes",
      cutoffSeq: 1,
      snapshot: { openTurns: [], recordedTurns: [] },
      replay: [],
    });

    const bigText = "x".repeat(2 * 1024 * 1024); // ~2 MiB per frame
    const totalTurns = Math.ceil(MAX_CACHED_BYTES / (2 * 1024 * 1024)) + 3;
    for (let i = 1; i <= totalTurns; i += 1) {
      emitFromClient({
        type: "event",
        event: "live.piece",
        data: {
          event: "live.piece",
          sessionId: "s_bytes",
          agentId: "a_bytes",
          liveSeq: i * 2,
          bridgeSeq: i * 2,
          data: { pieceKind: "text", turnId: `turn_${i}`, pieceSeq: 1, payload: { text: bigText } },
        },
      });
      emitFromClient({
        type: "event",
        event: "live.piece",
        data: {
          event: "live.piece",
          sessionId: "s_bytes",
          agentId: "a_bytes",
          liveSeq: i * 2 + 1,
          bridgeSeq: i * 2 + 1,
          data: { pieceKind: "turn_end", turnId: `turn_${i}`, pieceSeq: 2, pieceCount: 2, payload: { status: "completed" } },
        },
      });
    }

    const win2 = { received: [] };
    const sender2 = { isDestroyed: () => false, send: (_ch, msg) => win2.received.push(msg), once() {} };
    ipcMain.send(SUBSCRIBE_CHANNEL, { sender: sender2 });

    const sub = win2.received.find((m) => m.type === "subscribed");
    assert.ok(sub, "late-joining window must receive subscribed snapshot");
    const keptTurnIds = (sub.snapshot?.openTurns || []).flatMap((entry) =>
      (entry.frames || []).map((f) => f.data?.turnId).filter(Boolean),
    );
    assert.equal(keptTurnIds.includes("turn_1"), false, "oldest ended turn must be evicted under byte cap");
    assert.equal(keptTurnIds.includes(`turn_${totalTurns}`), true, "newest turn must stay cached");
    assert.ok(keptTurnIds.length < totalTurns * 2, "cached frames must stay bounded below MAX_CACHED_BYTES");
    assert.equal(sub.snapshot?.openTurnsTruncated, true, "eviction must be exposed via openTurnsTruncated");
    assert.ok((sub.snapshot?.openTurnsOmitted || 0) >= 1, "evicted count must be exposed");
    assert.deepEqual(sub.snapshot.omittedTurns[0], {
      sessionId: "s_bytes", agentId: "a_bytes", turnId: "turn_1",
    });

    host.stop();
  });

  it("keeps in-memory openTurns distinct from disk WAL replay across a second window and enforces scoped confirmation", () => {
    let emitFromClient = null;
    const host = createBridgeLiveHost({
      nexusHome: "/tmp/fake-nexus-home",
      load: () => ({
        createBridgeLiveClient: ({ onEvent }) => {
          emitFromClient = onEvent;
          return {
            start() {},
            stop() {},
            resetOffsets() {},
            async request() {
              return { ok: true };
            },
          };
        },
      }),
    });

    const ipcMain = createFakeIpcMain();
    host.connect(ipcMain, () => {});

    const makeWin = () => {
      const received = [];
      return {
        received,
        event: {
          sender: {
            isDestroyed: () => false,
            send(channel, payload) {
              if (channel === EVENT_CHANNEL) received.push(payload);
            },
            once() {},
          },
        },
      };
    };

    const win1 = makeWin();
    ipcMain.send(SUBSCRIBE_CHANNEL, win1.event);
    emitFromClient({
      type: "status",
      status: { available: true, daemonBootId: "boot_win2", capabilities: ["live_events"] },
    });
    // Empty initial snapshot + leftover disk WAL replay that MUST NOT leak into openTurns.
    emitFromClient({
      type: "subscribed",
      daemonBootId: "boot_win2",
      cutoffSeq: 5,
      snapshot: {
        event: "live.snapshot",
        data: { openTurns: [], recordedTurns: [] },
      },
      replay: [
        {
          walKey: "wal_disk_leftover",
          nextOffset: 1,
          frames: [
            {
              event: "live.piece",
              sessionId: "s_1",
              agentId: "a_1",
              liveSeq: 1,
              bridgeSeq: 1,
              data: { pieceKind: "text", turnId: "turn_disk_old", pieceSeq: 1, payload: { text: "Leftover disk WAL" } },
            },
          ],
        },
      ],
    });

    // Live turn A ends unconfirmed; live turn B is currently running.
    emitFromClient({
      type: "event",
      event: "live.piece",
      data: {
        event: "live.piece",
        sessionId: "s_1",
        agentId: "a_1",
        liveSeq: 10,
        bridgeSeq: 10,
        occurredAt: 1000,
        data: { pieceKind: "text", turnId: "turn_A", pieceSeq: 1, payload: { text: "Ended unconfirmed A" } },
      },
    });
    emitFromClient({
      type: "event",
      event: "live.piece",
      data: {
        event: "live.piece",
        sessionId: "s_1",
        agentId: "a_1",
        liveSeq: 11,
        bridgeSeq: 11,
        occurredAt: 1100,
        data: { pieceKind: "turn_end", turnId: "turn_A", pieceSeq: 2, pieceCount: 2, payload: { status: "completed" } },
      },
    });
    emitFromClient({
      type: "event",
      event: "live.piece",
      data: {
        event: "live.piece",
        sessionId: "s_1",
        agentId: "a_1",
        liveSeq: 12,
        bridgeSeq: 12,
        occurredAt: 2000,
        data: { pieceKind: "text", turnId: "turn_B", pieceSeq: 1, payload: { text: "Running B" } },
      },
    });

    // Sibling-session and helper-scoped complete receipts with the same turnId must NOT evict foreground s_1/turn_A.
    emitFromClient({
      type: "event",
      event: "live.turn_recorded",
      data: {
        sessionId: "s_other",
        agentId: "a_other",
        liveSeq: 13,
        bridgeSeq: 13,
        data: { turnId: "turn_A", complete: true, dropped: false },
      },
    });
    emitFromClient({
      type: "event",
      event: "live.turn_recorded",
      data: {
        sessionId: "s_1",
        agentId: "a_1",
        helperId: "h_sub",
        liveSeq: 14,
        bridgeSeq: 14,
        data: { turnId: "turn_A", helperId: "h_sub", complete: true, dropped: false },
      },
    });

    // Window 2 joins: must receive BOTH ended-unconfirmed A and running B in snapshot.data.openTurns,
    // with empty replay and zero leftover disk WAL.
    const win2 = makeWin();
    ipcMain.send(SUBSCRIBE_CHANNEL, win2.event);
    const sub2 = win2.received.find((m) => m.type === "subscribed");
    assert.ok(sub2);
    assert.deepEqual(sub2.replay, []);
    const openTurns2 = sub2.snapshot?.data?.openTurns || [];
    assert.deepEqual(
      openTurns2.map((t) => ({ turnId: t.turnId, ended: t.ended, count: t.frames.length })),
      [
        { turnId: "turn_A", ended: true, count: 2 },
        { turnId: "turn_B", ended: false, count: 1 },
      ],
    );
    assert.equal(
      openTurns2.some((t) => t.turnId === "turn_disk_old"),
      false,
      "disk WAL replay must never leak into openTurns",
    );

    // Exact foreground scoped receipt confirms s_1/turn_A -> Window 3 receives only running turn_B.
    emitFromClient({
      type: "event",
      event: "live.turn_recorded",
      data: {
        sessionId: "s_1",
        agentId: "a_1",
        liveSeq: 15,
        bridgeSeq: 15,
        data: { turnId: "turn_A", complete: true, dropped: false },
      },
    });
    const win3 = makeWin();
    ipcMain.send(SUBSCRIBE_CHANNEL, win3.event);
    const sub3 = win3.received.find((m) => m.type === "subscribed");
    assert.deepEqual(
      (sub3.snapshot?.data?.openTurns || []).map((t) => t.turnId),
      ["turn_B"],
    );

    // Nexus sends recording receipts on the same channel as streaming pieces.
    let seq = 15;
    const piece = (sessionId, turnId, pieceKind, fields, helperId = null) => {
      emitFromClient({
        type: "event", event: "live.piece",
        data: {
          event: "live.piece", sessionId, agentId: "a_" + sessionId.slice(2), helperId,
          liveSeq: ++seq, bridgeSeq: seq, data: { pieceKind, turnId, ...fields },
        },
      });
    };
    const receipt = {
      complete: true, dropped: false, missingPieces: [], expectedPieces: 3,
      recordedPieces: 3, payload: { recorded: true, complete: true },
    };
    // More than the cache limit over time, with only a few concurrent turns.
    for (let turn = 0; turn < 30; turn++) {
      for (let chat = 1; chat <= 10; chat++) {
        const session = "s_" + chat;
        const id = "saved_" + turn + "_" + chat;
        piece(session, id, "text", { pieceSeq: 1, payload: { text: "running" } });
        piece(session, id, "user_input", { pieceSeq: 2, payload: { text: "more" } });
        piece(session, id, "turn_end", { pieceSeq: 3 });
        piece(session, id, "turn_recorded", receipt);
      }
    }
    piece("s_10", "saved_29_10", "text", { pieceSeq: 1 });
    piece("s_1", "turn_B", "turn_recorded", receipt, "helper");
    piece("s_1", "turn_B", "turn_recorded", { ...receipt, missingPieces: [2] });
    piece("s_1", "unknown", "turn_recorded", { complete: false });
    const late = makeWin();
    ipcMain.send(SUBSCRIBE_CHANNEL, late.event);
    const snapshot = late.received.find((m) => m.type === "subscribed").snapshot.data;
    assert.ok(!snapshot.openTurnsTruncated);
    assert.deepEqual(snapshot.omittedTurns || [], []);
    assert.deepEqual(snapshot.openTurns.map(t => [t.sessionId, t.turnId, t.frames.length]), [
      ["s_1", "turn_B", 1],
    ]);
    assert.ok(snapshot.recordedTurns.some(r =>
      r.sessionId === "s_1" && r.helperId === "helper" && r.turnId === "turn_B"
    ));

    host.stop();
  });

  it("rejects unscoped live.turn_recorded receipts lacking sessionId and never evicts matching turnId across sessions", () => {
    let emitFromClient = null;
    const host = createBridgeLiveHost({
      nexusHome: "/tmp/fake-nexus-home",
      load: () => ({
        createBridgeLiveClient: ({ onEvent }) => {
          emitFromClient = onEvent;
          return {
            start() {},
            stop() {},
            resetOffsets() {},
            async request() {
              return { ok: true };
            },
          };
        },
      }),
    });

    const ipcMain = createFakeIpcMain();
    host.connect(ipcMain, () => {});
    const makeWin = () => {
      const received = [];
      return {
        received,
        event: {
          sender: {
            isDestroyed: () => false,
            send(channel, payload) {
              if (channel === EVENT_CHANNEL) received.push(payload);
            },
            once() {},
          },
        },
      };
    };

    const win1 = makeWin();
    ipcMain.send(SUBSCRIBE_CHANNEL, win1.event);
    emitFromClient({
      type: "status",
      status: { available: true, daemonBootId: "boot_unscoped", capabilities: ["live_events"] },
    });
    emitFromClient({
      type: "subscribed",
      daemonBootId: "boot_unscoped",
      cutoffSeq: 1,
      snapshot: { event: "live.snapshot", data: { openTurns: [], recordedTurns: [] } },
      replay: [],
    });

    // Both s1 and s2 have an open turn with identical turnId "turn_A".
    emitFromClient({
      type: "event",
      event: "live.piece",
      data: {
        event: "live.piece",
        sessionId: "s1",
        agentId: "a1",
        liveSeq: 2,
        bridgeSeq: 2,
        data: { pieceKind: "text", turnId: "turn_A", pieceSeq: 1, payload: { text: "s1 turn A" } },
      },
    });
    emitFromClient({
      type: "event",
      event: "live.piece",
      data: {
        event: "live.piece",
        sessionId: "s2",
        agentId: "a2",
        liveSeq: 3,
        bridgeSeq: 3,
        data: { pieceKind: "text", turnId: "turn_A", pieceSeq: 1, payload: { text: "s2 turn A" } },
      },
    });

    // Unscoped complete receipt lacking sessionId must be ignored (neither s1 nor s2 evicted).
    emitFromClient({
      type: "event",
      event: "live.turn_recorded",
      data: {
        liveSeq: 4,
        bridgeSeq: 4,
        data: { turnId: "turn_A", complete: true, dropped: false },
      },
    });

    const win2 = makeWin();
    ipcMain.send(SUBSCRIBE_CHANNEL, win2.event);
    const sub2 = win2.received.find((m) => m.type === "subscribed");
    assert.deepEqual(
      (sub2.snapshot?.data?.openTurns || []).map((t) => `${t.sessionId}/${t.turnId}`).sort(),
      ["s1/turn_A", "s2/turn_A"],
    );

    // Exact scoped receipt for s1/turn_A evicts only s1/turn_A, keeping s2/turn_A intact.
    emitFromClient({
      type: "event",
      event: "live.turn_recorded",
      data: {
        sessionId: "s1",
        liveSeq: 5,
        bridgeSeq: 5,
        data: { turnId: "turn_A", complete: true, dropped: false },
      },
    });

    const win3 = makeWin();
    ipcMain.send(SUBSCRIBE_CHANNEL, win3.event);
    const sub3 = win3.received.find((m) => m.type === "subscribed");
    assert.deepEqual(
      (sub3.snapshot?.data?.openTurns || []).map((t) => `${t.sessionId}/${t.turnId}`),
      ["s2/turn_A"],
    );

    host.stop();
  });

  it("clears per-turn omissions on authoritative full live.snapshot and enforces MAX_CACHED_OPEN_TURNS on empty truncated turns and rejected first frames", () => {
    const { MAX_CACHED_OPEN_TURNS, MAX_CACHED_BYTES } = require("./bridgeLiveHost.cjs");
    let emitFromClient = null;
    const host = createBridgeLiveHost({
      nexusHome: "/tmp/fake-nexus-home",
      load: () => ({
        createBridgeLiveClient: ({ onEvent }) => {
          emitFromClient = onEvent;
          return {
            start() {},
            stop() {},
            resetOffsets() {},
            async request() {
              return { ok: true };
            },
          };
        },
      }),
    });

    const ipcMain = createFakeIpcMain();
    host.connect(ipcMain, () => {});
    const makeWin = () => {
      const received = [];
      return {
        received,
        event: {
          sender: {
            isDestroyed: () => false,
            send(channel, payload) {
              if (channel === EVENT_CHANNEL) received.push(payload);
            },
            once() {},
          },
        },
      };
    };

    const win1 = makeWin();
    ipcMain.send(SUBSCRIBE_CHANNEL, win1.event);
    emitFromClient({
      type: "status",
      status: { available: true, daemonBootId: "boot_recover", capabilities: ["live_events"] },
    });
    // Subscribe with empty truncated turn A (frames: [], framesTruncated: true, framesOmitted: 1).
    emitFromClient({
      type: "subscribed",
      daemonBootId: "boot_recover",
      cutoffSeq: 1,
      snapshot: {
        event: "live.snapshot",
        data: {
          openTurns: [
            {
              sessionId: "s_1",
              agentId: "a_1",
              turnId: "turn_A",
              startedAt: 1000,
              ended: false,
              framesTruncated: true,
              framesOmitted: 1,
              frames: [],
            },
          ],
          recordedTurns: [],
        },
      },
      replay: [],
    });

    // Authoritative full live.snapshot restores turn A text cleanly (no truncation).
    emitFromClient({
      type: "event",
      event: "live.snapshot",
      data: {
        event: "live.snapshot",
        data: {
          openTurns: [
            {
              sessionId: "s_1",
              agentId: "a_1",
              turnId: "turn_A",
              startedAt: 1000,
              ended: false,
              frames: [
                {
                  event: "live.piece",
                  sessionId: "s_1",
                  agentId: "a_1",
                  liveSeq: 2,
                  bridgeSeq: 2,
                  data: { pieceKind: "text", turnId: "turn_A", pieceSeq: 1, payload: { text: "Restored A" } },
                },
              ],
            },
          ],
          recordedTurns: [],
        },
      },
    });

    const win2 = makeWin();
    ipcMain.send(SUBSCRIBE_CHANNEL, win2.event);
    const sub2 = win2.received.find((m) => m.type === "subscribed");
    const open2 = sub2.snapshot?.data?.openTurns || [];
    assert.equal(open2.length, 1);
    assert.equal(open2[0].turnId, "turn_A");
    assert.equal(open2[0].frames.length, 1);
    assert.equal(open2[0].frames[0].data.payload.text, "Restored A");
    assert.equal(open2[0].framesTruncated, undefined, "recovered turn must clear stale framesTruncated");
    assert.equal(open2[0].framesOmitted, undefined, "recovered turn must clear stale framesOmitted");

    // Snapshot with 300 empty truncated turns must strictly enforce MAX_CACHED_OPEN_TURNS (256).
    const emptyTruncTurns = Array.from({ length: 300 }, (_, i) => ({
      sessionId: "s_bulk",
      agentId: "a_bulk",
      turnId: `turn_empty_${i}`,
      startedAt: 2000 + i,
      ended: true,
      framesTruncated: true,
      framesOmitted: 1,
      frames: [],
    }));
    emitFromClient({
      type: "event",
      event: "live.snapshot",
      data: {
        event: "live.snapshot",
        data: { openTurns: emptyTruncTurns, recordedTurns: [] },
      },
    });

    // Also emit an oversized rejected first frame for a new turn -> total entries must stay <= 256.
    emitFromClient({
      type: "event",
      event: "live.piece",
      data: {
        event: "live.piece",
        sessionId: "s_bulk",
        agentId: "a_bulk",
        liveSeq: 999,
        bridgeSeq: 999,
        data: { pieceKind: "text", turnId: "turn_huge_first", pieceSeq: 1, payload: { text: "x".repeat(MAX_CACHED_BYTES + 1024) } },
      },
    });

    const win3 = makeWin();
    ipcMain.send(SUBSCRIBE_CHANNEL, win3.event);
    const sub3 = win3.received.find((m) => m.type === "subscribed");
    const open3 = sub3.snapshot?.data?.openTurns || [];
    assert.ok(
      open3.length <= MAX_CACHED_OPEN_TURNS,
      `expected <= ${MAX_CACHED_OPEN_TURNS} openTurns, got ${open3.length}`,
    );
    assert.equal(sub3.snapshot?.data?.openTurnsTruncated, true);
    assert.ok((sub3.snapshot?.data?.openTurnsOmitted || 0) >= 45);
    const hugeEntry = open3.find((t) => t.turnId === "turn_huge_first");
    assert.ok(hugeEntry, "rejected oversized first frame entry should remain tracked with truncation");
    assert.equal(hugeEntry.framesTruncated, true);
    assert.equal(hugeEntry.framesOmitted, 1);

    host.stop();
  });
});

it("retires a pending SDK connection on unsubscribe and recovers on the next subscription", async () => {
  const { nexusWindows } = require("./nexusPort.cjs");
  const { UNSUBSCRIBE_CHANNEL } = require("./bridgeLiveHost.cjs");
  const { EventEmitter } = require("node:events");
  const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false, send() {} });
  const event = { sender, senderFrame: sender.mainFrame };
  const ipc = createFakeIpcMain();
  let ready;
  const windows = nexusWindows(() => new Promise(resolve => { ready = resolve; }));
  const host = createBridgeLiveHost({ windows, nexusHome: "/tmp/test-home",
    load: () => ({ createBridgeLiveClient({ onEvent }) {
      return { start: () => onEvent({ type: "status", status: { available: true, daemonBootId: "boot" } }), stop() {} };
    } }) });
  host.connect(ipc);
  const connect = () => ipc.invoke("lens:nexus-connect", event);
  assert.equal(await connect(), undefined);
  ipc.send(SUBSCRIBE_CHANNEL, event);
  const pending = connect();
  ipc.send(UNSUBSCRIBE_CHANNEL, event);
  ipc.send(SUBSCRIBE_CHANNEL, event);
  ready({ daemonBootId: "boot", nodeId: "local", capabilities: [] });
  assert.equal(await pending, undefined);
  assert.equal((await connect()).daemonBootId, "boot");
  host.stop();
});
