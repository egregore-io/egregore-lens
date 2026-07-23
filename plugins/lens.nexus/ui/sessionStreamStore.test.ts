import { describe, expect, it, vi } from "vitest";
import {
  NexusSessionStreamStore,
  SESSION_STREAM_ROW_LIMIT,
} from "./sessionStreamStore";

const partialRow = {
  id: "m1",
  messageId: "m1",
  streamEventId: "10",
  sourceSeq: "10",
  role: "agent",
  from: "osprey",
  when: 1,
  text: "Hello ",
};

describe("NexusSessionStreamStore", () => {
  it("stores one exact-session terminal prompt receipt and dedupes replay", () => {
    const accepted = vi.fn();
    const store = new NexusSessionStreamStore(accepted);
    store.bindRuntimeSession("osprey", "s_osprey");
    const receipt = {
      session: "osprey",
      runtimeSessionId: "s_osprey",
      op: "command_receipt" as const,
      commandKind: "harness.prompt",
      commandId: "cmd-1",
      clientId: "client-1",
      sessionId: "s_osprey",
      state: "completed" as const,
      revision: 2,
      seq: 3,
      callerId: "s_human",
      callerKind: "local.human",
      callerName: "Operator",
      callerSessionId: "s_human",
      result: {
        delivered: true,
        appliedModel: {
          catalogRevision: "catalog-1",
          modelId: "model-1",
          runtimeId: "runtime-1",
          adapterGeneration: "adapter-1",
          nativeAckId: "native-1",
        },
      },
    };

    store.apply(receipt);
    store.apply(receipt);

    expect(accepted).toHaveBeenCalledOnce();
    expect(accepted).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: "client-1",
        sessionId: "s_osprey",
        state: "completed",
      }),
    );
    expect(store.getSnapshot("osprey").commandReceipts.size).toBe(1);
  });

  it("keeps same-label exact lanes distinct and settles each receipt once", () => {
    const accepted = vi.fn();
    const store = new NexusSessionStreamStore(accepted);
    const oldLane = JSON.stringify(["http://gateway", "a_shared", "s_old"]);
    const newLane = JSON.stringify(["http://gateway", "a_shared", "s_new"]);
    store.bindRuntimeSession(oldLane, "s_old");
    store.bindRuntimeSession(newLane, "s_new");
    const receipt = (laneKey: string, sessionId: string, nativeAckId: string) =>
      ({
        laneKey,
        session: "worker",
        runtimeSessionId: sessionId,
        agentId: "a_shared",
        gateway: "http://gateway",
        op: "command_receipt" as const,
        commandKind: "harness.prompt",
        commandId: `cmd:${sessionId}`,
        clientId: "client-same",
        sessionId,
        state: "completed" as const,
        revision: 2,
        seq: 3,
        callerId: "s_human",
        callerKind: "local.human",
        callerName: "Operator",
        callerSessionId: "s_human",
        result: {
          delivered: true,
          appliedModel: {
            catalogRevision: `catalog:${sessionId}`,
            modelId: `model:${sessionId}`,
            runtimeId: `runtime:${sessionId}`,
            adapterGeneration: `adapter:${sessionId}`,
            nativeAckId,
          },
        },
      }) as Parameters<NexusSessionStreamStore["apply"]>[0] & {
        laneKey: string;
        agentId: string;
        gateway: string;
      };

    store.apply(receipt(newLane, "s_new", "native-new"));
    store.apply(receipt(oldLane, "s_old", "native-old"));
    store.apply(receipt(newLane, "s_new", "native-new"));

    expect(store.getSnapshot(oldLane).commandReceipts.size).toBe(1);
    expect(store.getSnapshot(newLane).commandReceipts.size).toBe(1);
    expect(accepted).toHaveBeenCalledTimes(2);
    expect(accepted).toHaveBeenCalledWith(
      expect.objectContaining({ laneKey: oldLane, sessionId: "s_old" }),
    );
    expect(accepted).toHaveBeenCalledWith(
      expect.objectContaining({ laneKey: newLane, sessionId: "s_new" }),
    );
  });

  it("stores a result-only PromptResponse without fabricating applied proof", () => {
    const accepted = vi.fn();
    const store = new NexusSessionStreamStore(accepted);
    store.bindRuntimeSession("osprey", "s_osprey");

    store.apply({
      session: "osprey",
      runtimeSessionId: "s_osprey",
      op: "command_receipt",
      commandKind: "harness.prompt",
      commandId: "cmd-ordinary",
      clientId: "client-ordinary",
      sessionId: "s_osprey",
      state: "completed",
      revision: 2,
      seq: 3,
      callerId: "s_human",
      callerKind: "local.human",
      callerName: "Operator",
      callerSessionId: "s_human",
      result: { delivered: false },
    });

    expect(accepted).toHaveBeenCalledWith(
      expect.objectContaining({
        result: { delivered: false },
      }),
    );
  });

  it("fails closed on foreign, missing, malformed-authority, and conflicting receipts", () => {
    const accepted = vi.fn();
    const store = new NexusSessionStreamStore(accepted);
    store.bindRuntimeSession("osprey", "s_osprey");
    const base = {
      session: "osprey",
      runtimeSessionId: "s_osprey",
      op: "command_receipt" as const,
      commandKind: "harness.prompt",
      commandId: "cmd-1",
      clientId: "client-1",
      sessionId: "s_osprey",
      state: "completed" as const,
      revision: 2,
      seq: 3,
      callerId: "s_human",
      callerKind: "local.human",
      callerName: "Operator",
      callerSessionId: "s_human",
      result: {
        delivered: true,
        appliedModel: {
          catalogRevision: "catalog-1",
          modelId: "model-1",
          runtimeId: "runtime-1",
          adapterGeneration: "adapter-1",
          nativeAckId: "native-1",
        },
      },
    };

    store.apply({ ...base, callerId: undefined });
    expect(accepted).not.toHaveBeenCalled();
    store.apply({
      ...base,
      callerAgentId: 42 as unknown as string,
    });
    expect(accepted).not.toHaveBeenCalled();
    store.apply({ ...base, callerId: "s_foreign" });
    expect(accepted).not.toHaveBeenCalled();
    store.apply({
      ...base,
      callerId: "a_foreign",
      callerAgentId: "a_operator",
    });
    expect(accepted).not.toHaveBeenCalled();
    store.apply({ ...base, sessionId: "s_foreign" });
    store.apply({ ...base, clientId: "" });
    store.apply(base);
    store.apply({
      ...base,
      result: {
        ...base.result,
        appliedModel: {
          ...base.result.appliedModel,
          modelId: "conflicting-model",
        },
      },
    });

    expect(accepted).toHaveBeenCalledOnce();
    expect(store.getSnapshot("osprey").commandReceipts.size).toBe(1);
  });

  it("validates typed prompt and steer results while carrying result-less commands", () => {
    const accepted = vi.fn();
    const store = new NexusSessionStreamStore(accepted);
    store.bindRuntimeSession("osprey", "s_osprey");
    const base = {
      session: "osprey",
      runtimeSessionId: "s_osprey",
      op: "command_receipt" as const,
      sessionId: "s_osprey",
      state: "completed" as const,
      revision: 1,
      seq: 1,
      callerId: "s_human",
      callerKind: "local.human",
      callerName: "Operator",
      callerSessionId: "s_human",
    };

    store.apply({
      ...base,
      commandKind: "harness.prompt",
      commandId: "cmd-prompt-invalid",
      clientId: "client-prompt-invalid",
      result: {
        delivered: true,
        modelSelection: { modelId: "request-shaped-not-proof" },
      },
    });
    store.apply({
      ...base,
      commandKind: "harness.steer",
      commandId: "cmd-steer-invalid",
      clientId: "client-steer-invalid",
      result: { accepted: true, delivery: "invented" },
    });
    expect(accepted).not.toHaveBeenCalled();

    store.apply({
      ...base,
      commandKind: "harness.prompt",
      commandId: "cmd-prompt",
      clientId: "client-prompt",
      result: { delivered: true },
    });
    store.apply({
      ...base,
      commandKind: "harness.steer",
      commandId: "cmd-steer",
      clientId: "client-steer",
      result: { accepted: true, delivery: "steered" },
    });
    store.apply({
      ...base,
      commandKind: "harness.interrupt",
      commandId: "cmd-interrupt",
      clientId: "client-interrupt",
    });
    store.apply({
      ...base,
      commandKind: "harness.compact",
      commandId: "cmd-compact",
      clientId: "client-compact",
    });

    expect(accepted.mock.calls.map(([receipt]) => receipt.commandKind)).toEqual(
      [
        "harness.prompt",
        "harness.steer",
        "harness.interrupt",
        "harness.compact",
      ],
    );
    expect(store.getSnapshot("osprey").commandReceipts.size).toBe(4);
  });

  it("isolates the same receipt client id across runtime-session rebinds", () => {
    const accepted = vi.fn();
    const store = new NexusSessionStreamStore(accepted);
    const receipt = (sessionId: string, commandId: string) => ({
      session: "osprey",
      runtimeSessionId: sessionId,
      op: "command_receipt" as const,
      commandKind: "harness.prompt",
      commandId,
      clientId: "same-client",
      sessionId,
      state: "failed" as const,
      revision: 1,
      seq: 1,
      callerId: "s_human",
      callerKind: "local.human",
      callerName: "Operator",
      callerSessionId: "s_human",
      error: { code: -32001, message: "apply failed" },
    });

    store.apply(receipt("s_unbound", "cmd-unbound"));
    expect(accepted).not.toHaveBeenCalled();

    store.bindRuntimeSession("osprey", "s_one");
    store.apply(receipt("s_one", "cmd-one"));
    store.bindRuntimeSession("osprey", "s_two");
    store.apply(receipt("s_one", "cmd-stale"));
    store.apply(receipt("s_two", "cmd-two"));

    expect(accepted).toHaveBeenCalledTimes(2);
    expect(
      accepted.mock.calls.map(([value]) => [value.sessionId, value.commandId]),
    ).toEqual([
      ["s_one", "cmd-one"],
      ["s_two", "cmd-two"],
    ]);
    expect(store.getSnapshot("osprey").commandReceipts.size).toBe(1);
  });

  it("dedupes the exact receipt across display-name aliases", () => {
    const accepted = vi.fn();
    const store = new NexusSessionStreamStore(accepted);
    const receipt = (session: string) => ({
      session,
      runtimeSessionId: "s_same",
      op: "command_receipt" as const,
      commandKind: "harness.prompt",
      commandId: "cmd-same",
      clientId: "client-same",
      sessionId: "s_same",
      state: "failed" as const,
      revision: 1,
      seq: 1,
      callerId: "s_human",
      callerKind: "local.human",
      callerName: "Operator",
      callerSessionId: "s_human",
      error: { code: -32001, message: "apply failed" },
    });
    store.bindRuntimeSession("osprey", "s_same");
    store.bindRuntimeSession("apollo", "s_same");

    store.apply(receipt("osprey"));
    store.apply(receipt("apollo"));

    expect(accepted).toHaveBeenCalledOnce();
  });

  it("discards a deleted identity's rebuildable live projection", () => {
    const store = new NexusSessionStreamStore();
    store.seed(
      "harbor",
      [{ id: "m1", role: "agent", when: 1, text: "stale" }],
      true,
    );
    const notify = vi.fn();
    store.subscribe(notify);

    store.discard("harbor");

    expect(store.getSnapshot("harbor").rows.size).toBe(0);
    expect(store.getSnapshot("harbor").turnActive).toBe(false);
    expect(store.getArtifactRevision("harbor")).toBe(0);
    expect(notify).toHaveBeenCalledOnce();
  });

  it("folds a replay batch with one React notification", () => {
    const store = new NexusSessionStreamStore();
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    store.applyBatch([
      { session: "osprey", op: "upsert", row: partialRow },
      {
        session: "osprey",
        op: "append_text",
        rowId: "m1",
        delta: "world",
        sourceEventId: "event-11",
        sourceSeq: "11",
      },
      {
        session: "osprey",
        op: "settle",
        rowId: "m1",
        sourceEventId: "event-12",
        sourceSeq: "12",
      },
    ]);

    expect(notifications).toBe(1);
    expect([...store.getSnapshot("osprey").rows.values()]).toEqual([
      expect.objectContaining({ text: "Hello world" }),
    ]);
  });

  it("dedupes replayed deltas by source event identity", () => {
    const store = new NexusSessionStreamStore();
    store.apply({ session: "osprey", op: "upsert", row: partialRow });
    const delta = {
      session: "osprey",
      op: "append_text" as const,
      rowId: "m1",
      delta: "world",
      sourceEventId: "event-11",
      sourceSeq: "11",
    };

    store.apply(delta);
    store.apply(delta);

    expect([...store.getSnapshot("osprey").rows.values()]).toEqual([
      expect.objectContaining({ messageId: "m1", text: "Hello world" }),
    ]);
  });

  it("redraws a partial row from a settled reconnect snapshot without duplication", () => {
    const store = new NexusSessionStreamStore();
    store.seed("osprey", [partialRow], false);

    // Socket drops with only "Hello " visible. The reconnect bootstrap is
    // authoritative and replaces that row by the same stable message id.
    store.seed(
      "osprey",
      [{ ...partialRow, sourceSeq: "12", text: "Hello world" }],
      false,
      store.getSnapshot("osprey").revision,
    );

    const rows = [...store.getSnapshot("osprey").rows.values()];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(
      expect.objectContaining({ messageId: "m1", text: "Hello world" }),
    );
  });

  it("does not let a bootstrap snapshot rewind a row pushed while it was loading", () => {
    const store = new NexusSessionStreamStore();
    const startRevision = store.getSnapshot("osprey").revision;
    store.apply({
      session: "osprey",
      op: "upsert",
      row: { ...partialRow, text: "new live text" },
      sourceEventId: "live-11",
      sourceSeq: "10",
    });

    store.seed(
      "osprey",
      [{ ...partialRow, text: "stale" }],
      false,
      startRevision,
    );

    expect([...store.getSnapshot("osprey").rows.values()]).toEqual([
      expect.objectContaining({ text: "new live text" }),
    ]);
  });

  it("replaces settled stale-cursor rows while preserving a concurrent live redraw", () => {
    const store = new NexusSessionStreamStore();
    store.seed("osprey", [{ ...partialRow, text: "verified cache" }], false, 0, {
      hasBefore: false,
      hasAfter: false,
      beforeCursor: { rowId: "turn-1", seq: 1 },
      afterCursor: { rowId: "turn-1", seq: 1 },
      headRootId: "root-1",
      headRevision: 1,
    });
    store.invalidatePactCursors("osprey");
    const startRevision = store.getSnapshot("osprey").revision;
    store.apply({
      session: "osprey",
      op: "upsert",
      row: { ...partialRow, text: "live redraw", sourceSeq: "12" },
      sourceEventId: "live-12",
      sourceSeq: "12",
    });

    store.seed(
      "osprey",
      [
        {
          ...partialRow,
          id: "m2",
          messageId: "m2",
          when: 2,
          text: "fresh latest page",
        },
      ],
      true,
      startRevision,
      {
        hasBefore: false,
        hasAfter: false,
        beforeCursor: { rowId: "turn-2", seq: 2 },
        afterCursor: { rowId: "turn-2", seq: 2 },
        headRootId: "root-1",
        headRevision: 2,
      },
      true,
    );

    expect(
      [...store.getSnapshot("osprey").rows.values()].map((row) => row.text),
    ).toEqual(["live redraw", "fresh latest page"]);
    expect(store.getSnapshot("osprey").afterCursor).toEqual({
      rowId: "turn-2",
      seq: 2,
    });
  });

  it("lets a provably newer settled bootstrap replace a partial live row", () => {
    const store = new NexusSessionStreamStore();
    const startRevision = store.getSnapshot("osprey").revision;
    store.apply({
      session: "osprey",
      op: "upsert",
      row: { ...partialRow, sourceSeq: "10", text: "partial" },
      sourceEventId: "live-10",
      sourceSeq: "10",
    });

    store.seed(
      "osprey",
      [{ ...partialRow, sourceSeq: "12", text: "settled answer" }],
      false,
      startRevision,
    );

    expect([...store.getSnapshot("osprey").rows.values()]).toEqual([
      expect.objectContaining({ text: "settled answer", sourceSeq: "12" }),
    ]);
  });

  it("uses row sourceSeq when an upsert omits top-level sourceSeq", () => {
    const store = new NexusSessionStreamStore();
    store.apply({
      session: "osprey",
      op: "upsert",
      row: { ...partialRow, sourceSeq: "12", text: "newer" },
    });
    store.apply({
      session: "osprey",
      op: "upsert",
      row: { ...partialRow, sourceSeq: "10", text: "stale" },
      sourceEventId: "stale-upsert",
    });

    expect([...store.getSnapshot("osprey").rows.values()]).toEqual([
      expect.objectContaining({ text: "newer", sourceSeq: "12" }),
    ]);
  });

  it("uses an authoritative settled upsert to replace an incomplete row", () => {
    const store = new NexusSessionStreamStore();
    store.apply({ session: "osprey", op: "upsert", row: partialRow });
    store.apply({
      session: "osprey",
      op: "upsert",
      row: { ...partialRow, sourceSeq: "12", text: "Hello world" },
      sourceEventId: "event-end",
      sourceSeq: "12",
    });

    expect([...store.getSnapshot("osprey").rows.values()]).toEqual([
      expect.objectContaining({ messageId: "m1", text: "Hello world" }),
    ]);
  });

  it("prepends a durable cursor page without replacing the live overlay", () => {
    const store = new NexusSessionStreamStore();
    store.seed(
      "osprey",
      [
        { ...partialRow, id: "m2", messageId: "m2", when: 2, text: "tail" },
        { ...partialRow, id: "m3", messageId: "m3", when: 3, text: "partial" },
      ],
      true,
      0,
      {
        hasBefore: true,
        beforeCursor: { rowId: "turn-2", seq: 2 },
        headRootId: "root-1",
        headRevision: 3,
      },
    );
    store.apply({
      session: "osprey",
      op: "upsert",
      row: {
        ...partialRow,
        id: "m3",
        messageId: "m3",
        when: 3,
        text: "complete live redraw",
        sourceSeq: "12",
      },
    });
    store.setHistoryLoading("osprey", true);

    expect(
      store.prependPage(
        "osprey",
        [
          { ...partialRow, id: "m1", messageId: "m1", when: 1, text: "old" },
          { ...partialRow, id: "m3", messageId: "m3", when: 3, text: "stale" },
        ],
        {
          hasBefore: false,
          beforeCursor: { rowId: "turn-1", seq: 1 },
          headRootId: "root-1",
          headRevision: 3,
        },
      ),
    ).toBe(true);

    const snapshot = store.getSnapshot("osprey");
    expect([...snapshot.rows.values()].map((row) => row.text)).toEqual([
      "old",
      "tail",
      "complete live redraw",
    ]);
    expect(snapshot.hasBefore).toBe(false);
    expect(snapshot.loadingBefore).toBe(false);
    expect(snapshot.beforeCursor?.rowId).toBe("turn-1");
  });

  it("rejects an older page from a replaced PACT ledger", () => {
    const store = new NexusSessionStreamStore();
    store.seed("osprey", [partialRow], false, 0, {
      hasBefore: true,
      beforeCursor: { rowId: "turn-1" },
      headRootId: "root-new",
      headRevision: 2,
    });
    store.setHistoryLoading("osprey", true);

    expect(
      store.prependPage("osprey", [], {
        hasBefore: false,
        beforeCursor: null,
        headRootId: "root-old",
        headRevision: 1,
      }),
    ).toBe(false);
    expect(store.getSnapshot("osprey").loadingBefore).toBe(false);
    expect(store.getSnapshot("osprey").pactRootId).toBe("root-new");
  });

  it("appends only new PACT rows without rewinding older-page progress", () => {
    const store = new NexusSessionStreamStore();
    store.seed(
      "osprey",
      [
        { ...partialRow, id: "m2", messageId: "m2", when: 2, text: "two" },
        { ...partialRow, id: "m3", messageId: "m3", when: 3, text: "three" },
      ],
      false,
      0,
      {
        hasBefore: true,
        hasAfter: false,
        beforeCursor: { rowId: "turn-2", seq: 2 },
        afterCursor: { rowId: "turn-3", seq: 3 },
        headRootId: "root-1",
        headRevision: 3,
      },
    );
    store.prependPage(
      "osprey",
      [{ ...partialRow, id: "m1", messageId: "m1", when: 1, text: "one" }],
      {
        hasBefore: false,
        hasAfter: true,
        beforeCursor: { rowId: "turn-1", seq: 1 },
        afterCursor: { rowId: "turn-1", seq: 1 },
        headRootId: "root-1",
        headRevision: 3,
      },
    );

    expect(
      store.appendPage(
        "osprey",
        [{ ...partialRow, id: "m4", messageId: "m4", when: 4, text: "four" }],
        {
          hasBefore: true,
          hasAfter: false,
          beforeCursor: { rowId: "turn-4", seq: 4 },
          afterCursor: { rowId: "turn-4", seq: 4 },
          headRootId: "root-1",
          headRevision: 4,
        },
      ),
    ).toBe(true);

    const snapshot = store.getSnapshot("osprey");
    expect([...snapshot.rows.values()].map((row) => row.text)).toEqual([
      "one",
      "two",
      "three",
      "four",
    ]);
    expect(snapshot.hasBefore).toBe(false);
    expect(snapshot.beforeCursor).toEqual({ rowId: "turn-1", seq: 1 });
    expect(snapshot.afterCursor).toEqual({ rowId: "turn-4", seq: 4 });
  });

  it("bounds correlated input results for long-lived sessions", () => {
    const store = new NexusSessionStreamStore();
    for (let index = 0; index < 140; index += 1) {
      store.apply({
        session: "osprey",
        op: "input_ack",
        clientMessageId: `client-${index}`,
      });
    }

    const results = store.getSnapshot("osprey").inputResults;
    expect(results.size).toBe(128);
    expect(results.has("client-0")).toBe(false);
    expect(results.has("client-139")).toBe(true);
  });

  it("keeps a pushed queue transition newer than reconnect hydration", () => {
    const store = new NexusSessionStreamStore();
    const queued = {
      commandId: "cmd-1",
      clientMessageId: "client-1",
      sessionId: "session-1",
      text: "durable command",
      state: "queued" as const,
      createdAt: 1,
      revision: 3,
      sequence: 10,
    };
    store.apply({
      session: "osprey",
      op: "queue_snapshot",
      commands: [queued],
      queueRevision: 3,
      queueSequence: 10,
      redirectMode: "native_steer",
      turnActive: true,
    });
    store.apply({
      session: "osprey",
      op: "queue_transition",
      command: { ...queued, state: "claimed", revision: 4, sequence: 11 },
      queueRevision: 4,
      queueSequence: 11,
    });
    store.apply({
      session: "osprey",
      op: "queue_snapshot",
      commands: [queued],
      queueRevision: 3,
      queueSequence: 10,
    });

    const state = store.getSnapshot("osprey");
    expect(state.queueCommands.get("cmd-1")?.state).toBe("claimed");
    expect(state.queueRevision).toBe(4);
    expect(state.queueSequence).toBe(11);
    expect(state.redirectMode).toBe("native_steer");
    expect(state.turnActive).toBe(true);
  });

  it("resets stale queue authority when an agent binds a new runtime session", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("osprey", "session-old");
    store.apply({
      session: "osprey",
      runtimeSessionId: "session-old",
      op: "queue_snapshot",
      commands: [
        {
          commandId: "stale-command",
          sessionId: "session-old",
          text: "must not survive rollover",
          state: "queued",
          createdAt: 1,
          revision: 7,
          sequence: 20,
        },
      ],
      queueRevision: 20,
      queueSequence: 20,
    });

    store.bindRuntimeSession("osprey", "session-current");

    const state = store.getSnapshot("osprey");
    expect(state.runtimeSessionId).toBe("session-current");
    expect(state.queueCommands.size).toBe(0);
    expect(state.queueRevision).toBe(0);
    expect(state.queueSequence).toBe(0);
  });

  it("surfaces a typed queue-authority outage and its explicit restore", () => {
    // Gateway wire contract (Prism, m_01234567bd3ee040256dde799db925e2):
    // fatal:false queue.err degrades queue authority only; queue.restored
    // flips it back without requiring a fresh queue.snapshot.
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("osprey", "session-1");
    expect(store.getSnapshot("osprey").queueAuthority.available).toBe(true);

    store.apply({
      session: "osprey",
      op: "queue_authority",
      available: false,
      error: "event page poll failed",
      phase: "events",
    });
    let state = store.getSnapshot("osprey");
    expect(state.queueAuthority.available).toBe(false);
    expect(state.queueAuthority.error).toBe("event page poll failed");
    expect(state.queueAuthority.phase).toBe("events");

    store.apply({
      session: "osprey",
      op: "queue_authority",
      available: true,
      seq: 7,
    });
    state = store.getSnapshot("osprey");
    expect(state.queueAuthority.available).toBe(true);
    expect(state.queueAuthority.error).toBeNull();
    expect(state.queueAuthority.phase).toBeNull();
    expect(state.queueAuthority.restoredSeq).toBe(7);
  });

  it("ignores malformed queue_authority frames instead of clearing a real outage", () => {
    // Bravo's review (m_012345675cd54e08d9490b541b0d0cbe): restore must
    // require explicit available === true. A malformed frame with absent
    // or non-boolean availability must not clear a degraded state.
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("osprey", "session-1");
    store.apply({
      session: "osprey",
      op: "queue_authority",
      available: false,
      error: "event page poll failed",
      phase: "events",
    });
    expect(store.getSnapshot("osprey").queueAuthority.available).toBe(false);

    // Absent availability.
    store.apply({ session: "osprey", op: "queue_authority" });
    expect(store.getSnapshot("osprey").queueAuthority.available).toBe(false);
    expect(store.getSnapshot("osprey").queueAuthority.error).toBe(
      "event page poll failed",
    );

    // Non-boolean availability.
    store.apply({
      session: "osprey",
      op: "queue_authority",
      available: "true" as unknown as boolean,
    });
    expect(store.getSnapshot("osprey").queueAuthority.available).toBe(false);
    store.apply({
      session: "osprey",
      op: "queue_authority",
      available: 1 as unknown as boolean,
    });
    expect(store.getSnapshot("osprey").queueAuthority.available).toBe(false);
    expect(store.getSnapshot("osprey").queueAuthority.phase).toBe("events");

    // Only the explicit boolean restore clears it.
    store.apply({
      session: "osprey",
      op: "queue_authority",
      available: true,
      seq: 9,
    });
    expect(store.getSnapshot("osprey").queueAuthority.available).toBe(true);
    expect(store.getSnapshot("osprey").queueAuthority.restoredSeq).toBe(9);
  });

  it("keeps typed degradation through queue_snapshot until explicit queue.restored", () => {
    // Bravo's correction (via Prism, m_012345671ed1b38cd01f4b1196cc5231):
    // in typed mode a queue.snapshot hydrates queue contents but must NOT
    // clear queue-authority degradation. Only explicit queue.restored does.
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("osprey", "session-1");
    store.apply({
      session: "osprey",
      op: "queue_authority",
      available: false,
      error: "event page poll failed",
      phase: "events",
    });
    store.apply({
      session: "osprey",
      op: "queue_authority",
      available: false,
      error: "snapshot refresh failed",
      phase: "refresh",
    });

    // Overlap: a snapshot arrives while degraded — contents hydrate,
    // authority stays down.
    store.apply({
      session: "osprey",
      op: "queue_snapshot",
      commands: [
        {
          commandId: "cmd-1",
          text: "queued while degraded",
          state: "queued",
          createdAt: 1,
          revision: 3,
          sequence: 3,
        },
      ],
      queueRevision: 3,
      queueSequence: 3,
      redirectMode: "native_steer",
    });
    let state = store.getSnapshot("osprey");
    expect(state.queueCommands.has("cmd-1")).toBe(true);
    expect(state.queueAuthority.available).toBe(false);
    expect(state.queueAuthority.phase).toBe("refresh");

    store.apply({
      session: "osprey",
      op: "queue_authority",
      available: true,
      seq: 4,
    });
    state = store.getSnapshot("osprey");
    expect(state.queueAuthority.available).toBe(true);
    expect(state.queueAuthority.restoredSeq).toBe(4);
  });

  it("clears a degraded queue authority when a new runtime session binds", () => {
    // Reconnect lands on a fresh socket/lane: stale outage state must not
    // haunt the new runtime session's affordance.
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("osprey", "session-old");
    store.apply({
      session: "osprey",
      op: "queue_authority",
      available: false,
      error: "snapshot refresh failed",
      phase: "refresh",
    });
    expect(store.getSnapshot("osprey").queueAuthority.available).toBe(false);

    store.bindRuntimeSession("osprey", "session-new");
    const state = store.getSnapshot("osprey");
    expect(state.queueAuthority.available).toBe(true);
    expect(state.queueAuthority.error).toBeNull();
  });

  it("dismisses a read-only queue row locally without mutating daemon state", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("osprey", "session-1");
    const failed = {
      commandId: "failed-command",
      sessionId: "session-1",
      text: "failed once",
      state: "failed" as const,
      createdAt: 1,
      revision: 2,
      sequence: 3,
    };
    store.apply({
      session: "osprey",
      runtimeSessionId: "session-1",
      op: "queue_snapshot",
      commands: [failed],
      queueRevision: 3,
      queueSequence: 3,
    });

    store.dismissQueueCommand("osprey", "failed-command");
    expect(store.getSnapshot("osprey").queueCommands.size).toBe(0);

    store.apply({
      session: "osprey",
      runtimeSessionId: "session-1",
      op: "queue_snapshot",
      commands: [failed],
      queueRevision: 3,
      queueSequence: 3,
    });
    expect(store.getSnapshot("osprey").queueCommands.size).toBe(0);
  });

  it("reconciles an optimistic saving row by stable clientMessageId", () => {
    const store = new NexusSessionStreamStore();
    store.apply({
      session: "osprey",
      op: "queue_transition",
      command: {
        commandId: "client-1",
        clientMessageId: "client-1",
        text: "optimistic",
        state: "saving",
        createdAt: 1,
      },
    });
    store.apply({
      session: "osprey",
      op: "queue_transition",
      command: {
        commandId: "cmd-1",
        clientMessageId: "client-1",
        sessionId: "session-1",
        text: "optimistic",
        state: "queued",
        createdAt: 1,
        revision: 1,
        sequence: 1,
      },
      queueRevision: 1,
      queueSequence: 1,
    });

    const commands = store.getSnapshot("osprey").queueCommands;
    expect([...commands.keys()]).toEqual(["cmd-1"]);
    expect(commands.get("cmd-1")).toEqual(
      expect.objectContaining({
        clientMessageId: "client-1",
        state: "queued",
      }),
    );
  });

  it("removes a regenerated semantic replay row by stable id", () => {
    const store = new NexusSessionStreamStore();
    store.apply({
      session: "osprey",
      op: "upsert",
      row: { ...partialRow, messageId: "replayed", id: "replayed" },
    });
    store.apply({ session: "osprey", op: "remove", rowId: "replayed" });

    expect(store.getSnapshot("osprey").rows.has("replayed")).toBe(false);
    expect(store.getSnapshot("osprey").rowRevisions.has("replayed")).toBe(false);
  });

  it("bounds disposable rows and their revisions while preserving open rows", () => {
    const store = new NexusSessionStreamStore();
    for (let index = 0; index < SESSION_STREAM_ROW_LIMIT; index += 1) {
      store.apply({
        session: "osprey",
        op: "upsert",
        row: {
          ...partialRow,
          id: `m${index}`,
          messageId: `m${index}`,
          when: index,
          text: `settled-${index}`,
        },
      });
    }
    store.apply({
      session: "osprey",
      op: "upsert",
      row: {
        ...partialRow,
        id: "open-row",
        messageId: "open-row",
        when: SESSION_STREAM_ROW_LIMIT,
        text: "",
      },
    });
    for (let index = 0; index < 20; index += 1) {
      store.apply({
        session: "osprey",
        op: "upsert",
        row: {
          ...partialRow,
          id: `new-${index}`,
          messageId: `new-${index}`,
          when: SESSION_STREAM_ROW_LIMIT + index + 1,
          text: `new-${index}`,
        },
      });
    }

    const snapshot = store.getSnapshot("osprey");
    expect(snapshot.rows.size).toBe(SESSION_STREAM_ROW_LIMIT);
    expect(snapshot.rowRevisions.size).toBe(SESSION_STREAM_ROW_LIMIT);
    expect(snapshot.rows.has("open-row")).toBe(true);
    expect(snapshot.openRowIds.has("open-row")).toBe(true);
    expect(snapshot.rows.has("m0")).toBe(false);
    expect(snapshot.rows.has("new-19")).toBe(true);
  });
});
