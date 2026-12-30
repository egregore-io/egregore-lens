import { describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { buildNexusChatContract } from "./chatContract";
import {
  hasNonEmptyToolArgs,
  isRowMarkdownSettled,
  mergeToolOccurrenceRows,
  NexusSessionStreamStore,
  SESSION_STREAM_ROW_LIMIT,
  SESSION_QUEUE_COMMAND_LIMIT,
  type NexusQueueCommand,
  type NexusStreamRow,
} from "./sessionStreamStore";

const partialRow = {
  id: "m1",
  messageId: "m1",
  streamEventId: "10",
  sourceSeq: "10",
  role: "agent",
  from: "organizer",
  when: 1,
  text: "Hello ",
};

function queueCommand(
  commandId: string,
  state: NexusQueueCommand["state"],
  sequence?: number,
): NexusQueueCommand {
  return {
    commandId,
    clientMessageId: `client-${commandId}`,
    text: commandId,
    state,
    createdAt: 1,
    ...(sequence === undefined ? {} : { sequence, revision: sequence }),
  };
}

function admit(
  store: NexusSessionStreamStore,
  lane: string,
  sessionId: string,
  commandId: string,
  clientMessageId: string,
): void {
  store.apply({
    session: lane,
    laneKey: lane.startsWith("[") ? lane : undefined,
    runtimeSessionId: sessionId,
    op: "queue_transition",
    correlationCurrent: true,
    command: {
      commandId,
      clientMessageId,
      sessionId,
      text: "fixture admission",
      state: "queued",
      createdAt: 1,
      revision: 1,
      sequence: 1,
      correlationOwned: true,
    },
  });
}

describe("NexusSessionStreamStore", () => {
  it("keeps marked tool occurrences separate through placeholder args updates and replay", () => {
    const store = new NexusSessionStreamStore();
    const settled = [1, 2].map((index) => ({
      id: `occurrence:tool:${index}`,
      occurrenceId: `occurrence:tool:${index}`,
      messageId: null,
      streamEventId: `boot:${index * 10}`,
      sourceSeq: index * 10 + 2,
      role: "tool",
      when: index,
      text: "",
      tool: {
        id: "native-tool-reused",
        name: "exec",
        status: "done",
        args: JSON.stringify({ command: `fixture-${index}` }),
        result: `result-${index}`,
      },
    }));
    for (const row of settled) {
      store.apply({
        session: "organizer",
        op: "upsert",
        sourceEventId: `${row.streamEventId}:start`,
        row: {
          ...row,
          sourceSeq: row.sourceSeq - 2,
          tool: { ...row.tool, status: "running", args: "", result: "" },
        },
      });
      const args = {
        session: "organizer",
        op: "append_tool_args" as const,
        rowId: row.occurrenceId,
        delta: row.tool.args,
        sourceEventId: `${row.streamEventId}:args`,
        sourceSeq: row.sourceSeq - 1,
      };
      store.apply(args);
      store.apply(args);
      expect(store.getSnapshot("organizer").rows.get(row.occurrenceId)?.tool)
        .toEqual({ ...row.tool, status: "running", result: "" });
      expect(store.getSnapshot("organizer").openRowIds.has(row.occurrenceId))
        .toBe(true);
      store.apply({
        session: "organizer",
        op: "upsert",
        sourceEventId: `${row.streamEventId}:end`,
        row,
      });
    }
    expect([...store.getSnapshot("organizer").rows.keys()]).toEqual(
      settled.map((row) => row.occurrenceId),
    );
    expect(store.getSnapshot("organizer").openRowIds.size).toBe(0);

    for (let replay = 0; replay < 2; replay += 1) {
      store.seed(
        "organizer", settled, false, store.getSnapshot("organizer").revision,
      );
      expect([...store.getSnapshot("organizer").rows.values()]).toEqual(settled);
      expect([...store.getSnapshot("organizer").rows.values()].map((row) => row.tool?.id))
        .toEqual(["native-tool-reused", "native-tool-reused"]);
    }
  });

  it.each(["different later text", "first text"])(
    "keeps distinct anchored occurrences of one native message through live replay: %s",
    (secondText) => {
      const store = new NexusSessionStreamStore();
      const mutations = ["first text", secondText].flatMap((text, index) => {
        const occurrenceId = `occurrence:${index + 1}`;
        const source = 10 + index * 10;
        return [
          {
            session: "organizer",
            op: "upsert" as const,
            row: {
              ...partialRow,
              id: occurrenceId,
              occurrenceId,
              text: "",
              when: index + 1,
              sourceSeq: source,
            },
            sourceEventId: `boot:${source}`,
          },
          {
            session: "organizer",
            op: "append_text" as const,
            rowId: occurrenceId,
            delta: text,
            sourceEventId: `boot:${source + 1}`,
            sourceSeq: source + 1,
          },
          {
            session: "organizer",
            op: "settle" as const,
            rowId: occurrenceId,
            sourceEventId: `boot:${source + 2}`,
            sourceSeq: source + 2,
          },
        ];
      });

      store.applyBatch(mutations);
      store.applyBatch(mutations);

      const state = store.getSnapshot("organizer");
      expect([...state.rows.keys()]).toEqual(["occurrence:1", "occurrence:2"]);
      expect([...state.rows.values()]).toEqual([
        expect.objectContaining({ messageId: "m1", text: "first text" }),
        expect.objectContaining({ messageId: "m1", text: secondText }),
      ]);
      expect(state.openRowIds.size).toBe(0);
    },
  );

  it("retains occurrence identity across hydration and adjacent durable pages", () => {
    const store = new NexusSessionStreamStore();
    const occurrence = (index: number) => ({
      ...partialRow,
      id: `occurrence:${index}`,
      occurrenceId: `occurrence:${index}`,
      when: index,
      text: "same text",
      sourceSeq: index * 10,
    });
    const page = {
      hasBefore: true,
      beforeCursor: { rowId: "occurrence:2", seq: 2 },
      afterCursor: { rowId: "occurrence:3", seq: 3 },
      headRootId: "root",
      headRevision: 1,
    };

    store.seed("organizer", [occurrence(2), occurrence(3)], false, 0, page);
    store.seed(
      "organizer",
      [occurrence(2), occurrence(3)],
      false,
      store.getSnapshot("organizer").revision,
      page,
    );
    store.prependPage("organizer", [occurrence(1), occurrence(2)], {
      ...page,
      hasBefore: false,
      beforeCursor: { rowId: "occurrence:1", seq: 1 },
    });
    store.appendPage("organizer", [occurrence(3), occurrence(4)], {
      ...page,
      afterCursor: { rowId: "occurrence:4", seq: 4 },
    });

    const state = store.getSnapshot("organizer");
    expect([...state.rows.keys()]).toEqual([
      "occurrence:1",
      "occurrence:2",
      "occurrence:3",
      "occurrence:4",
    ]);
    expect([...state.rows.values()].map((row) => row.messageId)).toEqual([
      "m1", "m1", "m1", "m1",
    ]);
    expect(state.beforeCursor?.rowId).toBe("occurrence:1");
    expect(state.afterCursor?.rowId).toBe("occurrence:4");
  });

  it("does not alias an occurrence to legacy history by native message id", () => {
    const store = new NexusSessionStreamStore();
    store.seed("organizer", [partialRow], false);
    store.apply({
      session: "organizer",
      op: "upsert",
      row: {
        ...partialRow,
        id: "occurrence:later",
        occurrenceId: "occurrence:later",
      },
    });

    expect([...store.getSnapshot("organizer").rows.keys()]).toEqual([
      "m1",
      "occurrence:later",
    ]);
  });

  it.each([
    "current",
    "stale-read",
    "foreign-session",
    "unowned",
    "old-command",
  ])(
    "exact inspection respects viewport and per-command authority: %s",
    (caseName) => {
      const store = new NexusSessionStreamStore();
      store.bindRuntimeSession("organizer", "s_organizer");
      store.apply({
        session: "organizer",
        op: "queue_snapshot",
        runtimeSessionId: "s_organizer",
        queueSequence: 100,
        queueRevision: 100,
        commands: [
          { ...queueCommand("visible", "queued", 90), sessionId: "s_organizer" },
        ],
      });
      if (caseName === "old-command")
        store.apply({
          session: "organizer",
          op: "queue_transition",
          runtimeSessionId: "s_organizer",
          correlationCurrent: true,
          command: {
            ...queueCommand("inspected", "completed", 110),
            sessionId: "s_organizer",
            correlationOwned: true,
          },
        });
      store.apply({
        session: "organizer",
        op: "queue_inspection",
        runtimeSessionId: "s_organizer",
        correlationCurrent: caseName !== "unowned",
        queueSequence: caseName === "stale-read" ? 99 : 120,
        queueRevision: 120,
        command: {
          ...queueCommand("inspected", "queued", 80),
          sessionId: caseName === "foreign-session" ? "s_other" : "s_organizer",
          correlationOwned: true,
        },
      });
      const state = store.getSnapshot("organizer");
      expect(state.queueCommands.has("visible")).toBe(true);
      expect(state.queueCommands.get("inspected")?.state).toBe(
        caseName === "current"
          ? "queued"
          : caseName === "old-command"
            ? "completed"
            : undefined,
      );
    },
  );
  it("re-establishes current owned tombstones only from current caller evidence after revocation", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    const command = {
      ...queueCommand("cmd", "completed", 1),
      clientMessageId: "same",
      sessionId: "s_organizer",
      correlationOwned: true,
    };
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_transition",
      correlationCurrent: true,
      command,
    });
    store.invalidateCallerCorrelations();
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_transition",
      correlationCurrent: true,
      command: { ...command, sequence: 2, revision: 2 },
    });
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      queueSequence: 3,
      queueRevision: 3,
      commands: [],
    });
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: { ...queueCommand("local", "failed"), clientMessageId: "same" },
    });
    expect(store.getSnapshot("organizer").queueCommands.size).toBe(0);
  });
  it("still accepts a complete newer typed terminal row after preserving uncertainty", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    const command = {
      ...queueCommand("cmd", "failed", 2),
      sessionId: "s_organizer",
      correlationOwned: true,
      errorCode: -32011,
    };
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_transition",
      correlationCurrent: true,
      command,
    });
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueSequence: 3,
      queueRevision: 3,
      commands: [{ ...command, sequence: 3, revision: 3, errorCode: -32001 }],
    });
    expect(store.getSnapshot("organizer").queueCommands.get("cmd")).toMatchObject({
      sequence: 3,
      revision: 3,
      errorCode: -32001,
      state: "failed",
    });
    expect(
      store.getSnapshot("organizer").queueCommands.get("cmd")?.deliveryEvidence,
    ).toBeUndefined();
  });
  it("keeps pending uncertainty through an owned sparse failed transition", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: {
        ...queueCommand("client", "saving"),
        clientMessageId: "client",
        sessionId: "s_organizer",
        deliveryEvidence: "ack_pending_uncertain",
      },
    });
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_transition",
      correlationCurrent: true,
      command: {
        ...queueCommand("cmd", "failed", 2),
        clientMessageId: "client",
        sessionId: "s_organizer",
        correlationOwned: true,
      },
    });
    expect(
      store.getSnapshot("organizer").queueCommands.get("cmd")?.deliveryEvidence,
    ).toBe("ack_pending_uncertain");
  });
  it("enriches exact owned failed row from a full uncertain terminal without a snapshot", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_transition",
      correlationCurrent: true,
      command: {
        ...queueCommand("cmd", "failed", 2),
        clientMessageId: "client",
        sessionId: "s_organizer",
        correlationOwned: true,
      },
    });
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "command_receipt",
      commandId: "cmd",
      clientId: "client",
      sessionId: "s_organizer",
      commandKind: "harness.prompt",
      state: "failed",
      seq: 2,
      revision: 2,
      callerId: "human",
      callerSessionId: "human",
      callerName: "Human",
      callerKind: "local.human",
      error: { code: -32011, message: "unconfirmed" },
    });
    expect(store.getSnapshot("organizer").queueCommands.get("cmd")).toMatchObject({
      state: "failed",
      errorCode: -32011,
      deliveryEvidence: "terminal_uncertain",
      sequence: 2,
      revision: 2,
    });
  });
  it.each([
    { sequence: 0, revision: 0 },
    { sequence: undefined, revision: undefined },
    { sequence: 1, revision: 1 },
    { sequence: 3, revision: 0 },
  ])(
    "preserves known terminal uncertainty through sparse/lower row $sequence/$revision under a newer header",
    (rowClock) => {
      const store = new NexusSessionStreamStore();
      store.bindRuntimeSession("organizer", "s_organizer");
      const terminal = {
        ...queueCommand("original", "failed", 2),
        sessionId: "s_organizer",
        correlationOwned: true,
        errorCode: -32011,
      };
      store.apply({
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: "queue_transition",
        correlationCurrent: true,
        command: terminal,
      });
      const stronger = store.getSnapshot("organizer").queueCommands.get("original");
      expect(stronger?.deliveryEvidence).toBe("terminal_uncertain");
      store.apply({
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: "queue_transition",
        command: {
          ...queueCommand("omitted", "queued", 1),
          sessionId: "s_organizer",
        },
      });
      const unrelated = {
        ...queueCommand("unrelated", "queued", 3),
        sessionId: "s_organizer",
      };
      store.apply({
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: "queue_snapshot",
        correlationCurrent: true,
        queueSequence: 3,
        queueRevision: 3,
        commands: [
          { ...terminal, ...rowClock, errorCode: undefined },
          unrelated,
        ],
      });
      const snapshot = store.getSnapshot("organizer");
      expect(snapshot.queueCommands.get("original")).toEqual(stronger);
      expect(snapshot.queueCommands.get("unrelated")).toEqual(unrelated);
      expect(snapshot.queueCommands.has("omitted")).toBe(false);
      expect(snapshot.queueSequence).toBe(3);
      expect(snapshot.queueRevision).toBe(3);
    },
  );
  it.each(["sparse", "lower"])(
    "does not retire an unknown-ACK alias from a %s terminal snapshot",
    (shape) => {
      const store = new NexusSessionStreamStore();
      store.bindRuntimeSession("organizer", "s_organizer");
      store.apply({
        session: "organizer",
        op: "queue_transition",
        command: {
          ...queueCommand("original", "saving"),
          clientMessageId: "original",
        },
      });
      store.apply({
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: "queue_transition",
        queueSequence: 5,
        command: {
          ...queueCommand("cmd", "failed", 5),
          clientMessageId: undefined,
          sessionId: "s_organizer",
        },
      });
      store.apply({
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: "queue_snapshot",
        correlationCurrent: true,
        ...(shape === "lower" ? { queueSequence: 4, queueRevision: 1 } : {}),
        commands: [
          {
            ...queueCommand("cmd", "failed", 5),
            clientMessageId: "original",
            sessionId: "s_organizer",
            correlationOwned: true,
          },
        ],
      });
      expect(store.getSnapshot("organizer").queueCommands.has("original")).toBe(
        true,
      );
    },
  );
  it.each(["queue_snapshot", "queue_transition"] as const)(
    "does not upgrade equal-sequence ownership from stale or malformed %s evidence",
    (op) => {
      for (const evidence of [
        { correlationCurrent: false, correlationOwned: true },
        { correlationCurrent: undefined, correlationOwned: true },
        { correlationCurrent: true, correlationOwned: false },
        { correlationCurrent: true, correlationOwned: "true" },
      ]) {
        const store = new NexusSessionStreamStore();
        store.bindRuntimeSession("organizer", "s_organizer");
        const sparse = {
          commandId: "cmd",
          sessionId: "s_organizer",
          clientMessageId: "original",
          state: "completed" as const,
          text: "original",
          createdAt: 1,
          sequence: 5,
          revision: 5,
        };
        store.apply({
          session: "organizer",
          runtimeSessionId: "s_organizer",
          op: "queue_transition",
          command: sparse,
          queueSequence: 5,
        });
        const command = {
          ...sparse,
          correlationOwned: evidence.correlationOwned,
        };
        store.apply({
          session: "organizer",
          runtimeSessionId: "s_organizer",
          op,
          correlationCurrent: evidence.correlationCurrent,
          queueSequence: 5,
          ...(op === "queue_snapshot" ? { commands: [command] } : { command }),
        } as any);
        expect(
          store.getSnapshot("organizer").queueCommands.get("cmd")?.correlationOwned,
        ).not.toBe(true);
      }
    },
  );
  it.each([false, true])(
    "rejects a conflicting reverse command/client snapshot before any alias retirement (duplicate client=%s)",
    (duplicateClient) => {
      const store = new NexusSessionStreamStore();
      store.bindRuntimeSession("organizer", "s_organizer");
      for (const cid of ["c1", "c2"])
        store.apply({
          session: "organizer",
          op: "queue_transition",
          command: { ...queueCommand(cid, "saving"), clientMessageId: cid },
        });
      const commands = ["c1", "c2"].map((cid) => ({
        ...queueCommand("same", "failed", 5),
        clientMessageId: cid,
        sessionId: "s_organizer",
        correlationOwned: true,
      }));
      if (duplicateClient)
        commands[1] = {
          ...commands[1],
          clientMessageId: "c1",
          state: "cancelled",
        };
      store.apply({
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: "queue_snapshot",
        correlationCurrent: true,
        queueSequence: 5,
        queueRevision: 1,
        commands,
      });
      expect([...store.getSnapshot("organizer").queueCommands.keys()]).toEqual([
        "c1",
        "c2",
      ]);
    },
  );
  it.each(["queue_snapshot", "queue_transition"] as const)(
    "learns current owned identity at equal sequence without rewinding via %s",
    (op) => {
      const store = new NexusSessionStreamStore();
      store.bindRuntimeSession("organizer", "s_organizer");
      const sparse = {
        commandId: "cmd",
        sessionId: "s_organizer",
        state: "completed" as const,
        text: "original",
        createdAt: 1,
        sequence: 5,
        revision: 5,
      };
      store.apply({
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: "queue_transition",
        command: sparse,
        queueSequence: 5,
      });
      const owned = {
        ...sparse,
        clientMessageId: "original",
        correlationOwned: true,
      };
      store.apply({
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op,
        correlationCurrent: true,
        queueSequence: 5,
        queueRevision: 5,
        ...(op === "queue_snapshot"
          ? { commands: [owned] }
          : { command: owned }),
      });
      expect(store.getSnapshot("organizer").queueCommands.get("cmd")).toMatchObject({
        ...sparse,
        clientMessageId: "original",
        correlationOwned: true,
      });
    },
  );
  it("does not let an unowned same-client terminal replace the original optimistic submission", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    const original = {
      ...queueCommand("original", "saving"),
      clientMessageId: "same",
      sessionId: "s_organizer",
    };
    store.apply({ session: "organizer", op: "queue_transition", command: original });
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      queueSequence: 2,
      correlationCurrent: true,
      commands: [
        {
          ...queueCommand("foreign", "failed", 2),
          sessionId: "s_organizer",
          clientMessageId: "same",
          correlationOwned: false,
        },
      ],
    });
    expect(store.getSnapshot("organizer").queueCommands.get("original")).toEqual(
      original,
    );
    expect(
      store.getSnapshot("organizer").queueCommands.get("foreign")?.correlationOwned,
    ).toBe(false);
  });
  it("applies native revisions independently of queue sequence and fences older reads", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    const apply = (
      state: string,
      revision: number,
      seq: number,
      owner = "owner-A",
    ) =>
      store.apply({
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: "queue_snapshot",
        queueSequence: seq,
        observation: {
          sessionId: "s_organizer",
          state,
          owner,
          revision,
          steerCapability: "none",
        },
      } as any);
    apply("nativeOpen", 2, 10);
    expect(store.getSnapshot("organizer").turnActive).toBe(true);
    const oldRead = store.captureActivityRead("organizer");
    apply("nativeOpen", 2, 10);
    expect(oldRead()).toBe(false);
    apply("verifiedIdle", 1, 11);
    expect(store.getSnapshot("organizer").turnActive).toBe(true);
    apply("verifiedIdle", 2, 12);
    expect(store.getSnapshot("organizer").turnActive).toBe(true);
    apply("verifiedIdle", 3, 9);
    expect(store.getSnapshot("organizer").turnActive).toBe(false);
    expect(store.getSnapshot("organizer").queueSequence).toBe(12);
  });

  it("ownerless unknown cannot erase open evidence or its capability", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      observation: {
        sessionId: "s_organizer",
        state: "nativeOpen",
        owner: "A",
        revision: 1,
        steerCapability: "native_steer",
      },
    } as any);
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      observation: {
        sessionId: "s_organizer",
        state: "unknown",
        steerCapability: "none",
      },
    } as any);
    expect(store.getSnapshot("organizer").turnActive).toBe(true);
    expect(store.getSnapshot("organizer").redirectMode).toBe("native_steer");
  });

  it("unknown and legacy completion cannot clear established native open", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    const apply = (state: string, revision: number) =>
      store.apply({
        session: "organizer",
        op: "queue_snapshot",
        observation: {
          sessionId: "s_organizer",
          state,
          owner: "A",
          revision,
          steerCapability: "none",
        },
      } as any);
    apply("nativeOpen", 1);
    apply("unknown", 3);
    store.apply({ session: "organizer", op: "turn_active", turnActive: false });
    expect(store.getSnapshot("organizer").turnActive).toBe(true);
    apply("verifiedIdle", 2);
    expect(store.getSnapshot("organizer").turnActive).toBe(true);
    apply("verifiedIdle", 4);
    expect(store.getSnapshot("organizer").turnActive).toBe(false);
  });

  it("records live turn endings independently of corrections to the busy bit", () => {
    const store = new NexusSessionStreamStore();
    store.apply({ session: "organizer", op: "turn_active", turnActive: true });
    const busyRevision = store.getSnapshot("organizer").revision;
    store.apply({ session: "organizer", op: "turn_active", turnActive: false, turnEndObserved: false });
    expect(store.getSnapshot("organizer").turnActive).toBe(false);
    expect(store.getSnapshot("organizer").turnEndRevision).toBe(0);

    store.apply({ session: "organizer", op: "turn_active", turnActive: false });
    expect(store.getSnapshot("organizer").turnEndRevision).toBeGreaterThan(busyRevision);
    store.apply({ session: "organizer", op: "turn_active", turnActive: true });
    expect(store.getSnapshot("organizer").turnEndRevision).toBe(0);
  });

  it("discards turn-end evidence when the observer disconnects in the same batch", () => {
    const store = new NexusSessionStreamStore();
    store.apply({ session: "organizer", op: "turn_active", turnActive: true });
    store.applyBatch([
      { session: "organizer", op: "turn_active", turnActive: false },
      { session: "organizer", op: "compaction_state", state: "cleared", reason: "disconnect" },
    ]);
    expect(store.getSnapshot("organizer").turnEndRevision).toBe(0);

    store.apply({ session: "organizer", op: "turn_active", turnActive: false });
    expect(store.getSnapshot("organizer").turnEndRevision).toBeGreaterThan(0);
  });

  it("requires fresh live verified idle when native observation owns turn state", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    const apply = (
      state: "nativeOpen" | "verifiedIdle",
      revision: number,
      observationReadCurrent?: boolean,
    ) => store.apply({
      session: "organizer",
      op: "queue_snapshot",
      observationReadCurrent,
      observation: { sessionId: "s_organizer", state, owner: "boot", revision, steerCapability: "none" },
    });
    apply("nativeOpen", 1);
    store.apply({ session: "organizer", op: "turn_active", turnActive: false });
    expect(store.getSnapshot("organizer").turnEndRevision).toBe(0);
    apply("verifiedIdle", 2, true);
    apply("verifiedIdle", 2);
    expect(store.getSnapshot("organizer").turnEndRevision).toBe(0);
    apply("verifiedIdle", 3);
    const ended = store.getSnapshot("organizer").turnEndRevision;
    expect(ended).toBeGreaterThan(0);
    apply("verifiedIdle", 3);
    expect(store.getSnapshot("organizer").turnEndRevision).toBe(ended);
  });

  it.each([
    ["unknown", {}, true],
    ["unknown", { turnOver: true }, false],
    ["unavailable", { turnOver: true }, false],
    ["nativeOpen", { turnOver: true }, true],
  ] as const)("ends a turn its owner calls %s with %j: running %s", (state, extra, running) => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    const observe = (next: "nativeOpen" | "unknown" | "unavailable", revision: number) => store.apply({
      session: "organizer", op: "queue_snapshot",
      observation: { sessionId: "s_organizer", state: next, owner: "boot", revision, steerCapability: "none" },
    });
    observe("nativeOpen", 1);
    observe(state, 2);
    expect(store.getSnapshot("organizer").turnActive).toBe(true);
    store.apply({ session: "organizer", op: "turn_active", turnActive: false, ...extra });
    const after = store.getSnapshot("organizer");
    expect(after.turnActive).toBe(running);
    expect(after.turnEndRevision > 0).toBe(!running);
    // Nothing was proved idle, so Lens does not say so.
    expect(after.observation?.state).toBe(state);
  });

  it("drops native ownership on exact lane rebind", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "S1");
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      observation: {
        sessionId: "S1",
        state: "nativeOpen",
        owner: "A",
        revision: 1,
        steerCapability: "none",
      },
    } as any);
    store.bindRuntimeSession("organizer", "S2");
    expect(store.getSnapshot("organizer").observation).toBeUndefined();
  });

  it.each([
    { owner: undefined },
    { revision: undefined },
    { revision: -1 },
    { revision: true },
    { owner: " " },
    { sessionId: "foreign" },
    { state: ["verifiedIdle"] },
    { steerCapability: ["none"] },
  ])(
    "rejects malformed native evidence %j without suppressing queue facts",
    (change) => {
      const store = new NexusSessionStreamStore();
      store.bindRuntimeSession("organizer", "S1");
      store.apply({ session: "organizer", op: "turn_active", turnActive: true });
      store.apply({
        session: "organizer",
        op: "queue_snapshot",
        queueSequence: 9,
        commands: [queueCommand("A", "queued", 9)],
        observation: {
          sessionId: "S1",
          state: "verifiedIdle",
          owner: "A",
          revision: 1,
          steerCapability: "none",
          ...change,
        },
      } as any);
      expect(store.getSnapshot("organizer").turnActive).toBe(true);
      expect(store.getSnapshot("organizer").observation).toBeUndefined();
      expect(store.getSnapshot("organizer").queueCommands.has("A")).toBe(true);
    },
  );

  it.each(["turn_active", "lane_state"] as const)(
    "invalidates an activity read on a same-valued %s fact",
    (op) => {
      const store = new NexusSessionStreamStore();
      const current = store.captureActivityRead("organizer");
      expect(current()).toBe(true);
      store.apply({ session: "organizer", op, turnActive: false });
      expect(store.getSnapshot("organizer").turnActive).toBe(false);
      expect(current()).toBe(false);
    },
  );

  it.each(["discard", "rebind"] as const)(
    "never revalidates an activity read across %s",
    (reset) => {
      const store = new NexusSessionStreamStore();
      store.bindRuntimeSession("organizer", "old");
      const current = store.captureActivityRead("organizer");
      if (reset === "discard") store.discard("organizer");
      store.bindRuntimeSession("organizer", reset === "discard" ? "old" : "new");
      expect(store.captureActivityRead("organizer")()).toBe(true);
      expect(current()).toBe(false);
    },
  );

  it("does not invalidate an activity read for unrelated row or queue revisions", () => {
    const store = new NexusSessionStreamStore();
    const current = store.captureActivityRead("organizer");
    store.apply({ session: "organizer", op: "upsert", row: partialRow });
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: queueCommand("A", "queued", 3),
    });
    expect(current()).toBe(true);
  });

  it("stores one exact-session terminal prompt receipt and dedupes replay", () => {
    const accepted = vi.fn();
    const store = new NexusSessionStreamStore(accepted);
    store.bindRuntimeSession("organizer", "s_organizer");
    const receipt = {
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "command_receipt" as const,
      commandKind: "harness.prompt",
      commandId: "cmd-1",
      clientId: "client-1",
      sessionId: "s_organizer",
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

    admit(store, "organizer", "s_organizer", "cmd-1", "client-1");
    store.apply(receipt);
    store.apply(receipt);

    expect(accepted).toHaveBeenCalledOnce();
    expect(accepted).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: "client-1",
        sessionId: "s_organizer",
        state: "completed",
      }),
    );
    expect(store.getSnapshot("organizer").commandReceipts.size).toBe(1);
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

    admit(store, oldLane, "s_old", "cmd:s_old", "client-same");
    admit(store, newLane, "s_new", "cmd:s_new", "client-same");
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
    store.bindRuntimeSession("organizer", "s_organizer");
    admit(store, "organizer", "s_organizer", "cmd-ordinary", "client-ordinary");

    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "command_receipt",
      commandKind: "harness.prompt",
      commandId: "cmd-ordinary",
      clientId: "client-ordinary",
      sessionId: "s_organizer",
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
    store.bindRuntimeSession("organizer", "s_organizer");
    const base = {
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "command_receipt" as const,
      commandKind: "harness.prompt",
      commandId: "cmd-1",
      clientId: "client-1",
      sessionId: "s_organizer",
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

    admit(store, "organizer", "s_organizer", "cmd-1", "client-1");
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
    expect(store.getSnapshot("organizer").commandReceipts.size).toBe(1);
  });

  it("validates typed prompt and steer results while carrying result-less commands", () => {
    const accepted = vi.fn();
    const store = new NexusSessionStreamStore(accepted);
    store.bindRuntimeSession("organizer", "s_organizer");
    for (const suffix of ["prompt-invalid", "steer-invalid", "prompt", "steer"])
      admit(store, "organizer", "s_organizer", `cmd-${suffix}`, `client-${suffix}`);
    const base = {
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "command_receipt" as const,
      sessionId: "s_organizer",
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
    expect(store.getSnapshot("organizer").commandReceipts.size).toBe(4);
  });

  it("isolates the same receipt client id across runtime-session rebinds", () => {
    const accepted = vi.fn();
    const store = new NexusSessionStreamStore(accepted);
    const receipt = (sessionId: string, commandId: string) => ({
      session: "organizer",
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

    store.bindRuntimeSession("organizer", "s_one");
    admit(store, "organizer", "s_one", "cmd-one", "same-client");
    store.apply(receipt("s_one", "cmd-one"));
    store.bindRuntimeSession("organizer", "s_two");
    admit(store, "organizer", "s_two", "cmd-two", "same-client");
    store.apply(receipt("s_one", "cmd-stale"));
    store.apply(receipt("s_two", "cmd-two"));

    expect(accepted).toHaveBeenCalledTimes(2);
    expect(
      accepted.mock.calls.map(([value]) => [value.sessionId, value.commandId]),
    ).toEqual([
      ["s_one", "cmd-one"],
      ["s_two", "cmd-two"],
    ]);
    expect(store.getSnapshot("organizer").commandReceipts.size).toBe(1);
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
    store.bindRuntimeSession("organizer", "s_same");
    store.bindRuntimeSession("apollo", "s_same");
    admit(store, "organizer", "s_same", "cmd-same", "client-same");
    admit(store, "apollo", "s_same", "cmd-same", "client-same");

    store.apply(receipt("organizer"));
    store.apply(receipt("apollo"));

    expect(accepted).toHaveBeenCalledOnce();
  });

  it("discards a deleted identity's rebuildable live projection", () => {
    const store = new NexusSessionStreamStore();
    store.seed(
      "integrator",
      [{ id: "m1", role: "agent", when: 1, text: "stale" }],
      true,
    );
    const notify = vi.fn();
    store.subscribe(notify);

    store.discard("integrator");

    expect(store.getSnapshot("integrator").rows.size).toBe(0);
    expect(store.getSnapshot("integrator").turnActive).toBe(false);
    expect(store.getArtifactRevision("integrator")).toBe(0);
    expect(notify).toHaveBeenCalledOnce();
  });

  it("folds a replay batch with one React notification", () => {
    const store = new NexusSessionStreamStore();
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    store.applyBatch([
      { session: "organizer", op: "upsert", row: partialRow },
      {
        session: "organizer",
        op: "append_text",
        rowId: "m1",
        delta: "world",
        sourceEventId: "event-11",
        sourceSeq: "11",
      },
      {
        session: "organizer",
        op: "settle",
        rowId: "m1",
        sourceEventId: "event-12",
        sourceSeq: "12",
      },
    ]);

    expect(notifications).toBe(1);
    expect([...store.getSnapshot("organizer").rows.values()]).toEqual([
      expect.objectContaining({ text: "Hello world" }),
    ]);
  });

  it("dedupes replayed deltas by source event identity", () => {
    const store = new NexusSessionStreamStore();
    store.apply({ session: "organizer", op: "upsert", row: partialRow });
    const delta = {
      session: "organizer",
      op: "append_text" as const,
      rowId: "m1",
      delta: "world",
      sourceEventId: "event-11",
      sourceSeq: "11",
    };

    store.apply(delta);
    store.apply(delta);

    expect([...store.getSnapshot("organizer").rows.values()]).toEqual([
      expect.objectContaining({ messageId: "m1", text: "Hello world" }),
    ]);
  });

  it("redraws a partial row from a settled reconnect snapshot without duplication", () => {
    const store = new NexusSessionStreamStore();
    store.seed("organizer", [partialRow], false);

    // Socket drops with only "Hello " visible. The reconnect bootstrap is
    // authoritative and replaces that row by the same stable message id.
    store.seed(
      "organizer",
      [{ ...partialRow, sourceSeq: "12", text: "Hello world" }],
      false,
      store.getSnapshot("organizer").revision,
    );

    const rows = [...store.getSnapshot("organizer").rows.values()];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(
      expect.objectContaining({ messageId: "m1", text: "Hello world" }),
    );
  });

  it("does not let a bootstrap snapshot rewind a row pushed while it was loading", () => {
    const store = new NexusSessionStreamStore();
    const startRevision = store.getSnapshot("organizer").revision;
    store.apply({
      session: "organizer",
      op: "upsert",
      row: { ...partialRow, text: "new live text" },
      sourceEventId: "live-11",
      sourceSeq: "10",
    });

    store.seed(
      "organizer",
      [{ ...partialRow, text: "stale" }],
      false,
      startRevision,
    );

    expect([...store.getSnapshot("organizer").rows.values()]).toEqual([
      expect.objectContaining({ text: "new live text" }),
    ]);
  });

  it("replaces settled stale-cursor rows while preserving a concurrent live redraw", () => {
    const store = new NexusSessionStreamStore();
    store.seed("organizer", [{ ...partialRow, text: "verified cache" }], false, 0, {
      hasBefore: false,
      hasAfter: false,
      beforeCursor: { rowId: "turn-1", seq: 1 },
      afterCursor: { rowId: "turn-1", seq: 1 },
      headRootId: "root-1",
      headRevision: 1,
    });
    store.invalidatePactCursors("organizer");
    const startRevision = store.getSnapshot("organizer").revision;
    store.apply({
      session: "organizer",
      op: "upsert",
      row: { ...partialRow, text: "live redraw", sourceSeq: "12" },
      sourceEventId: "live-12",
      sourceSeq: "12",
    });

    store.seed(
      "organizer",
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
      [...store.getSnapshot("organizer").rows.values()].map((row) => row.text),
    // The latest canonical page owns order. The concurrent redraw survives
    // as an uncommitted overlay, not at a position inferred from its clock.
    ).toEqual(["fresh latest page", "live redraw"]);
    expect(store.getSnapshot("organizer").afterCursor).toEqual({
      rowId: "turn-2",
      seq: 2,
    });
  });

  it("lets a provably newer settled bootstrap replace a partial live row", () => {
    const store = new NexusSessionStreamStore();
    const startRevision = store.getSnapshot("organizer").revision;
    store.apply({
      session: "organizer",
      op: "upsert",
      row: { ...partialRow, sourceSeq: "10", text: "partial" },
      sourceEventId: "live-10",
      sourceSeq: "10",
    });

    store.seed(
      "organizer",
      [{ ...partialRow, sourceSeq: "12", text: "settled answer" }],
      false,
      startRevision,
    );

    expect([...store.getSnapshot("organizer").rows.values()]).toEqual([
      expect.objectContaining({ text: "settled answer", sourceSeq: "12" }),
    ]);
  });

  it("uses row sourceSeq when an upsert omits top-level sourceSeq", () => {
    const store = new NexusSessionStreamStore();
    store.apply({
      session: "organizer",
      op: "upsert",
      row: { ...partialRow, sourceSeq: "12", text: "newer" },
    });
    store.apply({
      session: "organizer",
      op: "upsert",
      row: { ...partialRow, sourceSeq: "10", text: "stale" },
      sourceEventId: "stale-upsert",
    });

    expect([...store.getSnapshot("organizer").rows.values()]).toEqual([
      expect.objectContaining({ text: "newer", sourceSeq: "12" }),
    ]);
  });

  it("uses an authoritative settled upsert to replace an incomplete row", () => {
    const store = new NexusSessionStreamStore();
    store.apply({ session: "organizer", op: "upsert", row: partialRow });
    store.apply({
      session: "organizer",
      op: "upsert",
      row: { ...partialRow, sourceSeq: "12", text: "Hello world" },
      sourceEventId: "event-end",
      sourceSeq: "12",
    });

    expect([...store.getSnapshot("organizer").rows.values()]).toEqual([
      expect.objectContaining({ messageId: "m1", text: "Hello world" }),
    ]);
  });

  it("prepends a durable cursor page without replacing the live overlay", () => {
    const store = new NexusSessionStreamStore();
    store.seed(
      "organizer",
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
      session: "organizer",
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
    store.setHistoryLoading("organizer", true);

    expect(
      store.prependPage(
        "organizer",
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

    const snapshot = store.getSnapshot("organizer");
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
    store.seed("organizer", [partialRow], false, 0, {
      hasBefore: true,
      beforeCursor: { rowId: "turn-1" },
      headRootId: "root-new",
      headRevision: 2,
    });
    store.setHistoryLoading("organizer", true);

    expect(
      store.prependPage("organizer", [], {
        hasBefore: false,
        beforeCursor: null,
        headRootId: "root-old",
        headRevision: 1,
      }),
    ).toBe(false);
    expect(store.getSnapshot("organizer").loadingBefore).toBe(false);
    expect(store.getSnapshot("organizer").pactRootId).toBe("root-new");
  });

  it("appends only new PACT rows without rewinding older-page progress", () => {
    const store = new NexusSessionStreamStore();
    store.seed(
      "organizer",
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
      "organizer",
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
        "organizer",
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

    const snapshot = store.getSnapshot("organizer");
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
        session: "organizer",
        op: "input_ack",
        clientMessageId: `client-${index}`,
      });
    }

    const results = store.getSnapshot("organizer").inputResults;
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
      session: "organizer",
      op: "queue_snapshot",
      commands: [queued],
      queueRevision: 3,
      queueSequence: 10,
      redirectMode: "native_steer",
      turnActive: true,
    });
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: { ...queued, state: "claimed", revision: 4, sequence: 11 },
      queueRevision: 4,
      queueSequence: 11,
    });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      commands: [queued],
      queueRevision: 3,
      queueSequence: 10,
    });

    const state = store.getSnapshot("organizer");
    expect(state.queueCommands.get("cmd-1")?.state).toBe("claimed");
    expect(state.queueRevision).toBe(4);
    expect(state.queueSequence).toBe(11);
    expect(state.redirectMode).toBe("native_steer");
    expect(state.turnActive).toBe(true);
  });

  it("applies an older-sequence transition for a different command after a receipt", () => {
    const store = new NexusSessionStreamStore();
    for (const command of [
      queueCommand("A", "queued", 1),
      queueCommand("B", "queued", 3),
      queueCommand("A", "completed", 2),
    ]) {
      store.apply({ session: "organizer", op: "queue_transition", command });
    }
    const state = store.getSnapshot("organizer");
    expect(state.queueCommands.get("A")?.state).toBe("completed");
    expect(state.queueCommands.get("B")?.state).toBe("queued");
    expect(state.queueSequence).toBe(3);
    expect(state.queueRevision).toBe(3);
  });

  it("repairs membership with an equal receipt-sequence snapshot without reviving busy", () => {
    const store = new NexusSessionStreamStore();
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: queueCommand("A", "queued", 1),
    });
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: queueCommand("B", "queued", 3),
    });
    store.apply({ session: "organizer", op: "turn_active", turnActive: false });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 3,
      queueRevision: 3,
      commands: [queueCommand("B", "queued", 3)],
      turnActive: true,
    });
    const state = store.getSnapshot("organizer");
    expect([...state.queueCommands.keys()]).toEqual(["B"]);
    expect(state.turnActive).toBe(false);
  });

  it.each([undefined, 0])(
    "ignores an unsequenced snapshot after sequenced truth (%s)",
    (queueSequence) => {
      const store = new NexusSessionStreamStore();
      const command = queueCommand("A", "started", 4);
      store.apply({ session: "organizer", op: "queue_transition", command });
      store.apply({
        session: "organizer",
        op: "queue_snapshot",
        queueSequence,
        queueRevision: 0,
        commands: [],
      });
      const state = store.getSnapshot("organizer");
      expect(state.queueCommands.get("A")).toEqual(command);
      expect(state.queueSequence).toBe(4);
      expect(state.queueRevision).toBe(4);
    },
  );

  it("merges a snapshot below high-water around newer command facts", () => {
    const store = new NexusSessionStreamStore();
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: queueCommand("A", "queued", 1),
    });
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: queueCommand("C", "queued", 2),
    });
    const newerB = queueCommand("B", "started", 5);
    store.apply({ session: "organizer", op: "queue_transition", command: newerB });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 3,
      queueRevision: 3,
      commands: [
        queueCommand("A", "claimed", 3),
        queueCommand("B", "queued", 2),
      ],
    });
    const state = store.getSnapshot("organizer");
    expect(state.queueCommands.get("A")?.state).toBe("claimed");
    expect(state.queueCommands.get("B")).toEqual(newerB);
    expect(state.queueCommands.has("C")).toBe(false);
    expect(state.queueSequence).toBe(5);
    expect(state.queueRevision).toBe(5);
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: queueCommand("C", "queued", 2),
    });
    expect(store.getSnapshot("organizer").queueCommands.has("C")).toBe(false);
  });

  it("keeps sequenced command evidence from a snapshot with no sequence header", () => {
    const store = new NexusSessionStreamStore();
    const command = queueCommand("A", "started", 3);
    store.apply({ session: "organizer", op: "queue_snapshot", commands: [command] });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      commands: [],
      queueSequence: 0,
    });
    expect(store.getSnapshot("organizer").queueCommands.get("A")).toEqual(command);
    expect(store.getSnapshot("organizer").queueSequence).toBe(3);
  });

  it("retains a newer command absent from an older snapshot", () => {
    const store = new NexusSessionStreamStore();
    const newer = queueCommand("B", "started", 5);
    store.apply({ session: "organizer", op: "queue_transition", command: newer });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 3,
      commands: [queueCommand("A", "queued", 2)],
    });
    expect(store.getSnapshot("organizer").queueCommands.get("B")).toEqual(newer);
    expect(store.getSnapshot("organizer").queueCommands.has("A")).toBe(true);
  });

  it("preserves newer per-command state inside a higher-sequence non-atomic snapshot", () => {
    const store = new NexusSessionStreamStore();
    const started = queueCommand("A", "started", 5);
    store.apply({ session: "organizer", op: "queue_transition", command: started });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 6,
      commands: [
        queueCommand("A", "queued", 2),
        queueCommand("B", "queued", 6),
      ],
    });
    expect(store.getSnapshot("organizer").queueCommands.get("A")).toEqual(started);
    expect(store.getSnapshot("organizer").queueCommands.has("B")).toBe(true);
  });

  it("applies a newer command transition below the containing snapshot cursor", () => {
    const store = new NexusSessionStreamStore();
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 6,
      commands: [
        queueCommand("A", "queued", 2),
        queueCommand("B", "queued", 6),
      ],
    });
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: queueCommand("A", "completed", 5),
    });
    expect(store.getSnapshot("organizer").queueCommands.get("A")?.state).toBe(
      "completed",
    );
    expect(store.getSnapshot("organizer").queueSequence).toBe(6);
    expect(store.getSnapshot("organizer").queueRevision).toBe(6);
  });

  it.each([5, 0])(
    "merges newer command evidence from snapshot header %s without stale membership or activity",
    (queueSequence) => {
      const store = new NexusSessionStreamStore();
      store.apply({
        session: "organizer",
        op: "queue_snapshot",
        queueSequence: 6,
        queueRevision: 6,
        commands: [
          queueCommand("A", "queued", 2),
          queueCommand("B", "queued", 6),
        ],
        turnActive: false,
        redirectMode: "native_steer",
      });
      store.apply({
        session: "organizer",
        op: "queue_snapshot",
        queueSequence,
        queueRevision: 5,
        commands: [
          queueCommand("A", "completed", 7),
          queueCommand("stale", "queued", 3),
        ],
        turnActive: true,
        redirectMode: "none",
      });
      const state = store.getSnapshot("organizer");
      expect(state.queueCommands.get("A")?.state).toBe("completed");
      expect(state.queueCommands.has("B")).toBe(true);
      expect(state.queueCommands.has("stale")).toBe(false);
      expect(state.queueRevision).toBe(7);
      expect(state.queueSequence).toBe(7);
      expect(state.turnActive).toBe(false);
      expect(state.redirectMode).toBe("native_steer");
    },
  );

  it("reconciles an optimistic client alias when a snapshot supplies its durable id", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    const durable = {
      ...queueCommand("A", "queued", 3),
      sessionId: "s_organizer",
      correlationOwned: true,
    };
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: {
        ...queueCommand("local-A", "saving"),
        clientMessageId: durable.clientMessageId,
      },
    });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 3,
      commands: [durable],
      correlationCurrent: true,
    });
    expect([...store.getSnapshot("organizer").queueCommands.values()]).toEqual([
      durable,
    ]);
  });

  it("does not revive removed newer evidence from a stale command in a later snapshot", () => {
    const store = new NexusSessionStreamStore();
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: queueCommand("A", "completed", 5),
    });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 6,
      commands: [],
    });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 7,
      commands: [
        queueCommand("A", "queued", 2),
        queueCommand("B", "queued", 7),
      ],
    });
    expect([...store.getSnapshot("organizer").queueCommands.keys()]).toEqual(["B"]);
  });

  it("allows a newer snapshot viewport to include unchanged completed evidence again", () => {
    const store = new NexusSessionStreamStore();
    const completed = queueCommand("A", "completed", 5);
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: completed,
    });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 6,
      commands: [],
    });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 7,
      commands: [completed],
    });
    expect(store.getSnapshot("organizer").queueCommands.get("A")).toEqual(completed);
  });

  it("normalizes snapshot command sequence before merging later partial snapshots", () => {
    const store = new NexusSessionStreamStore();
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 5,
      commands: [queueCommand("A", "started")],
    });
    expect(store.getSnapshot("organizer").queueCommands.get("A")?.sequence).toBe(5);
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: queueCommand("B", "queued", 7),
    });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 6,
      commands: [queueCommand("A", "queued", 2)],
    });
    expect(store.getSnapshot("organizer").queueCommands.get("A")?.state).toBe(
      "started",
    );
    expect(store.getSnapshot("organizer").queueCommands.get("B")?.sequence).toBe(7);
  });

  it("does not resurrect commands absent from a newer authoritative snapshot", () => {
    const store = new NexusSessionStreamStore();
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 4,
      commands: [],
    });
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: queueCommand("A", "queued", 3),
    });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 2,
      commands: [queueCommand("A", "queued", 1)],
    });
    expect(store.getSnapshot("organizer").queueCommands.size).toBe(0);
  });

  it.each(["saving", "failed"] as const)(
    "preserves durable started/completed truth against late local %s aliases",
    (localState) => {
      const store = new NexusSessionStreamStore();
      store.bindRuntimeSession("organizer", "s_organizer");
      for (const state of ["started", "completed"] as const) {
        const durable = {
          ...queueCommand(state, state, state === "started" ? 4 : 5),
          sessionId: "s_organizer",
          correlationOwned: true,
        };
        store.apply({
          session: "organizer",
          op: "queue_transition",
          command: durable,
          correlationCurrent: true,
        });
        store.apply({
          session: "organizer",
          op: "queue_transition",
          queueRevision: 0,
          command: {
            ...queueCommand(`local-${state}`, localState),
            clientMessageId: durable.clientMessageId,
          },
        });
        expect(store.getSnapshot("organizer").queueCommands.get(state)).toEqual(
          durable,
        );
        expect(
          store.getSnapshot("organizer").queueCommands.has(`local-${state}`),
        ).toBe(false);
        expect(store.getSnapshot("organizer").queueRevision).toBe(durable.revision);
      }
    },
  );

  it("retains legacy optimistic rows without a durable match", () => {
    const store = new NexusSessionStreamStore();
    const local = queueCommand("local", "saving");
    store.apply({ session: "organizer", op: "queue_transition", command: local });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 2,
      commands: [queueCommand("A", "queued", 2)],
    });
    expect(store.getSnapshot("organizer").queueCommands.get("local")).toEqual(local);
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: { ...local, state: "failed" },
    });
    expect(store.getSnapshot("organizer").queueCommands.get("local")?.state).toBe(
      "failed",
    );
    expect(store.getSnapshot("organizer").queueRevision).toBe(2);
  });

  it.each(["queue_snapshot", "queue_transition"] as const)(
    "retains client identity learned from an equal-sequence %s",
    (op) => {
      const store = new NexusSessionStreamStore();
      store.bindRuntimeSession("organizer", "s_organizer");
      const completed = {
        ...queueCommand("A", "completed", 5),
        sessionId: "s_organizer",
        correlationOwned: true,
      };
      store.apply({
        session: "organizer",
        op: "queue_transition",
        command: {
          ...completed,
          clientMessageId: undefined,
          correlationOwned: undefined,
        },
      });
      store.apply({
        session: "organizer",
        op,
        queueSequence: 5,
        queueRevision: 5,
        command: completed,
        commands: [completed],
        correlationCurrent: true,
      });
      store.apply({
        session: "organizer",
        op: "queue_snapshot",
        queueSequence: 6,
        commands: [],
      });
      store.apply({
        session: "organizer",
        op: "queue_transition",
        command: {
          ...queueCommand("local-A", "failed"),
          clientMessageId: completed.clientMessageId,
        },
      });
      expect(store.getSnapshot("organizer").queueCommands.size).toBe(0);
      expect(store.getSnapshot("organizer").queueRevision).toBe(5);
    },
  );

  it.each([5, 6])(
    "does not replace known client identity with conflicting evidence at sequence %s",
    (sequence) => {
      const store = new NexusSessionStreamStore();
      store.bindRuntimeSession("organizer", "s_organizer");
      const completed = {
        ...queueCommand("A", "completed", 5),
        sessionId: "s_organizer",
        correlationOwned: true,
      };
      store.apply({
        session: "organizer",
        op: "queue_transition",
        command: completed,
        correlationCurrent: true,
      });
      store.apply({
        session: "organizer",
        op: "queue_snapshot",
        queueSequence: sequence,
        commands: [
          { ...completed, sequence, clientMessageId: "conflicting-client" },
        ],
      });
      store.apply({
        session: "organizer",
        op: "queue_snapshot",
        queueSequence: 7,
        commands: [],
      });
      store.apply({
        session: "organizer",
        op: "queue_transition",
        command: {
          ...queueCommand("local-A", "failed"),
          clientMessageId: completed.clientMessageId,
        },
      });
      expect(store.getSnapshot("organizer").queueCommands.size).toBe(0);
    },
  );

  it.each(["queue_transition", "queue_snapshot"] as const)(
    "rejects conflicting client identity before %s can change visible correlation",
    (op) => {
      const store = new NexusSessionStreamStore();
      const durable = queueCommand("A", "started", 5);
      const local = queueCommand("local-B", "saving");
      store.apply({
        session: "organizer",
        op: "queue_transition",
        command: durable,
      });
      store.apply({ session: "organizer", op: "queue_transition", command: local });
      const conflicting = {
        ...queueCommand("A", "completed", 6),
        clientMessageId: local.clientMessageId,
      };
      store.apply({
        session: "organizer",
        op,
        queueSequence: 6,
        command: conflicting,
        commands: [conflicting],
      });
      const state = store.getSnapshot("organizer");
      expect(state.queueCommands.get("A")).toEqual(durable);
      expect(state.queueCommands.get("local-B")).toEqual(local);
      expect(state.queueCommands.size).toBe(2);
    },
  );

  it.each(["queue_transition", "queue_snapshot"] as const)(
    "keeps known visible identity when a %s omits the client ID",
    (op) => {
      const store = new NexusSessionStreamStore();
      const durable = queueCommand("A", "started", 5);
      store.apply({
        session: "organizer",
        op: "queue_transition",
        command: durable,
      });
      const completed = {
        ...queueCommand("A", "completed", 6),
        clientMessageId: undefined,
      };
      store.apply({
        session: "organizer",
        op,
        queueSequence: 6,
        command: completed,
        commands: [completed],
      });
      expect(store.getSnapshot("organizer").queueCommands.get("A")).toEqual({
        ...completed,
        clientMessageId: durable.clientMessageId,
      });
    },
  );

  it.each([
    { op: "queue_transition" as const, queueSequence: 5 },
    { op: "queue_snapshot" as const, queueSequence: 6 },
    { op: "queue_snapshot" as const, queueSequence: 5 },
    { op: "queue_snapshot" as const, queueSequence: 0 },
  ])(
    "enriches visible correlation without rewinding state via %j",
    ({ op, queueSequence }) => {
      const store = new NexusSessionStreamStore();
      store.bindRuntimeSession("organizer", "s_organizer");
      const completed = {
        ...queueCommand("A", "completed", 5),
        sessionId: "s_organizer",
        correlationOwned: true,
      };
      const sparse = {
        ...completed,
        clientMessageId: undefined,
        correlationOwned: undefined,
      };
      const local = queueCommand("local-B", "saving");
      store.apply({ session: "organizer", op: "queue_transition", command: local });
      store.apply({
        session: "organizer",
        op: "queue_snapshot",
        queueSequence: 6,
        queueRevision: 6,
        commands: [sparse],
      });
      store.apply({
        session: "organizer",
        op,
        queueSequence,
        command: { ...completed, state: "queued" },
        commands: [{ ...completed, state: "queued" }],
        correlationCurrent: true,
      });
      expect(store.getSnapshot("organizer").queueCommands.get("A")).toEqual(
        completed,
      );
      expect(store.getSnapshot("organizer").queueCommands.get("local-B")).toEqual(
        local,
      );
      expect(store.getSnapshot("organizer").queueSequence).toBe(6);
      store.apply({
        session: "organizer",
        op: "queue_snapshot",
        queueSequence: 7,
        commands: [],
      });
      store.apply({
        session: "organizer",
        op: "queue_transition",
        command: {
          ...queueCommand("local-A", "failed"),
          clientMessageId: completed.clientMessageId,
        },
      });
      expect([...store.getSnapshot("organizer").queueCommands.values()]).toEqual([
        local,
      ]);
      expect(store.getSnapshot("organizer").queueRevision).toBe(6);
    },
  );

  it("rejects a late local failure after a snapshot removes its durable command", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    const durable = {
      ...queueCommand("A", "completed", 3),
      sessionId: "s_organizer",
      correlationOwned: true,
    };
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: durable,
      correlationCurrent: true,
    });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 4,
      queueRevision: 4,
      commands: [],
    });
    store.apply({
      session: "organizer",
      op: "queue_transition",
      queueRevision: 0,
      command: {
        ...queueCommand("local-A", "failed"),
        clientMessageId: durable.clientMessageId,
      },
    });
    expect(store.getSnapshot("organizer").queueCommands.size).toBe(0);
    expect(store.getSnapshot("organizer").queueRevision).toBe(4);
  });

  it("does not use a newer queue sequence to override explicit live idle activity", () => {
    const store = new NexusSessionStreamStore();
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 1,
      commands: [],
      turnActive: true,
    });
    store.apply({ session: "organizer", op: "turn_active", turnActive: false });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 2,
      commands: [queueCommand("A", "queued", 2)],
      turnActive: true,
    });
    expect(store.getSnapshot("organizer").turnActive).toBe(false);
    expect(store.getSnapshot("organizer").queueCommands.has("A")).toBe(true);
  });

  it("clears queue replay evidence when the runtime session changes", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "old");
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 8,
      commands: [queueCommand("A", "completed", 8)],
    });
    store.apply({ session: "organizer", op: "turn_active", turnActive: false });
    store.bindRuntimeSession("organizer", "new");
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 1,
      commands: [queueCommand("A", "queued", 1)],
      turnActive: true,
    });
    expect(store.getSnapshot("organizer").queueCommands.get("A")?.state).toBe(
      "queued",
    );
    expect(store.getSnapshot("organizer").turnActive).toBe(true);
  });

  it("remembers receipt sequence even when the command omits its own sequence", () => {
    const store = new NexusSessionStreamStore();
    store.apply({
      session: "organizer",
      op: "queue_transition",
      queueSequence: 5,
      queueRevision: 5,
      command: queueCommand("A", "started"),
    });
    store.apply({
      session: "organizer",
      op: "queue_transition",
      queueSequence: 4,
      queueRevision: 4,
      command: queueCommand("B", "queued"),
    });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 3,
      commands: [],
    });
    expect(store.getSnapshot("organizer").queueCommands.get("A")?.state).toBe(
      "started",
    );
    expect(store.getSnapshot("organizer").queueCommands.get("B")?.state).toBe(
      "queued",
    );
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: queueCommand("A", "queued", 2),
    });
    expect(store.getSnapshot("organizer").queueCommands.get("A")?.state).toBe(
      "started",
    );
  });

  it("does not let an equal-sequence queue snapshot revive a rejected busy bit", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "session-1");
    store.apply({
      session: "organizer",
      runtimeSessionId: "session-1",
      op: "queue_snapshot",
      commands: [],
      queueRevision: 9,
      queueSequence: 9,
      redirectMode: "native_steer",
      turnActive: true,
    });
    store.apply({
      session: "organizer",
      runtimeSessionId: "session-1",
      op: "turn_active",
      turnActive: false,
    });

    store.apply({
      session: "organizer",
      runtimeSessionId: "session-1",
      op: "queue_snapshot",
      commands: [],
      queueRevision: 9,
      queueSequence: 9,
      redirectMode: "native_steer",
      turnActive: true,
    });

    expect(store.getSnapshot("organizer").turnActive).toBe(false);
  });

  it("resets stale queue authority when an agent binds a new runtime session", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "session-old");
    store.apply({
      session: "organizer",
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

    store.bindRuntimeSession("organizer", "session-current");

    const state = store.getSnapshot("organizer");
    expect(state.runtimeSessionId).toBe("session-current");
    expect(state.queueCommands.size).toBe(0);
    expect(state.queueRevision).toBe(0);
    expect(state.queueSequence).toBe(0);
  });

  it("surfaces a typed queue-authority outage and its explicit restore", () => {
    // Gateway wire contract (Maintainer, direct message):
    // fatal:false queue.err degrades queue authority only; queue.restored
    // flips it back without requiring a fresh queue.snapshot.
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "session-1");
    expect(store.getSnapshot("organizer").queueAuthority.available).toBe(true);

    store.apply({
      session: "organizer",
      op: "queue_authority",
      available: false,
      error: "event page poll failed",
      phase: "events",
    });
    let state = store.getSnapshot("organizer");
    expect(state.queueAuthority.available).toBe(false);
    expect(state.queueAuthority.error).toBe("event page poll failed");
    expect(state.queueAuthority.phase).toBe("events");

    store.apply({
      session: "organizer",
      op: "queue_authority",
      available: true,
      seq: 7,
    });
    state = store.getSnapshot("organizer");
    expect(state.queueAuthority.available).toBe(true);
    expect(state.queueAuthority.error).toBeNull();
    expect(state.queueAuthority.phase).toBeNull();
    expect(state.queueAuthority.restoredSeq).toBe(7);
  });

  it("ignores malformed queue_authority frames instead of clearing a real outage", () => {
    // the review (direct message): restore must
    // require explicit available === true. A malformed frame with absent
    // or non-boolean availability must not clear a degraded state.
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "session-1");
    store.apply({
      session: "organizer",
      op: "queue_authority",
      available: false,
      error: "event page poll failed",
      phase: "events",
    });
    expect(store.getSnapshot("organizer").queueAuthority.available).toBe(false);

    // Absent availability.
    store.apply({ session: "organizer", op: "queue_authority" });
    expect(store.getSnapshot("organizer").queueAuthority.available).toBe(false);
    expect(store.getSnapshot("organizer").queueAuthority.error).toBe(
      "event page poll failed",
    );

    // Non-boolean availability.
    store.apply({
      session: "organizer",
      op: "queue_authority",
      available: "true" as unknown as boolean,
    });
    expect(store.getSnapshot("organizer").queueAuthority.available).toBe(false);
    store.apply({
      session: "organizer",
      op: "queue_authority",
      available: 1 as unknown as boolean,
    });
    expect(store.getSnapshot("organizer").queueAuthority.available).toBe(false);
    expect(store.getSnapshot("organizer").queueAuthority.phase).toBe("events");

    // Only the explicit boolean restore clears it.
    store.apply({
      session: "organizer",
      op: "queue_authority",
      available: true,
      seq: 9,
    });
    expect(store.getSnapshot("organizer").queueAuthority.available).toBe(true);
    expect(store.getSnapshot("organizer").queueAuthority.restoredSeq).toBe(9);
  });

  it("keeps typed degradation through queue_snapshot until explicit queue.restored", () => {
    // the correction (via Maintainer, direct message):
    // in typed mode a queue.snapshot hydrates queue contents but must NOT
    // clear queue-authority degradation. Only explicit queue.restored does.
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "session-1");
    store.apply({
      session: "organizer",
      op: "queue_authority",
      available: false,
      error: "event page poll failed",
      phase: "events",
    });
    store.apply({
      session: "organizer",
      op: "queue_authority",
      available: false,
      error: "snapshot refresh failed",
      phase: "refresh",
    });

    // Overlap: a snapshot arrives while degraded — contents hydrate,
    // authority stays down.
    store.apply({
      session: "organizer",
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
    let state = store.getSnapshot("organizer");
    expect(state.queueCommands.has("cmd-1")).toBe(true);
    expect(state.queueAuthority.available).toBe(false);
    expect(state.queueAuthority.phase).toBe("refresh");

    store.apply({
      session: "organizer",
      op: "queue_authority",
      available: true,
      seq: 4,
    });
    state = store.getSnapshot("organizer");
    expect(state.queueAuthority.available).toBe(true);
    expect(state.queueAuthority.restoredSeq).toBe(4);
  });

  it("clears a degraded queue authority when a new runtime session binds", () => {
    // Reconnect lands on a fresh socket/lane: stale outage state must not
    // haunt the new runtime session's affordance.
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "session-old");
    store.apply({
      session: "organizer",
      op: "queue_authority",
      available: false,
      error: "snapshot refresh failed",
      phase: "refresh",
    });
    expect(store.getSnapshot("organizer").queueAuthority.available).toBe(false);

    store.bindRuntimeSession("organizer", "session-new");
    const state = store.getSnapshot("organizer");
    expect(state.queueAuthority.available).toBe(true);
    expect(state.queueAuthority.error).toBeNull();
  });

  it("dismisses a read-only queue row locally without mutating daemon state", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "session-1");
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
      session: "organizer",
      runtimeSessionId: "session-1",
      op: "queue_snapshot",
      commands: [failed],
      queueRevision: 3,
      queueSequence: 3,
    });

    store.dismissQueueCommand("organizer", "failed-command");
    expect(
      store.getSnapshot("organizer").queueCommands.get("failed-command"),
    ).toEqual(failed);
    expect(store.isQueueCommandDismissed("organizer", "failed-command")).toBe(true);

    store.apply({
      session: "organizer",
      runtimeSessionId: "session-1",
      op: "queue_snapshot",
      commands: [failed],
      queueRevision: 3,
      queueSequence: 3,
    });
    expect(
      store.getSnapshot("organizer").queueCommands.get("failed-command"),
    ).toEqual(failed);
    expect(store.isQueueCommandDismissed("organizer", "failed-command")).toBe(true);
  });

  it("restores persisted dismissal before hydration without synthesizing command facts", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "session-1");
    store.restoreQueueDismissals("organizer", [{ commandId: "A", clientMessageId: "client-A" }]);
    expect(store.getSnapshot("organizer").queueCommands.size).toBe(0);
    store.apply({ session: "organizer", op: "queue_transition", command: queueCommand("A", "claimed", 1) });
    expect(store.isQueueCommandDismissed("organizer", "A")).toBe(true);
    expect(store.getSnapshot("organizer").queueCommands.get("A")?.state).toBe("claimed");
  });

  it("revokes persisted dismissal on authentication replacement, including unhydrated selectors", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "session-1");
    store.restoreQueueDismissals("organizer", [{ commandId: "A" }, { commandId: "not-yet-hydrated" }]);
    store.apply({ session: "organizer", op: "queue_transition", command: queueCommand("A", "claimed", 1) });
    store.invalidateCallerCorrelations();
    expect(store.isQueueCommandDismissed("organizer", "A")).toBe(false);
    expect(store.isQueueCommandDismissed("organizer", "not-yet-hydrated")).toBe(false);
  });

  it("does not let a persisted client alias hide another caller's reused ID", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "session-1");
    store.restoreQueueDismissals("organizer", [{ commandId: "same", clientMessageId: "same" }]);
    store.apply({ session: "organizer", op: "queue_transition", correlationCurrent: true, command: {
      ...queueCommand("foreign", "claimed", 1), clientMessageId: "same", correlationOwned: false,
    } });
    expect(store.isQueueCommandDismissed("organizer", "foreign")).toBe(false);
    store.apply({ session: "organizer", op: "queue_transition", correlationCurrent: true, command: {
      ...queueCommand("owned", "claimed", 2), clientMessageId: "same", correlationOwned: true,
    } });
    expect(store.isQueueCommandDismissed("organizer", "owned")).toBe(true);

    // Once a command has its own durable ID it is no longer an alias.
    const distinct = new NexusSessionStreamStore();
    distinct.bindRuntimeSession("organizer", "session-1");
    distinct.restoreQueueDismissals("organizer", [{ commandId: "A", clientMessageId: "same" }]);
    distinct.apply({ session: "organizer", op: "queue_transition", correlationCurrent: true, command: {
      ...queueCommand("owned", "claimed", 2), clientMessageId: "same", correlationOwned: true,
    } });
    expect(distinct.isQueueCommandDismissed("organizer", "owned")).toBe(false);
  });

  //: "if I dismiss them... this means that they should be
  // dead on the ui." A dismissal is final per viewer and command: no later
  // evidence (delivered, failed or still unconfirmed) brings the row back,
  // in this run or after a reload. The evidence it was made on is kept for
  // diagnostics only.
  it.each([
    ["delivered", { ...queueCommand("A", "queued", 4) }],
    ["completed", { ...queueCommand("A", "completed", 5) }],
    ["failed", { ...queueCommand("A", "failed", 5) }],
    ["still unconfirmed", { ...queueCommand("A", "saving"), deliveryEvidence: "terminal_uncertain" }],
  ] satisfies Array<[string, NexusQueueCommand]>)("keeps a row dismissed while unconfirmed hidden when %s evidence arrives", (_label, later) => {
    const unconfirmed = { ...queueCommand("A", "saving"), deliveryEvidence: "ack_pending_uncertain" } satisfies NexusQueueCommand;
    // This run: dismissed on the row, then evidence arrives.
    const live = new NexusSessionStreamStore();
    live.bindRuntimeSession("organizer", "session-1");
    live.apply({ session: "organizer", op: "queue_transition", command: unconfirmed });
    live.dismissQueueCommand("organizer", "A");
    live.restoreQueueDismissals("organizer", [{ commandId: "A", clientMessageId: "client-A", evidence: "unconfirmed" }]);
    expect(live.isQueueCommandDismissed("organizer", "A")).toBe(true);
    live.apply({ session: "organizer", op: "queue_transition", command: later });
    expect(live.isQueueCommandDismissed("organizer", "A")).toBe(true);
    // After a reload: the stored dismissal is restored before or after the
    // row's facts, and still hides it whatever they say.
    const reloaded = new NexusSessionStreamStore();
    reloaded.bindRuntimeSession("organizer", "session-1");
    reloaded.restoreQueueDismissals("organizer", [{ commandId: "A", clientMessageId: "client-A", evidence: "unconfirmed" }]);
    reloaded.apply({ session: "organizer", op: "queue_transition", command: unconfirmed });
    expect(reloaded.isQueueCommandDismissed("organizer", "A")).toBe(true);
    reloaded.apply({ session: "organizer", op: "queue_transition", command: later });
    expect(reloaded.isQueueCommandDismissed("organizer", "A")).toBe(true);
    const restoredLate = new NexusSessionStreamStore();
    restoredLate.bindRuntimeSession("organizer", "session-1");
    restoredLate.apply({ session: "organizer", op: "queue_transition", command: later });
    restoredLate.restoreQueueDismissals("organizer", [{ commandId: "A", clientMessageId: "client-A", evidence: "unconfirmed" }]);
    expect(restoredLate.isQueueCommandDismissed("organizer", "A")).toBe(true);
  });

  it("keeps hiding a row dismissed on what it already showed", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "session-1");
    const acknowledged = [{ commandId: "A", clientMessageId: "client-A", evidence: "other" }];
    store.restoreQueueDismissals("organizer", acknowledged as never);
    store.apply({ session: "organizer", op: "queue_transition", command: queueCommand("A", "claimed", 1) });
    expect(store.isQueueCommandDismissed("organizer", "A")).toBe(true);
  });

  it("retains dismissed facts across omissions and still accepts newer transitions", () => {
    const store = new NexusSessionStreamStore();
    const command = queueCommand("A", "claimed", 2);
    store.apply({ session: "organizer", op: "queue_transition", command });
    store.dismissQueueCommand("organizer", "A");
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 3,
      commands: [],
    });
    expect(store.getSnapshot("organizer").queueCommands.get("A")).toEqual(command);
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: queueCommand("A", "started", 4),
    });
    store.apply({
      session: "organizer",
      op: "queue_snapshot",
      queueSequence: 5,
      commands: [command],
    });
    expect(store.getSnapshot("organizer").queueCommands.get("A")?.state).toBe(
      "started",
    );
    expect(store.isQueueCommandDismissed("organizer", "A")).toBe(true);
  });

  it("evicts only the oldest dismissal marker at the bounded limit", () => {
    const store = new NexusSessionStreamStore();
    for (let index = 0; index <= SESSION_QUEUE_COMMAND_LIMIT; index += 1) {
      const command = queueCommand(`A${index}`, "claimed", index + 1);
      store.apply({ session: "organizer", op: "queue_transition", command });
      store.dismissQueueCommand("organizer", command.commandId);
    }
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: queueCommand("A0", "claimed", 200),
    });
    expect(store.isQueueCommandDismissed("organizer", "A0")).toBe(false);
    expect(store.isQueueCommandDismissed("organizer", "A1")).toBe(true);
    expect(
      store.isQueueCommandDismissed("organizer", `A${SESSION_QUEUE_COMMAND_LIMIT}`),
    ).toBe(true);
    expect(store.getSnapshot("organizer").queueCommands.size).toBeLessThanOrEqual(
      SESSION_QUEUE_COMMAND_LIMIT,
    );
    store.discard("organizer");
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: queueCommand("A1", "claimed", 1),
    });
    expect(store.isQueueCommandDismissed("organizer", "A1")).toBe(false);
  });

  it("rejects conflicting client aliases before a dismissal can spread", () => {
    const store = new NexusSessionStreamStore();
    const original = queueCommand("A", "claimed", 1);
    const other = queueCommand("B", "claimed", 2);
    store.applyBatch([
      { session: "organizer", op: "queue_transition", command: original },
      { session: "organizer", op: "queue_transition", command: other },
    ]);
    store.dismissQueueCommand("organizer", "A");
    store.apply({
      session: "organizer",
      op: "queue_transition",
      command: {
        ...other,
        clientMessageId: original.clientMessageId,
        sequence: 3,
      },
    });
    expect(store.getSnapshot("organizer").queueCommands.get("B")).toEqual(other);
    expect(store.isQueueCommandDismissed("organizer", "B")).toBe(false);
  });

  it("reconciles an optimistic saving row by stable clientMessageId", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "session-1");
    store.apply({
      session: "organizer",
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
      session: "organizer",
      op: "queue_transition",
      command: {
        commandId: "cmd-1",
        clientMessageId: "client-1",
        sessionId: "session-1",
        correlationOwned: true,
        text: "optimistic",
        state: "queued",
        createdAt: 1,
        revision: 1,
        sequence: 1,
      },
      queueRevision: 1,
      queueSequence: 1,
      correlationCurrent: true,
    });

    const commands = store.getSnapshot("organizer").queueCommands;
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
      session: "organizer",
      op: "upsert",
      row: { ...partialRow, messageId: "replayed", id: "replayed" },
    });
    store.apply({ session: "organizer", op: "remove", rowId: "replayed" });

    expect(store.getSnapshot("organizer").rows.has("replayed")).toBe(false);
    expect(store.getSnapshot("organizer").rowRevisions.has("replayed")).toBe(false);
  });

  it("bounds disposable rows and their revisions while preserving open rows", () => {
    const store = new NexusSessionStreamStore();
    for (let index = 0; index < SESSION_STREAM_ROW_LIMIT; index += 1) {
      store.apply({
        session: "organizer",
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
      session: "organizer",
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
        session: "organizer",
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

    const snapshot = store.getSnapshot("organizer");
    expect(snapshot.rows.size).toBe(SESSION_STREAM_ROW_LIMIT);
    expect(snapshot.rowRevisions.size).toBe(SESSION_STREAM_ROW_LIMIT);
    expect(snapshot.rows.has("open-row")).toBe(true);
    expect(snapshot.openRowIds.has("open-row")).toBe(true);
    expect(snapshot.rows.has("m0")).toBe(false);
    expect(snapshot.rows.has("new-19")).toBe(true);
  });

  it("matches single-apply semantics in applyBatch while keeping prior and post snapshots immutable", () => {
    const batched = new NexusSessionStreamStore();
    const single = new NexusSessionStreamStore();
    const initial = {
      session: "organizer",
      op: "upsert" as const,
      sourceEventId: "ev-init",
      row: { ...partialRow, id: "init", messageId: "init", text: "seed", when: 0 },
    };
    batched.apply(initial);
    single.apply(initial);

    const beforeBatched = batched.getSnapshot("organizer");
    const beforeRowsSize = beforeBatched.rows.size;
    const beforeRevsSize = beforeBatched.rowRevisions.size;
    const beforeSettledSize = beforeBatched.settledRowRevisions.size;
    const beforeSeenSize = beforeBatched.seenSourceEvents.size;

    const batchCount = Math.max(10, Math.min(400, SESSION_STREAM_ROW_LIMIT - 20));
    const mutations = [];
    for (let i = 0; i < batchCount; i += 1) {
      const id = `batch-${i}`;
      mutations.push(
        {
          session: "organizer",
          op: "upsert" as const,
          sourceEventId: `ev-${i}-start`,
          row: {
            ...partialRow,
            id,
            messageId: id,
            sourceSeq: i * 3 + 1,
            when: i + 1,
            text: "",
          },
        },
        {
          session: "organizer",
          op: "append_text" as const,
          rowId: id,
          delta: `hello-${i}`,
          sourceEventId: `ev-${i}-delta`,
          sourceSeq: i * 3 + 2,
        },
        {
          session: "organizer",
          op: "settle" as const,
          rowId: id,
          sourceEventId: `ev-${i}-end`,
        },
      );
    }
    mutations.push({
      session: "organizer",
      op: "remove" as const,
      rowId: "batch-0",
      sourceEventId: "ev-remove-0",
    });

    const notifications = vi.fn();
    batched.subscribe(notifications);
    batched.applyBatch(mutations);
    for (const m of mutations) single.apply(m);

    expect(notifications).toHaveBeenCalledTimes(1);
    expect(beforeBatched.rows.size).toBe(beforeRowsSize);
    expect(beforeBatched.rowRevisions.size).toBe(beforeRevsSize);
    expect(beforeBatched.settledRowRevisions.size).toBe(beforeSettledSize);
    expect(beforeBatched.seenSourceEvents.size).toBe(beforeSeenSize);

    const afterBatched = batched.getSnapshot("organizer");
    const afterSingle = single.getSnapshot("organizer");
    expect(afterBatched.revision).toBe(afterSingle.revision);
    expect([...afterBatched.rows.entries()]).toEqual([...afterSingle.rows.entries()]);
    expect([...afterBatched.rowRevisions.entries()]).toEqual([
      ...afterSingle.rowRevisions.entries(),
    ]);
    expect([...afterBatched.settledRowRevisions.entries()]).toEqual([
      ...afterSingle.settledRowRevisions.entries(),
    ]);
    expect([...afterBatched.openRowIds]).toEqual([...afterSingle.openRowIds]);
    expect([...afterBatched.seenSourceEvents]).toEqual([
      ...afterSingle.seenSourceEvents,
    ]);

    const postCount = afterBatched.rows.size;
    batched.apply({
      session: "organizer",
      op: "upsert",
      sourceEventId: "ev-post",
      row: { ...partialRow, id: "post", messageId: "post", text: "after", when: 999 },
    });
    expect(afterBatched.rows.size).toBe(postCount);
    expect(batched.getSnapshot("organizer").rows.size).toBe(postCount + 1);
  });

  it("does not record sourceEventId for early-rejected mutations during applyBatch", () => {
    const store = new NexusSessionStreamStore();
    store.applyBatch([
      {
        session: "organizer",
        op: "upsert",
        sourceEventId: "ev-prime",
        row: { ...partialRow, id: "m1", messageId: "m1", text: "prime", when: 1 },
      },
      // Missing clientMessageId -> rejected early; must NOT pollute seenSourceEvents.
      {
        session: "organizer",
        op: "input_ack",
        sourceEventId: "ev-b",
      },
      // Corrected ACK carrying the same sourceEventId must be accepted.
      {
        session: "organizer",
        op: "input_ack",
        sourceEventId: "ev-b",
        clientMessageId: "cm-1",
      },
    ]);

    expect(store.getSnapshot("organizer").inputResults.get("cm-1")).toEqual({
      ok: true,
    });
  });

  it("retires canonical provenance on remove-then-reupsert inside the same applyBatch", () => {
    const store = new NexusSessionStreamStore();
    const rowA = { ...partialRow, id: "A", messageId: "A", text: "same text", when: 1 };
    const pageMeta = {
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      afterCursor: null,
      headRootId: "root-1",
      headRevision: 1,
    };
    store.seed("organizer", [rowA], false, 0, pageMeta, true);

    store.applyBatch([
      { session: "organizer", op: "remove", rowId: "A" },
      { session: "organizer", op: "upsert", row: rowA },
    ]);

    store.seed("organizer", [], false, store.getSnapshot("organizer").revision, pageMeta, true);
    expect(store.getSnapshot("organizer").rows.get("A")).toEqual(
      expect.objectContaining({ id: "A", text: "same text" }),
    );
  });

  it("retires canonical provenance on trimRows eviction-then-reupsert inside the same applyBatch", () => {
    const store = new NexusSessionStreamStore();
    const seededRows = Array.from({ length: SESSION_STREAM_ROW_LIMIT }, (_, i) => ({
      ...partialRow,
      id: `c-${i}`,
      messageId: `c-${i}`,
      text: `canonical-${i}`,
      when: i + 1,
    }));
    const pageMeta = {
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      afterCursor: null,
      headRootId: "root-1",
      headRevision: 1,
    };
    store.seed("organizer", seededRows, false, 0, pageMeta, true);

    // Pushing one extra row evicts c-0; re-upserting c-0 live in the same batch
    // must treat c-0 as uncommitted live state rather than canonical.
    store.applyBatch([
      {
        session: "organizer",
        op: "upsert",
        row: {
          ...partialRow,
          id: "live-overflow",
          messageId: "live-overflow",
          text: "overflow",
          when: SESSION_STREAM_ROW_LIMIT + 1,
        },
      },
      { session: "organizer", op: "upsert", row: seededRows[0] },
    ]);

    store.seed("organizer", [], false, store.getSnapshot("organizer").revision, pageMeta, true);
    expect(store.getSnapshot("organizer").rows.get("c-0")).toEqual(
      expect.objectContaining({ id: "c-0", text: "canonical-0" }),
    );
  });

  it("seals callback-held snapshots across nested applyBatch inside onQueueTerminal", () => {
    let callbackSnapshot: ReturnType<NexusSessionStreamStore["getSnapshot"]> | null =
      null;
    let callbackTextAtCapture: string | undefined;
    const store = new NexusSessionStreamStore(undefined, (laneKey) => {
      store.applyBatch([
        {
          session: laneKey,
          op: "upsert",
          row: { ...partialRow, id: "nested", messageId: "nested", text: "start", when: 2 },
        },
      ]);
      callbackSnapshot = store.getSnapshot(laneKey);
      callbackTextAtCapture = callbackSnapshot.rows.get("nested")?.text;
    });
    store.bindRuntimeSession("organizer", "s_organizer");

    store.applyBatch([
      {
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: "queue_snapshot",
        queueSequence: 1,
        queueRevision: 1,
        correlationCurrent: true,
        commands: [
          {
            commandId: "cmd-1",
            clientMessageId: "cm-1",
            sessionId: "s_organizer",
            text: "hi",
            state: "completed",
            sequence: 1,
            revision: 1,
            createdAt: 1,
            correlationOwned: true,
          },
        ],
      },
      {
        session: "organizer",
        op: "append_text",
        rowId: "nested",
        delta: " + outer",
      },
    ]);

    expect(callbackSnapshot).not.toBeNull();
    expect(callbackTextAtCapture).toBe("start");
    expect(callbackSnapshot!.rows.get("nested")?.text).toBe("start");
    expect(store.getSnapshot("organizer").rows.get("nested")?.text).toBe("start + outer");
    expect(store.getSnapshot("organizer").revision).toBeGreaterThan(
      callbackSnapshot!.revision,
    );
  });

  it("freezes lazy canonical digests before live mutation while keeping unmodified rows committed", () => {
    const store = new NexusSessionStreamStore();
    const rowA = { ...partialRow, id: "a", messageId: "a", text: "saved-a", settled: true, when: 1 };
    const rowB = { ...partialRow, id: "b", messageId: "b", text: "saved-b", settled: true, when: 2 };
    const meta = {
      headRootId: "root-1",
      headRevision: 2,
      beforeCursor: null,
      afterCursor: { rowId: "b", seq: 2 },
      hasBefore: false,
      hasAfter: false,
      canonicalRowIds: ["a", "b"],
    };

    store.seed("organizer", [rowA, rowB], false, 0, meta, true);
    // Live batch mutates rowB while leaving rowA untouched.
    store.applyBatch([
      { session: "organizer", op: "append_text", rowId: "b", delta: " + live" },
      {
        session: "organizer",
        op: "upsert",
        row: { ...rowB, text: "saved-b + live", settled: true, sourceSeq: 10 },
      },
    ]);

    // A reload with replaceSettledRows=true drops unmodified rowA when absent
    // from the new page, but keeps mutated rowB because its frozen canonical
    // digest differs from the live content.
    store.seed(
      "organizer",
      [],
      false,
      store.getSnapshot("organizer").revision,
      { ...meta, headRevision: 3, canonicalRowIds: [] },
      true,
    );
    expect(store.getSnapshot("organizer").rows.has("a")).toBe(false);
    expect(store.getSnapshot("organizer").rows.get("b")?.text).toBe("saved-b + live");
  });
});

it("rejects replayed START and CONTENT behind a restored finalized occurrence", () => {
  const store = new NexusSessionStreamStore();
  const id = "same-occurrence";
  const final = { id, occurrenceId: id, messageId: "native", role: "agent" as const, when: 1,
    text: "Fully written response", sourceSeq: "22", settled: true };
  store.seed("organizer", [final], false);
  store.apply({ session: "organizer", op: "upsert", row: { ...final, sourceSeq: "19", text: "", settled: false },
    sourceSeq: "19", sourceEventId: "replayed-start" });
  store.apply({ session: "organizer", op: "append_text", rowId: id, delta: "Fully",
    sourceSeq: "20", sourceEventId: "replayed-content" });
  expect(store.getSnapshot("organizer").rows.get(id)).toEqual(final);
  expect(store.getSnapshot("organizer").openRowIds.has(id)).toBe(false);
});

it("accepts new tool arguments after the saved sequence and rejects replayed ones in the same boot", () => {
  const store = new NexusSessionStreamStore();
  const id = "tool-occurrence";
  store.seed("organizer", [{ id, occurrenceId: id, role: "tool", when: 1, text: "", sourceSeq: "boot:22",
    tool: { id: "native", name: "command", status: "running", args: "saved", result: "" } }], true);
  store.apply({ session: "organizer", op: "append_tool_args", rowId: id, delta: "-replayed", sourceSeq: "boot:9" });
  store.apply({ session: "organizer", op: "append_tool_args", rowId: id, delta: "-new", sourceSeq: "boot:23" });
  expect(store.getSnapshot("organizer").rows.get(id)).toMatchObject({ sourceSeq: "boot:23", tool: { args: "saved-new" } });
});

it("applies only new content to restored unfinished text and tool arguments", () => {
  const store = new NexusSessionStreamStore();
  store.seed("organizer", [
    { id: "text", role: "agent", when: 1, text: "Hello", sourceSeq: "2" },
    { id: "tool", occurrenceId: "tool", role: "tool", when: 1, text: "", sourceSeq: "4",
      tool: { id: "write", name: "write", status: "running", args: "ab", result: "" } },
  ], true);
  store.applyBatch([
    { session: "organizer", op: "append_text", rowId: "text", delta: "Hello", sourceSeq: 2 },
    { session: "organizer", op: "append_tool_args", rowId: "tool", delta: "ab", sourceSeq: 4 },
    { session: "organizer", op: "append_text", rowId: "text", delta: "!", sourceSeq: "5" },
    { session: "organizer", op: "append_tool_args", rowId: "tool", delta: "c", sourceSeq: "6" },
  ]);
  const { rows } = store.getSnapshot("organizer");
  expect(rows.get("text")).toMatchObject({ text: "Hello!", sourceSeq: "5" });
  expect(rows.get("tool")).toMatchObject({ tool: { args: "abc" }, sourceSeq: "6" });
});

it.each([null, "reasoning"] as const)("keeps distinct live fragments sharing START's sequence on a %s row", (channel) => {
  const store = new NexusSessionStreamStore();
  const row = { id: "occ", occurrenceId: "occ", messageId: "native", role: "agent", when: 1, channel, text: "", sourceSeq: "20" };
  store.apply({ session: "organizer", op: "upsert", row, sourceSeq: "20", sourceEventId: "start" });
  const first = { session: "organizer", op: "append_text" as const, rowId: "occ", delta: "Hello", sourceSeq: "20", sourceEventId: "content" };
  store.apply(first);
  store.apply(first);
  expect(store.getSnapshot("organizer").rows.get("occ")?.text).toBe("Hello");
  store.apply({ ...first, delta: " again", sourceEventId: "other-content" });
  store.apply({ ...first, delta: "!", sourceSeq: "21", sourceEventId: "next-content" });
  expect(store.getSnapshot("organizer").rows.get("occ")?.text).toBe("Hello again!");
});

it("does not erase a restored aggregate when the opening update replays at its exact sequence", () => {
  const store = new NexusSessionStreamStore();
  const row = { id: "occ", occurrenceId: "occ", messageId: "native", role: "agent", when: 1, text: "Hello", sourceSeq: "20" };
  store.seed("organizer", [row], false);
  store.apply({ session: "organizer", op: "upsert", row: { ...row, text: "" }, sourceSeq: "20", sourceEventId: "start" });
  expect(store.getSnapshot("organizer").rows.get("occ")?.text).toBe("Hello");
  store.apply({ session: "organizer", op: "append_text", rowId: "occ", delta: "Hello", sourceSeq: "20", sourceEventId: "content" });
  store.apply({ session: "organizer", op: "append_text", rowId: "occ", delta: "!", sourceSeq: "21", sourceEventId: "new" });
  expect(store.getSnapshot("organizer").rows.get("occ")?.text).toBe("Hello!");
});

describe.each(["text", "reasoning", "tool arguments"] as const)("restoring unfinished %s", (kind) => {
  it.each(["while reading", "after reading"])("paints cached content when START arrives %s", (order) => {
    const store = new NexusSessionStreamStore();
    const isTool = kind === "tool arguments";
    const id = "occ";
    const row = { id, occurrenceId: id, messageId: isTool ? null : "m", sourceSeq: "1",
      role: isTool ? "tool" : "agent", channel: kind === "reasoning" ? "reasoning" as const : null,
      when: 1, text: "", tool: isTool ? { id: "run", name: "run", args: "", result: "", status: "running" } : null };
    const cached = isTool ? { ...row, tool: { ...row.tool!, args: "start" } } : { ...row, text: "start" };
    const startRevision = store.getSnapshot("organizer").revision;
    const replayStart = () => store.apply({ session: "organizer", op: "upsert", row, sourceEventId: "start", sourceSeq: "1" });
    const content = () => {
      const held = store.getSnapshot("organizer").rows.get(id);
      return isTool ? held?.tool?.args : held?.text;
    };
    if (order === "while reading") replayStart();
    store.seed("organizer", [cached], true, startRevision);
    if (order === "after reading") replayStart();
    expect(content()).toBe("start");
    const op = isTool ? "append_tool_args" as const : "append_text" as const;
    store.apply({ session: "organizer", op, rowId: id, delta: "start", sourceEventId: "replayed-content", sourceSeq: 1 });
    expect(content()).toBe("start");
    store.apply({ session: "organizer", op, rowId: id, delta: "+", sourceEventId: "next-content", sourceSeq: 2 });
    expect(content()).toBe("start+");
  });
});

describe("evictTranscriptCache", () => {
  it("drops rows, canonicalContent, canonicalRows, and session entry when idle with no control state", () => {
    const store = new NexusSessionStreamStore();
    store.seed(
      "lane-a",
      [
        { id: "r1", role: "agent", when: 1, text: "hello" },
        { id: "r2", role: "operator", when: 2, text: "world" },
      ],
      false,
      undefined,
      {
        hasBefore: true,
        beforeCursor: { rowId: "r1", seq: 1 },
        canonicalRowIds: ["r1", "r2"],
        canonicalContent: [
          { id: "r1", role: "agent", when: 1, text: "hello" },
          { id: "r2", role: "operator", when: 2, text: "world" },
        ],
      },
    );
    expect(store.getSnapshot("lane-a").rows.size).toBe(2);
    expect(store.evictTranscriptCache("lane-a")).toBe(true);
    expect(store.getSnapshot("lane-a").rows.size).toBe(0);
    expect(store.getSnapshot("lane-a").hasBefore).toBe(false);
    expect(store.getSnapshot("lane-a").beforeCursor).toBeNull();
    // Second eviction is a no-op.
    expect(store.evictTranscriptCache("lane-a")).toBe(false);
  });

  it("preserves queue control state and dismissals while evicting transcript rows", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("lane-b", "s_b");
    store.seed(
      "lane-b",
      [{ id: "r1", role: "agent", when: 1, text: "heavy transcript" }],
      false,
      undefined,
      {
        hasBefore: true,
        beforeCursor: { rowId: "r1", seq: 1 },
        canonicalRowIds: ["r1"],
        canonicalContent: [{ id: "r1", role: "agent", when: 1, text: "heavy transcript" }],
      },
    );
    store.apply({
      session: "lane-b",
      runtimeSessionId: "s_b",
      op: "queue_snapshot",
      queueSequence: 1,
      queueRevision: 1,
      correlationCurrent: true,
      commands: [
        {
          commandId: "cmd-1",
          clientMessageId: "cm-1",
          sessionId: "s_b",
          text: "pending work",
          state: "queued",
          sequence: 1,
          revision: 1,
          createdAt: 1,
          correlationOwned: true,
        },
      ],
    });
    expect(store.getSnapshot("lane-b").rows.size).toBe(1);
    expect(store.getSnapshot("lane-b").queueCommands.size).toBe(1);

    expect(store.evictTranscriptCache("lane-b")).toBe(true);
    const after = store.getSnapshot("lane-b");
    expect(after.rows.size).toBe(0);
    expect(after.hasBefore).toBe(false);
    expect(after.beforeCursor).toBeNull();
    expect(after.runtimeSessionId).toBe("s_b");
    expect(after.queueCommands.size).toBe(1);
    expect(after.queueCommands.get("cmd-1")?.text).toBe("pending work");
  });

  it("deletes idle lane session map entry with default empty compaction, while preserving active or completed compaction", () => {
    const store = new NexusSessionStreamStore();
    const sessionsMap = (store as unknown as { sessions: Map<string, unknown> }).sessions;

    // (a) Idle closed lane with default initialized compaction { active: null, lastCompleted: null }
    store.bindRuntimeSession("lane-idle", "s_idle");
    store.seed(
      "lane-idle",
      [{ id: "r1", role: "agent", when: 1, text: "idle transcript" }],
      false,
    );
    expect(store.getSnapshot("lane-idle").compaction).toEqual({
      active: null,
      lastCompleted: null,
    });
    expect(sessionsMap.has("lane-idle")).toBe(true);

    expect(store.evictTranscriptCache("lane-idle")).toBe(true);
    expect(sessionsMap.has("lane-idle")).toBe(false);
    expect(store.getSnapshot("lane-idle").revision).toBe(0);
    expect(store.getSnapshot("lane-idle").rows.size).toBe(0);
    expect(store.evictTranscriptCache("lane-idle")).toBe(false);

    // (b1) Closed lane with an active compaction preserves compaction state while clearing transcript rows
    store.seed(
      "lane-active-compaction",
      [{ id: "r1", role: "agent", when: 1, text: "compacting transcript" }],
      false,
    );
    store.apply({
      session: "lane-active-compaction",
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "op-active", phase: "started", source: "native" },
    });
    expect(store.evictTranscriptCache("lane-active-compaction")).toBe(true);
    expect(sessionsMap.has("lane-active-compaction")).toBe(true);
    const activeAfter = store.getSnapshot("lane-active-compaction");
    expect(activeAfter.rows.size).toBe(0);
    expect(activeAfter.compaction.active?.operationId).toBe("op-active");
    expect(activeAfter.compaction.lastCompleted).toBeNull();

    // (b2) Closed lane with a lastCompleted compaction preserves compaction state while clearing transcript rows
    store.seed(
      "lane-completed-compaction",
      [{ id: "r1", role: "agent", when: 1, text: "compacted transcript" }],
      false,
    );
    store.apply({
      session: "lane-completed-compaction",
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "op-done", phase: "started", source: "native" },
    });
    store.apply({
      session: "lane-completed-compaction",
      op: "compaction_state",
      state: "completed",
      compaction: { operationId: "op-done", phase: "ended", source: "native" },
    });
    expect(store.evictTranscriptCache("lane-completed-compaction")).toBe(true);
    expect(sessionsMap.has("lane-completed-compaction")).toBe(true);
    const completedAfter = store.getSnapshot("lane-completed-compaction");
    expect(completedAfter.rows.size).toBe(0);
    expect(completedAfter.compaction.active).toBeNull();
    expect(completedAfter.compaction.lastCompleted?.operationId).toBe("op-done");
  });
});

describe("nativeQueued receipt race and snapshot retention", () => {
  it("review: a receipt-only completion cannot erase a verified native hold", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    const held: NexusQueueCommand = {
      commandId: "cmd-1", clientMessageId: "client-1", sessionId: "s_organizer",
      text: "waiting in agy", state: "completed", nativeQueued: true,
      mode: "queue", createdAt: 1, sequence: 10, revision: 3, correlationOwned: true,
    };
    store.apply({ session: "organizer", runtimeSessionId: "s_organizer", op: "queue_transition",
      correlationCurrent: true, command: held });
    const receiptOnly: NexusQueueCommand = {
      commandId: held.commandId, clientMessageId: held.clientMessageId,
      sessionId: held.sessionId, text: held.text, state: "completed",
      createdAt: held.createdAt, sequence: 15, revision: 4, correlationOwned: true,
    };
    store.apply({ session: "organizer", runtimeSessionId: "s_organizer", op: "queue_transition",
      correlationCurrent: true, terminalReceiptOnly: true, command: receiptOnly });
    expect.soft(store.getSnapshot("organizer").queueCommands.get("cmd-1")?.nativeQueued).toBe(true);
    store.apply({ session: "organizer", runtimeSessionId: "s_organizer", op: "queue_snapshot",
      queueSequence: 16, queueRevision: 4, commands: [] });
    expect.soft(store.getSnapshot("organizer").queueCommands.get("cmd-1")?.nativeQueued).toBe(true);

    // Subsequent canonical same-clock (15, 4) queue_transition without nativeQueued clears it cleanly.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_transition",
      correlationCurrent: true,
      queueSequence: 15,
      queueRevision: 4,
      command: receiptOnly,
    });
    expect(store.getSnapshot("organizer").queueCommands.get("cmd-1")?.nativeQueued).toBeUndefined();

    // A terminalReceiptOnly transition with terminalReceiptProvesDelivered: true clears immediately.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_transition",
      correlationCurrent: true,
      command: { ...held, commandId: "cmd-2", clientMessageId: "client-2" },
    });
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_transition",
      correlationCurrent: true,
      terminalReceiptOnly: true,
      terminalReceiptProvesDelivered: true,
      command: {
        ...receiptOnly,
        commandId: "cmd-2",
        clientMessageId: "client-2",
      },
    });
    expect(store.getSnapshot("organizer").queueCommands.get("cmd-2")?.nativeQueued).toBeUndefined();
  });

  const receiptBase = {
    session: "organizer",
    runtimeSessionId: "s_organizer",
    op: "command_receipt" as const,
    commandKind: "harness.prompt",
    commandId: "cmd-1",
    clientId: "client-1",
    sessionId: "s_organizer",
    revision: 2,
    seq: 2,
    callerId: "s_human",
    callerKind: "local.human",
    callerName: "Operator",
    callerSessionId: "s_human",
  };

  it.each(["queue_transition", "queue_snapshot"] as const)(
    "restores nativeQueued: true when command_receipt races ahead of same-clock %s",
    (followOp) => {
      const store = new NexusSessionStreamStore();
      store.bindRuntimeSession("organizer", "s_organizer");
      admit(store, "organizer", "s_organizer", "cmd-1", "client-1");

      store.apply({
        ...receiptBase,
        state: "completed",
        result: { delivered: true },
      });
      expect(store.getSnapshot("organizer").queueCommands.get("cmd-1")).toMatchObject({
        state: "completed",
        sequence: 2,
        revision: 2,
      });
      expect(
        store.getSnapshot("organizer").queueCommands.get("cmd-1")?.nativeQueued,
      ).toBeUndefined();

      const nativeCompleted: NexusQueueCommand = {
        commandId: "cmd-1",
        clientMessageId: "client-1",
        sessionId: "s_organizer",
        text: "fixture admission",
        state: "completed",
        nativeQueued: true,
        mode: "queue",
        createdAt: 1,
        sequence: 2,
        revision: 2,
        correlationOwned: true,
      };
      store.apply({
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: followOp,
        correlationCurrent: true,
        queueSequence: 2,
        queueRevision: 2,
        ...(followOp === "queue_snapshot"
          ? { commands: [nativeCompleted] }
          : { command: nativeCompleted }),
      });

      expect(store.getSnapshot("organizer").queueCommands.get("cmd-1")).toMatchObject({
        state: "completed",
        nativeQueued: true,
        sequence: 2,
        revision: 2,
      });
    },
  );

  it("preserves nativeQueued on later completed receipt and clears it on failed receipt", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    store.applyBatch([
      {
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: "queue_transition",
        correlationCurrent: true,
        queueSequence: 2,
        queueRevision: 2,
        command: {
          commandId: "cmd-1",
          clientMessageId: "client-1",
          sessionId: "s_organizer",
          text: "waiting",
          state: "completed",
          nativeQueued: true,
          mode: "queue",
          createdAt: 1,
          sequence: 2,
          revision: 2,
          correlationOwned: true,
        },
      },
      {
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: "queue_transition",
        correlationCurrent: true,
        queueSequence: 3,
        queueRevision: 3,
        command: {
          commandId: "cmd-2",
          clientMessageId: "client-2",
          sessionId: "s_organizer",
          text: "will fail",
          state: "completed",
          nativeQueued: true,
          mode: "queue",
          createdAt: 2,
          sequence: 3,
          revision: 3,
          correlationOwned: true,
        },
      },
    ]);

    store.apply({
      ...receiptBase,
      state: "completed",
      result: { delivered: true },
    });
    expect(store.getSnapshot("organizer").queueCommands.get("cmd-1")?.nativeQueued).toBe(
      true,
    );

    store.apply({
      ...receiptBase,
      commandId: "cmd-2",
      clientId: "client-2",
      state: "failed",
      seq: 4,
      revision: 4,
      error: { code: -32001, message: "failed late" },
    });
    const failed = store.getSnapshot("organizer").queueCommands.get("cmd-2");
    expect(failed?.state).toBe("failed");
    expect(failed?.nativeQueued).toBeUndefined();
  });

  it.each([
    { sequence: 3, revision: 3 },
    { sequence: 2, revision: 3 },
  ])(
    "clears nativeQueued immediately when a newer queue_transition ($sequence/$revision) omits nativeQueued",
    ({ sequence, revision }) => {
      const store = new NexusSessionStreamStore();
      store.bindRuntimeSession("organizer", "s_organizer");
      store.apply({
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: "queue_transition",
        correlationCurrent: true,
        queueSequence: 2,
        queueRevision: 2,
        command: {
          commandId: "cmd-1",
          clientMessageId: "client-1",
          sessionId: "s_organizer",
          text: "waiting",
          state: "completed",
          nativeQueued: true,
          mode: "queue",
          createdAt: 1,
          sequence: 2,
          revision: 2,
          correlationOwned: true,
        },
      });

      store.apply({
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: "queue_transition",
        correlationCurrent: true,
        queueSequence: sequence,
        queueRevision: revision,
        command: {
          commandId: "cmd-1",
          clientMessageId: "client-1",
          sessionId: "s_organizer",
          text: "waiting",
          state: "completed",
          mode: "queue",
          createdAt: 1,
          sequence,
          revision,
          correlationOwned: true,
        },
      });

      const updated = store.getSnapshot("organizer").queueCommands.get("cmd-1");
      expect(updated?.state).toBe("completed");
      expect(updated?.nativeQueued).toBeUndefined();
    },
  );

  it("retains omitted completed+nativeQueued rows across queue_snapshot until user_input, dismissal, or explicit superseding command", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    const cmd1: NexusQueueCommand = {
      commandId: "cmd-1",
      clientMessageId: "client-1",
      sessionId: "s_organizer",
      text: "first queued",
      state: "completed",
      nativeQueued: true,
      mode: "queue",
      createdAt: 1,
      sequence: 2,
      revision: 2,
      correlationOwned: true,
    };
    const cmd2: NexusQueueCommand = {
      commandId: "cmd-2",
      clientMessageId: "client-2",
      sessionId: "s_organizer",
      text: "second queued",
      state: "completed",
      nativeQueued: true,
      mode: "queue",
      createdAt: 2,
      sequence: 3,
      revision: 3,
      correlationOwned: true,
    };
    const cmd3: NexusQueueCommand = {
      commandId: "cmd-3",
      clientMessageId: "client-3",
      sessionId: "s_organizer",
      text: "third queued",
      state: "completed",
      nativeQueued: true,
      mode: "queue",
      createdAt: 3,
      sequence: 4,
      revision: 4,
      correlationOwned: true,
    };

    store.applyBatch([
      { session: "organizer", runtimeSessionId: "s_organizer", op: "queue_transition", correlationCurrent: true, command: cmd1 },
      { session: "organizer", runtimeSessionId: "s_organizer", op: "queue_transition", correlationCurrent: true, command: cmd2 },
      { session: "organizer", runtimeSessionId: "s_organizer", op: "queue_transition", correlationCurrent: true, command: cmd3 },
    ]);

    // Omitting snapshot retains all three completed+nativeQueued commands while unconfirmed.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueSequence: 5,
      queueRevision: 5,
      commands: [],
    });
    expect([...store.getSnapshot("organizer").queueCommands.keys()]).toEqual([
      "cmd-1",
      "cmd-2",
      "cmd-3",
    ]);

    // 1) Matching user_input populates nativeSubmissions -> next omitting snapshot retires cmd-1.
    store.apply({
      session: "organizer",
      op: "upsert",
      row: {
        id: "client-1",
        messageId: "client-1",
        role: "operator",
        when: 10,
        text: "first queued",
      },
    });
    expect(store.getSnapshot("organizer").nativeSubmissions.get("client-1")).toEqual({
      commandId: "cmd-1",
      text: "first queued",
    });

    // 2) Dismissing cmd-2 -> next omitting snapshot stops retaining cmd-2.
    store.dismissQueueCommand("organizer", "cmd-2");

    // 3) Explicitly returning cmd-3 without nativeQueued at a newer revision supersedes cmd-3.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueSequence: 6,
      queueRevision: 6,
      commands: [
        {
          ...cmd3,
          nativeQueued: undefined,
          sequence: 4,
          revision: 5,
        },
      ],
    });

    const finalState = store.getSnapshot("organizer");
    expect(finalState.queueCommands.has("cmd-1")).toBe(false);
    expect(finalState.queueCommands.has("cmd-2")).toBe(false);
    expect(finalState.queueCommands.get("cmd-3")?.nativeQueued).toBeUndefined();
  });

  it.each([
    { delivered: true, followOp: "queue_transition" as const },
    { delivered: false, followOp: "queue_transition" as const },
    { delivered: false, followOp: "queue_snapshot" as const },
  ])(
    "closes nativeQueued when a newer completed receipt (delivered=$delivered) races ahead of closing $followOp",
    ({ delivered, followOp }) => {
      const store = new NexusSessionStreamStore();
      store.bindRuntimeSession("organizer", "s_organizer");
      store.apply({
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: "queue_transition",
        correlationCurrent: true,
        queueSequence: 10,
        queueRevision: 3,
        command: {
          commandId: "cmd-1",
          clientMessageId: "client-1",
          sessionId: "s_organizer",
          text: "waiting in agy",
          state: "completed",
          nativeQueued: true,
          mode: "queue",
          createdAt: 1,
          sequence: 10,
          revision: 3,
          correlationOwned: true,
        },
      });
      expect(store.getSnapshot("organizer").queueCommands.get("cmd-1")?.nativeQueued).toBe(
        true,
      );

      store.apply({
        ...receiptBase,
        state: "completed",
        seq: 15,
        revision: 4,
        result: { delivered },
      });

      if (delivered) {
        expect(
          store.getSnapshot("organizer").queueCommands.get("cmd-1")?.nativeQueued,
        ).toBeUndefined();
      } else {
        expect(
          store.getSnapshot("organizer").queueCommands.get("cmd-1")?.nativeQueued,
        ).toBe(true);
      }

      const closingCommand: NexusQueueCommand = {
        commandId: "cmd-1",
        clientMessageId: "client-1",
        sessionId: "s_organizer",
        text: "waiting in agy",
        state: "completed",
        mode: "queue",
        createdAt: 1,
        sequence: 15,
        revision: 4,
        correlationOwned: true,
      };
      store.apply({
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: followOp,
        correlationCurrent: true,
        queueSequence: 15,
        queueRevision: 4,
        ...(followOp === "queue_snapshot"
          ? { commands: [closingCommand] }
          : { command: closingCommand }),
      });

      const finalCommand = store.getSnapshot("organizer").queueCommands.get("cmd-1");
      expect(finalCommand).toMatchObject({
        state: "completed",
        sequence: 15,
        revision: 4,
      });
      expect(finalCommand?.nativeQueued).toBeUndefined();
    },
  );
});

describe("fast Stop turnActive settlement", () => {
  it("clears turnActive immediately on verifiedIdle queue_snapshot while ignoring stale revision, foreign sessionId, and receipt-only completion", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");

    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      turnActive: true,
      observation: {
        sessionId: "s_organizer",
        state: "nativeOpen",
        owner: "A",
        revision: 5,
        steerCapability: "interrupt_and_send",
      },
    } as any);
    expect(store.getSnapshot("organizer").turnActive).toBe(true);

    // Completed harness.interrupt command_receipt alone never clears turnActive.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "command_receipt",
      commandKind: "harness.interrupt",
      commandId: "cmd-int-1",
      clientId: "int-1",
      sessionId: "s_organizer",
      state: "completed",
      revision: 6,
      seq: 10,
      callerId: "s_human",
      callerKind: "local.human",
    });
    expect(store.getSnapshot("organizer").turnActive).toBe(true);

    // Stale revision cannot clear turnActive.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      turnActive: false,
      observation: {
        sessionId: "s_organizer",
        state: "verifiedIdle",
        owner: "A",
        revision: 5,
        steerCapability: "none",
      },
    } as any);
    expect(store.getSnapshot("organizer").turnActive).toBe(true);

    // Foreign sessionId observation cannot clear turnActive.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      turnActive: false,
      observation: {
        sessionId: "s_foreign",
        state: "verifiedIdle",
        owner: "A",
        revision: 6,
        steerCapability: "none",
      },
    } as any);
    expect(store.getSnapshot("organizer").turnActive).toBe(true);

    // Matching verifiedIdle with revision prev + 1 clears turnActive immediately.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      turnActive: false,
      observation: {
        sessionId: "s_organizer",
        state: "verifiedIdle",
        owner: "A",
        revision: 6,
        steerCapability: "none",
      },
    } as any);
    expect(store.getSnapshot("organizer").turnActive).toBe(false);
  });

  it("upgrades an unknown generic tool row in place to shell/done when upsert arrives with the same occurrenceId and newer sourceSeq", () => {
    const store = new NexusSessionStreamStore();
    const occurrenceId = "nexus-occurrence:v1:exec-1807d5b1";
    store.seed(
      "organizer",
      [
        {
          id: occurrenceId,
          occurrenceId,
          role: "tool",
          when: 123,
          text: "",
          sourceSeq: "10",
          settled: true,
          tool: {
            id: "exec-1807d5b1",
            name: "tool",
            status: "unknown",
            args: '{"command":"ls"}',
            result: "",
          },
        },
      ],
      false,
    );

    store.apply({
      session: "organizer",
      op: "upsert",
      sourceSeq: "20",
      row: {
        id: occurrenceId,
        occurrenceId,
        role: "tool",
        when: 123,
        text: "",
        sourceSeq: "20",
        tool: {
          id: "exec-1807d5b1",
          name: "tool",
          status: "running",
          args: '{"command":"ls"}',
          result: "",
        },
      },
    });
    expect(store.getSnapshot("organizer").rows.get(occurrenceId)?.tool).toMatchObject({
      name: "tool",
      status: "running",
    });

    store.apply({
      session: "organizer",
      op: "upsert",
      sourceSeq: "21",
      row: {
        id: occurrenceId,
        occurrenceId,
        role: "tool",
        when: 123,
        text: "",
        sourceSeq: "21",
        tool: {
          id: "exec-1807d5b1",
          name: "shell",
          status: "done",
          args: '{"command":"ls"}',
          result: "egregore-nexus",
        },
      },
    });

    const snap = store.getSnapshot("organizer");
    expect(snap.rows.size).toBe(1);
    expect(snap.rows.get(occurrenceId)?.tool).toEqual({
      id: "exec-1807d5b1",
      name: "shell",
      status: "done",
      args: '{"command":"ls"}',
      result: "egregore-nexus",
    });
  });

  it("merges split cross-page PACT tool continuation with original Turn 1 row on prependPage and remount", () => {
    const store = new NexusSessionStreamStore();
    const occA = "nexus-occurrence:v1:cross-page-tool-a";
    const page1Row = {
      id: `${occA}:cont:boot-A:14`,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "14",
      sourceSeq: "14",
      role: "tool" as const,
      when: 2000,
      text: "",
      tool: {
        id: "call-paged",
        name: "tool",
        status: "done" as const,
        args: "{}",
        result: "paged-done",
      },
    };
    const page2Row = {
      id: occA,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "10",
      sourceSeq: "11",
      role: "tool" as const,
      when: 1000,
      text: "",
      tool: {
        id: "call-paged",
        name: "Edit",
        status: "unknown" as const,
        args: '{"file_path":"/work/paged.py"}',
        result: "",
      },
    };

    const page1Meta = {
      hasBefore: true,
      hasAfter: false,
      beforeCursor: { rowId: "node:turn-2", seq: 1 },
      afterCursor: { rowId: "node:turn-2", seq: 1 },
      headRootId: "pact-root-1",
      headRevision: 2,
      canonicalRowIds: [occA],
      canonicalContent: [page1Row],
    };
    const page2Meta = {
      hasBefore: false,
      hasAfter: true,
      beforeCursor: null,
      afterCursor: { rowId: "node:turn-1", seq: 0 },
      headRootId: "pact-root-1",
      headRevision: 2,
      canonicalRowIds: [occA],
      canonicalContent: [page2Row],
    };

    // Page 1 returns ONLY the latest continuation; then Page 2 returns Turn 1 via beforeCursor.
    store.seed("organizer", [page1Row], false, 0, page1Meta, true);
    expect(store.prependPage("organizer", [page2Row], page2Meta)).toBe(true);

    const afterPrepend = store.getSnapshot("organizer");
    expect(afterPrepend.rows.size).toBe(1);
    expect(afterPrepend.hasBefore).toBe(false);
    expect(afterPrepend.rows.get(occA)).toMatchObject({
      id: occA,
      occurrenceId: occA,
      when: 1000,
      tool: {
        id: "call-paged",
        name: "Edit",
        status: "done",
        args: '{"file_path":"/work/paged.py"}',
        result: "paged-done",
      },
    });

    // Remount / background Page 1 re-seed preserves Turn 1's original args/name/when and Turn 2's result.
    store.seed("organizer", [page1Row], false, afterPrepend.revision, page1Meta, false);
    const afterRemountSeed = store.getSnapshot("organizer");
    expect(afterRemountSeed.rows.size).toBe(1);
    expect(afterRemountSeed.rows.get(occA)).toMatchObject({
      id: occA,
      occurrenceId: occA,
      when: 1000,
      tool: {
        id: "call-paged",
        name: "Edit",
        status: "done",
        args: '{"file_path":"/work/paged.py"}',
        result: "paged-done",
      },
    });
  });

  it("applies toolResultMode and toolArgsMode across prependPage and remains idempotent on re-seed", () => {
    const store = new NexusSessionStreamStore();
    const occAppend = "nexus-occurrence:v1:cross-page-append";
    const occClear = "nexus-occurrence:v1:cross-page-clear";
    const occReplaceArgs = "nexus-occurrence:v1:cross-page-replace-args";

    const page1Rows = [
      {
        id: `${occAppend}:cont:boot-A:16`,
        occurrenceId: occAppend,
        messageId: null,
        streamEventId: "16",
        sourceSeq: "16",
        role: "tool" as const,
        when: 1000,
        text: "",
        toolArgsMode: "none" as const,
        toolResultMode: "append" as const,
        tool: {
          id: "call-append",
          name: "Bash",
          status: "done" as const,
          args: "{}",
          result: "suffix",
        },
      },
      {
        id: `${occClear}:cont:boot-A:22`,
        occurrenceId: occClear,
        messageId: null,
        streamEventId: "22",
        sourceSeq: "22",
        role: "tool" as const,
        when: 1004,
        text: "",
        toolArgsMode: "none" as const,
        toolResultMode: "replace" as const,
        tool: {
          id: "call-clear",
          name: "Bash",
          status: "done" as const,
          args: "{}",
          result: "",
        },
      },
      {
        id: `${occReplaceArgs}:cont:boot-A:33`,
        occurrenceId: occReplaceArgs,
        messageId: null,
        streamEventId: "33",
        sourceSeq: "33",
        role: "tool" as const,
        when: 1006,
        text: "",
        toolArgsMode: "replace" as const,
        toolResultMode: "replace" as const,
        tool: {
          id: "call-args",
          name: "Edit",
          status: "done" as const,
          args: '{"replaced": true}',
          result: "done-args",
        },
      },
    ];
    const page2Rows = [
      {
        id: occAppend,
        occurrenceId: occAppend,
        messageId: null,
        streamEventId: "10",
        sourceSeq: "12",
        role: "tool" as const,
        when: 1000,
        text: "",
        tool: {
          id: "call-append",
          name: "Bash",
          status: "unknown" as const,
          args: '{"cmd":"echo"}',
          result: "prefix",
        },
      },
      {
        id: occClear,
        occurrenceId: occClear,
        messageId: null,
        streamEventId: "20",
        sourceSeq: "21",
        role: "tool" as const,
        when: 1004,
        text: "",
        tool: {
          id: "call-clear",
          name: "Bash",
          status: "unknown" as const,
          args: '{"cmd":"clear"}',
          result: "prefix",
        },
      },
      {
        id: occReplaceArgs,
        occurrenceId: occReplaceArgs,
        messageId: null,
        streamEventId: "30",
        sourceSeq: "31",
        role: "tool" as const,
        when: 1006,
        text: "",
        tool: {
          id: "call-args",
          name: "Edit",
          status: "unknown" as const,
          args: '{"old": 1}',
          result: "",
        },
      },
    ];

    const page1Meta = {
      hasBefore: true,
      hasAfter: false,
      beforeCursor: { rowId: "node:turn-2", seq: 1 },
      afterCursor: { rowId: "node:turn-2", seq: 1 },
      headRootId: "pact-root-ops",
      headRevision: 2,
      canonicalRowIds: [occAppend, occClear, occReplaceArgs],
      canonicalContent: page1Rows,
    };
    const page2Meta = {
      hasBefore: false,
      hasAfter: true,
      beforeCursor: null,
      afterCursor: { rowId: "node:turn-1", seq: 0 },
      headRootId: "pact-root-ops",
      headRevision: 2,
      canonicalRowIds: [occAppend, occClear, occReplaceArgs],
      canonicalContent: page2Rows,
    };

    store.seed("organizer", page1Rows, false, 0, page1Meta, true);
    expect(store.prependPage("organizer", page2Rows, page2Meta)).toBe(true);

    const afterPrepend = store.getSnapshot("organizer");
    expect(afterPrepend.rows.get(occAppend)?.tool).toEqual({
      id: "call-append",
      name: "Bash",
      status: "done",
      args: '{"cmd":"echo"}',
      result: "prefixsuffix",
    });
    expect(afterPrepend.rows.get(occClear)?.tool).toEqual({
      id: "call-clear",
      name: "Bash",
      status: "done",
      args: '{"cmd":"clear"}',
      result: "",
    });
    expect(afterPrepend.rows.get(occReplaceArgs)?.tool).toEqual({
      id: "call-args",
      name: "Edit",
      status: "done",
      args: '{"replaced": true}',
      result: "done-args",
    });

    // Re-seeding Page 1 must NOT double-append "suffix" onto "prefixsuffix".
    store.seed("organizer", page1Rows, false, afterPrepend.revision, page1Meta, false);
    const afterReseed = store.getSnapshot("organizer");
    expect(afterReseed.rows.get(occAppend)?.tool?.result).toBe("prefixsuffix");
    expect(afterReseed.rows.get(occClear)?.tool?.result).toBe("");
    expect(afterReseed.rows.get(occReplaceArgs)?.tool?.args).toBe('{"replaced": true}');
  });

  it("keeps identical continuation-only re-seed idempotent before fetching origin", () => {
    const store = new NexusSessionStreamStore();
    const occA = "nexus-occurrence:v1:cont-only-reseed";
    const c14Row = {
      id: `${occA}:cont:boot-A:14`,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "14",
      sourceSeq: "14",
      role: "tool" as const,
      when: 2000,
      text: "",
      toolArgsMode: "none" as const,
      toolResultMode: "append" as const,
      tool: {
        id: "call-c14",
        name: "Bash",
        status: "running" as const,
        args: "{}",
        result: "suffix",
      },
    };
    const meta = {
      hasBefore: true,
      hasAfter: false,
      beforeCursor: { rowId: "node:turn-2", seq: 1 },
      afterCursor: { rowId: "node:turn-2", seq: 1 },
      headRootId: "pact-root-cont-only",
      headRevision: 2,
      canonicalRowIds: [occA],
      canonicalContent: [c14Row],
    };

    store.seed("organizer", [c14Row], false, 0, meta, true);
    const first = store.getSnapshot("organizer");
    expect(first.rows.get(occA)?.tool?.result).toBe("suffix");

    // Refresh exact same continuation-only Page 1 BEFORE fetching Turn 1 origin.
    store.seed("organizer", [c14Row], false, first.revision, meta, false);
    const second = store.getSnapshot("organizer");
    expect(second.rows.get(occA)?.id).toBe(`${occA}:cont:boot-A:14`);
    expect(second.rows.get(occA)?.tool?.result).toBe("suffix");
  });

  it("merges overlapping continuation records across pages before origin with exactly-once bytes and bounded provenance", () => {
    const store = new NexusSessionStreamStore();
    const occA = "nexus-occurrence:v1:multi-cont-overlap";
    const c14Row = {
      id: `${occA}:cont:boot-A:14`,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "14",
      sourceSeq: "14",
      role: "tool" as const,
      when: 2000,
      text: "",
      toolArgsMode: "none" as const,
      toolResultMode: "append" as const,
      tool: {
        id: "call-multi",
        name: "Bash",
        status: "running" as const,
        args: "{}",
        result: "-mid",
      },
    };
    const c15Row = {
      id: `${occA}:cont:boot-A:15`,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "15",
      sourceSeq: "15",
      role: "tool" as const,
      when: 3000,
      text: "",
      toolArgsMode: "none" as const,
      toolResultMode: "append" as const,
      tool: {
        id: "call-multi",
        name: "Bash",
        status: "done" as const,
        args: "{}",
        result: "-end",
      },
    };
    const originRow = {
      id: occA,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "10",
      sourceSeq: "12",
      role: "tool" as const,
      when: 1000,
      text: "",
      tool: {
        id: "call-multi",
        name: "Bash",
        status: "unknown" as const,
        args: '{"cmd":"echo"}',
        result: "prefix",
      },
    };

    const page1Meta = {
      hasBefore: true,
      hasAfter: false,
      beforeCursor: { rowId: "node:turn-3", seq: 2 },
      afterCursor: { rowId: "node:turn-3", seq: 2 },
      headRootId: "pact-root-multi",
      headRevision: 3,
      canonicalRowIds: [occA],
      canonicalContent: [c15Row],
    };
    const page2OverlapMeta = {
      hasBefore: true,
      hasAfter: true,
      beforeCursor: { rowId: "node:turn-2", seq: 1 },
      afterCursor: { rowId: "node:turn-3", seq: 2 },
      headRootId: "pact-root-multi",
      headRevision: 3,
      canonicalRowIds: [occA],
      canonicalContent: [c14Row, c15Row],
    };
    const page3OriginMeta = {
      hasBefore: false,
      hasAfter: true,
      beforeCursor: null,
      afterCursor: { rowId: "node:turn-1", seq: 0 },
      headRootId: "pact-root-multi",
      headRevision: 3,
      canonicalRowIds: [occA],
      canonicalContent: [originRow],
    };

    // Seed Page 1 (C15), refresh Page 1 (C15), prepend overlapping Page 2 (C14 + C15).
    store.seed("organizer", [c15Row], false, 0, page1Meta, true);
    store.seed("organizer", [c15Row], false, store.getSnapshot("organizer").revision, page1Meta, false);
    expect(store.prependPage("organizer", [c14Row, c15Row], page2OverlapMeta)).toBe(true);

    const beforeOrigin = store.getSnapshot("organizer").rows.get(occA);
    expect(beforeOrigin?.id).toBe(`${occA}:cont:boot-A:15`);
    expect(beforeOrigin?.tool?.result).toBe("-mid-end");
    expect(beforeOrigin?.mergedContinuationIds).toEqual([
      `${occA}:cont:boot-A:14`,
      `${occA}:cont:boot-A:15`,
    ]);

    // Re-seeding C15 or [C14, C15] before origin stays idempotent.
    store.seed("organizer", [c15Row], false, store.getSnapshot("organizer").revision, page1Meta, false);
    store.seed("organizer", [c14Row, c15Row], false, store.getSnapshot("organizer").revision, page2OverlapMeta, false);
    expect(store.getSnapshot("organizer").rows.get(occA)?.tool?.result).toBe("-mid-end");

    // Prepend Page 3 (origin "prefix") -> "prefix-mid-end", id=occA.
    expect(store.prependPage("organizer", [originRow], page3OriginMeta)).toBe(true);
    const afterOrigin = store.getSnapshot("organizer").rows.get(occA);
    expect(afterOrigin?.id).toBe(occA);
    expect(afterOrigin?.tool).toEqual({
      id: "call-multi",
      name: "Bash",
      status: "done",
      args: '{"cmd":"echo"}',
      result: "prefix-mid-end",
    });

    // Re-seeding C14 or C15 after origin stays idempotent.
    store.seed("organizer", [c14Row, c15Row], false, store.getSnapshot("organizer").revision, page2OverlapMeta, false);
    expect(store.getSnapshot("organizer").rows.get(occA)?.tool?.result).toBe("prefix-mid-end");

    // Provenance list keeps all 70 entries under the 512 cap, and compacts cleanly at 64 and >512.
    let acc70: NexusStreamRow = {
      ...c14Row,
      id: `${occA}:cont:boot-A:1`,
      sourceSeq: "1",
      tool: { ...c14Row.tool, result: "1" },
    };
    let acc64: NexusStreamRow = acc70;
    for (let seq = 2; seq <= 70; seq += 1) {
      const nextRow: NexusStreamRow = {
        ...c14Row,
        id: `${occA}:cont:boot-A:${seq}`,
        sourceSeq: String(seq),
        tool: { ...c14Row.tool, result: `+${seq}` },
      };
      acc70 = mergeToolOccurrenceRows(acc70, nextRow);
      acc64 = mergeToolOccurrenceRows(acc64, nextRow, 64);
    }
    expect(acc70.mergedContinuationIds?.length).toBe(70);
    expect(acc70.mergedContinuationIds?.[0]).toBe(`${occA}:cont:boot-A:1`);
    expect(acc70.mergedContinuationIds?.[69]).toBe(`${occA}:cont:boot-A:70`);
    expect(acc70.continuationRecords?.length).toBe(70);
    expect(acc64.mergedContinuationIds?.length).toBe(64);
    expect(acc64.mergedContinuationIds?.[0]).toBe(`${occA}:cont:boot-A:7`);
    expect(acc64.mergedContinuationIds?.[63]).toBe(`${occA}:cont:boot-A:70`);
    expect(acc64.continuationRecords?.length).toBe(64);
  });

  it("folds per-record continuation set-union across partial overlaps, re-seeds in both directions, and origin re-folds", () => {
    const occA = "nexus-occurrence:v1:set-union-fold";
    const c14Row: NexusStreamRow = {
      id: `${occA}:cont:boot-A:14`,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "14",
      sourceSeq: "14",
      role: "tool",
      when: 2000,
      text: "",
      toolArgsMode: "append",
      toolResultMode: "append",
      tool: {
        id: "call-union",
        name: "Bash",
        status: "running",
        args: ',"mid":1',
        result: "-mid",
      },
    };
    const c15Row: NexusStreamRow = {
      id: `${occA}:cont:boot-A:15`,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "15",
      sourceSeq: "15",
      role: "tool",
      when: 3000,
      text: "",
      toolArgsMode: "append",
      toolResultMode: "append",
      tool: {
        id: "call-union",
        name: "Bash",
        status: "running",
        args: ',"end":2',
        result: "-end",
      },
    };
    const c16Row: NexusStreamRow = {
      id: `${occA}:cont:boot-A:16`,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "16",
      sourceSeq: "16",
      role: "tool",
      when: 4000,
      text: "",
      toolArgsMode: "replace",
      toolResultMode: "append",
      tool: {
        id: "call-union",
        name: "Bash",
        status: "done",
        args: '{"replaced":true}',
        result: "-tail",
      },
    };
    const originRow: NexusStreamRow = {
      id: occA,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "10",
      sourceSeq: "12",
      role: "tool",
      when: 1000,
      text: "",
      tool: {
        id: "call-union",
        name: "Bash",
        status: "unknown",
        args: '{"start":0',
        result: "prefix",
      },
    };

    const agg1415 = mergeToolOccurrenceRows(c14Row, c15Row);
    expect(agg1415.id).toBe(`${occA}:cont:boot-A:15`);
    expect(agg1415.tool?.result).toBe("-mid-end");
    expect(agg1415.tool?.args).toBe(',"mid":1,"end":2');

    // Direction 1: Seed singleton C15, then re-seed same ledger with aggregate {C14, C15} (rep ID C15).
    const store1 = new NexusSessionStreamStore();
    const meta15 = {
      hasBefore: true,
      hasAfter: false,
      beforeCursor: { rowId: "node:turn-3", seq: 2 },
      afterCursor: { rowId: "node:turn-3", seq: 2 },
      headRootId: "pact-root-union",
      headRevision: 3,
      canonicalRowIds: [occA],
      canonicalContent: [c15Row],
    };
    const meta1415 = {
      ...meta15,
      canonicalContent: [agg1415],
    };
    store1.seed("organizer", [c15Row], false, 0, meta15, true);
    store1.seed("organizer", [agg1415], false, store1.getSnapshot("organizer").revision, meta1415, false);
    const dir1Row = store1.getSnapshot("organizer").rows.get(occA);
    expect(dir1Row?.id).toBe(`${occA}:cont:boot-A:15`);
    expect(dir1Row?.tool?.result).toBe("-mid-end");
    expect(dir1Row?.tool?.args).toBe(',"mid":1,"end":2');

    // Direction 2: Seed aggregate {C14, C15}, then re-seed with singleton C15 (no double-append).
    const store2 = new NexusSessionStreamStore();
    store2.seed("organizer", [agg1415], false, 0, meta1415, true);
    store2.seed("organizer", [c15Row], false, store2.getSnapshot("organizer").revision, meta15, false);
    const dir2Row = store2.getSnapshot("organizer").rows.get(occA);
    expect(dir2Row?.id).toBe(`${occA}:cont:boot-A:15`);
    expect(dir2Row?.tool?.result).toBe("-mid-end");
    expect(dir2Row?.tool?.args).toBe(',"mid":1,"end":2');

    // Partial overlap in BOTH directions (including mixed append/replace ops): {C14,C15} <-> {C15,C16}.
    const agg1516 = mergeToolOccurrenceRows(c15Row, c16Row);
    const unionAB = mergeToolOccurrenceRows(agg1415, agg1516);
    const unionBA = mergeToolOccurrenceRows(agg1516, agg1415);
    for (const u of [unionAB, unionBA]) {
      expect(u.id).toBe(`${occA}:cont:boot-A:16`);
      expect(u.tool?.result).toBe("-mid-end-tail");
      expect(u.tool?.args).toBe('{"replaced":true}');
      expect(u.toolArgsMode).toBe("replace");
      expect(u.toolResultMode).toBe("append");
      expect(u.mergedContinuationIds).toEqual([
        `${occA}:cont:boot-A:14`,
        `${occA}:cont:boot-A:15`,
        `${occA}:cont:boot-A:16`,
      ]);
    }

    // Held refresh/seed in both directions with {C15, C16} (seq 16) <-> {C14, C15} (seq 15), then prepend origin.
    const meta1516 = { ...meta15, canonicalContent: [agg1516] };
    store1.seed("organizer", [agg1516], false, store1.getSnapshot("organizer").revision, meta1516, false);
    expect(store1.getSnapshot("organizer").rows.get(occA)?.tool?.result).toBe("-mid-end-tail");
    const storeReverse = new NexusSessionStreamStore();
    storeReverse.seed("organizer", [agg1516], false, 0, meta1516, true);
    storeReverse.seed("organizer", [agg1415], false, storeReverse.getSnapshot("organizer").revision, meta1415, false);
    expect(storeReverse.getSnapshot("organizer").rows.get(occA)?.tool?.result).toBe("-mid-end-tail");
    expect(storeReverse.getSnapshot("organizer").rows.get(occA)?.tool?.args).toBe('{"replaced":true}');

    const originMeta = {
      hasBefore: false,
      hasAfter: true,
      beforeCursor: null,
      afterCursor: { rowId: "node:turn-1", seq: 0 },
      headRootId: "pact-root-union",
      headRevision: 3,
      canonicalRowIds: [occA],
      canonicalContent: [originRow],
    };
    expect(storeReverse.prependPage("organizer", [originRow], originMeta)).toBe(true);
    const withOrigin = storeReverse.getSnapshot("organizer").rows.get(occA);
    expect(withOrigin?.id).toBe(occA);
    expect(withOrigin?.tool?.result).toBe("prefix-mid-end-tail");
    expect(withOrigin?.tool?.args).toBe('{"replaced":true}');

    // Origin + {C15}, then later re-seed with {C14, C15} -> re-folds origin + C14 + C15 cleanly!
    const storeOriginRefold = new NexusSessionStreamStore();
    const originPlus15 = mergeToolOccurrenceRows(originRow, c15Row);
    expect(originPlus15.tool?.result).toBe("prefix-end");
    storeOriginRefold.seed("organizer", [originPlus15], false, 0, originMeta, true);
    storeOriginRefold.seed("organizer", [agg1415], false, storeOriginRefold.getSnapshot("organizer").revision, meta1415, false);
    const refolded = storeOriginRefold.getSnapshot("organizer").rows.get(occA);
    expect(refolded?.id).toBe(occA);
    expect(refolded?.tool?.result).toBe("prefix-mid-end");
    expect(refolded?.tool?.args).toBe('{"start":0,"mid":1,"end":2');
    expect(refolded?.mergedContinuationIds).toEqual([
      `${occA}:cont:boot-A:14`,
      `${occA}:cont:boot-A:15`,
    ]);
  });

  it("folds two origin-bearing aggregates with nonempty args in both seed() directions without dropping records", () => {
    const occA = "nexus-occurrence:v1:origin-agg-both-dirs";
    const originRow: NexusStreamRow = {
      id: occA,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "10",
      sourceSeq: "12",
      role: "tool",
      when: 1000,
      text: "",
      tool: {
        id: "call-origin-both",
        name: "Edit",
        status: "unknown",
        args: '{"start":0',
        result: "prefix",
      },
    };
    const c14Row: NexusStreamRow = {
      id: `${occA}:cont:boot-A:14`,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "14",
      sourceSeq: "14",
      role: "tool",
      when: 2000,
      text: "",
      toolArgsMode: "append",
      toolResultMode: "append",
      tool: {
        id: "call-origin-both",
        name: "Edit",
        status: "running",
        args: ',"c14":1',
        result: "-c14",
      },
    };
    const c15Row: NexusStreamRow = {
      id: `${occA}:cont:boot-A:15`,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "15",
      sourceSeq: "15",
      role: "tool",
      when: 3000,
      text: "",
      toolArgsMode: "append",
      toolResultMode: "append",
      tool: {
        id: "call-origin-both",
        name: "Edit",
        status: "running",
        args: ',"c15":2',
        result: "-c15",
      },
    };
    const c16Row: NexusStreamRow = {
      id: `${occA}:cont:boot-A:16`,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "16",
      sourceSeq: "16",
      role: "tool",
      when: 4000,
      text: "",
      toolArgsMode: "append",
      toolResultMode: "append",
      tool: {
        id: "call-origin-both",
        name: "Edit",
        status: "done",
        args: ',"c16":3}',
        result: "-c16",
      },
    };

    const originC15C16 = mergeToolOccurrenceRows(
      mergeToolOccurrenceRows(originRow, c15Row),
      c16Row,
    );
    const originC14C15 = mergeToolOccurrenceRows(
      mergeToolOccurrenceRows(originRow, c14Row),
      c15Row,
    );
    expect(originC15C16.id).toBe(occA);
    expect(originC14C15.id).toBe(occA);
    expect(hasNonEmptyToolArgs(originC15C16.tool?.args)).toBe(true);
    expect(hasNonEmptyToolArgs(originC14C15.tool?.args)).toBe(true);

    const meta1516 = {
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      afterCursor: null,
      headRootId: "pact-root-origin-both",
      headRevision: 5,
      canonicalRowIds: [occA],
      canonicalContent: [originC15C16],
    };
    const meta1415 = {
      ...meta1516,
      canonicalContent: [originC14C15],
    };

    // Direction A: seed(origin+C15+C16) then seed(origin+C14+C15).
    const storeA = new NexusSessionStreamStore();
    storeA.seed("organizer", [originC15C16], false, 0, meta1516, true);
    storeA.seed("organizer", [originC14C15], false, storeA.getSnapshot("organizer").revision, meta1415, false);
    const rowA = storeA.getSnapshot("organizer").rows.get(occA);
    expect(rowA?.id).toBe(occA);
    expect(rowA?.sourceSeq).toBe("16");
    expect(rowA?.tool?.status).toBe("done");
    expect(rowA?.tool?.args).toBe('{"start":0,"c14":1,"c15":2,"c16":3}');
    expect(rowA?.tool?.result).toBe("prefix-c14-c15-c16");
    expect(rowA?.mergedContinuationIds).toEqual([
      `${occA}:cont:boot-A:14`,
      `${occA}:cont:boot-A:15`,
      `${occA}:cont:boot-A:16`,
    ]);

    // Direction B: seed(origin+C14+C15) then seed(origin+C15+C16).
    const storeB = new NexusSessionStreamStore();
    storeB.seed("organizer", [originC14C15], false, 0, meta1415, true);
    storeB.seed("organizer", [originC15C16], false, storeB.getSnapshot("organizer").revision, meta1516, false);
    const rowB = storeB.getSnapshot("organizer").rows.get(occA);
    expect(rowB?.id).toBe(occA);
    expect(rowB?.sourceSeq).toBe("16");
    expect(rowB?.tool?.status).toBe("done");
    expect(rowB?.tool?.args).toBe('{"start":0,"c14":1,"c15":2,"c16":3}');
    expect(rowB?.tool?.result).toBe("prefix-c14-c15-c16");
    expect(rowB?.mergedContinuationIds).toEqual([
      `${occA}:cont:boot-A:14`,
      `${occA}:cont:boot-A:15`,
      `${occA}:cont:boot-A:16`,
    ]);
  });

  it("preserves all 70 small appends in exact order across both 64-record and 512-record caps", () => {
    const occA = "nexus-occurrence:v1:cap-70-bytes";
    const originRow: NexusStreamRow = {
      id: occA,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "0",
      sourceSeq: "0",
      role: "tool",
      when: 1000,
      text: "",
      tool: {
        id: "call-70",
        name: "Bash",
        status: "unknown",
        args: '{"head":0',
        result: "origin",
      },
    };
    const makeCont = (seq: number, total = 70): NexusStreamRow => {
      const tag = `c${String(seq).padStart(2, "0")}`;
      return {
        id: `${occA}:cont:boot-A:${seq}`,
        occurrenceId: occA,
        messageId: null,
        streamEventId: String(seq),
        sourceSeq: String(seq),
        role: "tool",
        when: 1000 + seq,
        text: "",
        toolArgsMode: "append",
        toolResultMode: "append",
        tool: {
          id: "call-70",
          name: "Bash",
          status: seq === total ? "done" : "running",
          args: `,"${tag}":${seq}`,
          result: `|${tag}`,
        },
      };
    };

    const expectedArgsSuffix = Array.from({ length: 70 }, (_, i) => {
      const seq = i + 1;
      return `,"c${String(seq).padStart(2, "0")}":${seq}`;
    }).join("");
    const expectedResultSuffix = Array.from({ length: 70 }, (_, i) => {
      const seq = i + 1;
      return `|c${String(seq).padStart(2, "0")}`;
    }).join("");

    // Case 1 (small cap 64): Continuation-only 70 appends, then prepend origin via store.
    let contOnly: NexusStreamRow = makeCont(1);
    for (let seq = 2; seq <= 70; seq += 1) {
      contOnly = mergeToolOccurrenceRows(contOnly, makeCont(seq), 64);
    }
    expect(contOnly.continuationRecords?.length).toBe(64);
    expect(contOnly.mergedContinuationIds?.length).toBe(64);
    expect(contOnly.tool?.args).toBe(expectedArgsSuffix);
    expect(contOnly.tool?.result).toBe(expectedResultSuffix);

    const storeCont = new NexusSessionStreamStore();
    const contMeta = {
      hasBefore: true,
      hasAfter: false,
      beforeCursor: { rowId: "node:turn-2", seq: 1 },
      afterCursor: { rowId: "node:turn-2", seq: 1 },
      headRootId: "pact-root-70",
      headRevision: 2,
      canonicalRowIds: [occA],
      canonicalContent: [contOnly],
    };
    const originMeta = {
      hasBefore: false,
      hasAfter: true,
      beforeCursor: null,
      afterCursor: { rowId: "node:turn-1", seq: 0 },
      headRootId: "pact-root-70",
      headRevision: 2,
      canonicalRowIds: [occA],
      canonicalContent: [originRow],
    };
    storeCont.seed("organizer", [contOnly], false, 0, contMeta, true);
    expect(storeCont.prependPage("organizer", [originRow], originMeta)).toBe(true);
    const afterPrepend = storeCont.getSnapshot("organizer").rows.get(occA);
    expect(afterPrepend?.id).toBe(occA);
    expect(afterPrepend?.continuationRecords?.length).toBe(64);
    expect(afterPrepend?.mergedContinuationIds?.length).toBe(64);
    expect(afterPrepend?.tool?.args).toBe(`{"head":0${expectedArgsSuffix}`);
    expect(afterPrepend?.tool?.result).toBe(`origin${expectedResultSuffix}`);

    // Re-seeding early c01..c06 after origin prepend stays idempotent (no double-append).
    for (let seq = 1; seq <= 6; seq += 1) {
      storeCont.seed("organizer", [makeCont(seq)], false, storeCont.getSnapshot("organizer").revision, contMeta, false);
    }
    const afterReseedEarly = storeCont.getSnapshot("organizer").rows.get(occA);
    expect(afterReseedEarly?.tool?.args).toBe(`{"head":0${expectedArgsSuffix}`);
    expect(afterReseedEarly?.tool?.result).toBe(`origin${expectedResultSuffix}`);

    // Case 2 (small cap 64): Origin + 70 small appends.
    let withOrigin: NexusStreamRow = originRow;
    for (let seq = 1; seq <= 70; seq += 1) {
      withOrigin = mergeToolOccurrenceRows(withOrigin, makeCont(seq), 64);
    }
    expect(withOrigin.id).toBe(occA);
    expect(withOrigin.continuationRecords?.length).toBe(64);
    expect(withOrigin.mergedContinuationIds?.length).toBe(64);
    expect(withOrigin.tool?.args).toBe(`{"head":0${expectedArgsSuffix}`);
    expect(withOrigin.tool?.result).toBe(`origin${expectedResultSuffix}`);

    // Re-merging early c01..c06 onto compacted origin+70 stays idempotent.
    for (let seq = 1; seq <= 6; seq += 1) {
      withOrigin = mergeToolOccurrenceRows(withOrigin, makeCont(seq), 64);
    }
    expect(withOrigin.continuationRecords?.length).toBe(64);
    expect(withOrigin.mergedContinuationIds?.length).toBe(64);
    expect(withOrigin.tool?.args).toBe(`{"head":0${expectedArgsSuffix}`);
    expect(withOrigin.tool?.result).toBe(`origin${expectedResultSuffix}`);

    // Case 3 (production cap 512): Origin + 520 appends keeps exact prefix bytes and caps at 512.
    let withOrigin520: NexusStreamRow = originRow;
    for (let seq = 1; seq <= 520; seq += 1) {
      withOrigin520 = mergeToolOccurrenceRows(withOrigin520, makeCont(seq, 520));
    }
    const expected520Args = Array.from({ length: 520 }, (_, i) => {
      const seq = i + 1;
      return `,"c${String(seq).padStart(2, "0")}":${seq}`;
    }).join("");
    const expected520Result = Array.from({ length: 520 }, (_, i) => {
      const seq = i + 1;
      return `|c${String(seq).padStart(2, "0")}`;
    }).join("");
    expect(withOrigin520.continuationRecords?.length).toBe(512);
    expect(withOrigin520.mergedContinuationIds?.length).toBe(512);
    expect(withOrigin520.tool?.args).toBe(`{"head":0${expected520Args}`);
    expect(withOrigin520.tool?.result).toBe(`origin${expected520Result}`);
    expect(withOrigin520.previewIncomplete).toBeUndefined();
  });

  it("folds C1..C70 vs C5..C74 and origin+C1..C70 vs no-origin+C1..C74 in both directions with exact union at 512 cap", () => {
    const occA = "nexus-occurrence:v1:checker-r9-controls";
    const originRow: NexusStreamRow = {
      id: occA,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "0",
      sourceSeq: "0",
      role: "tool",
      when: 1000,
      text: "",
      tool: {
        id: "call-r9",
        name: "Bash",
        status: "unknown",
        args: '{"head":0',
        result: "origin",
      },
    };
    const makeCont = (seq: number): NexusStreamRow => {
      const tag = `c${String(seq).padStart(2, "0")}`;
      return {
        id: `${occA}:cont:boot-A:${seq}`,
        occurrenceId: occA,
        messageId: null,
        streamEventId: String(seq),
        sourceSeq: String(seq),
        role: "tool",
        when: 1000 + seq,
        text: "",
        toolArgsMode: "append",
        toolResultMode: "append",
        tool: {
          id: "call-r9",
          name: "Bash",
          status: seq === 74 ? "done" : "running",
          args: `,"${tag}":${seq}`,
          result: `|${tag}`,
        },
      };
    };

    let cont1to70 = makeCont(1);
    for (let seq = 2; seq <= 70; seq += 1) {
      cont1to70 = mergeToolOccurrenceRows(cont1to70, makeCont(seq));
    }
    let cont5to74 = makeCont(5);
    for (let seq = 6; seq <= 74; seq += 1) {
      cont5to74 = mergeToolOccurrenceRows(cont5to74, makeCont(seq));
    }
    let cont1to74 = makeCont(1);
    for (let seq = 2; seq <= 74; seq += 1) {
      cont1to74 = mergeToolOccurrenceRows(cont1to74, makeCont(seq));
    }
    let origin1to70 = originRow;
    for (let seq = 1; seq <= 70; seq += 1) {
      origin1to70 = mergeToolOccurrenceRows(origin1to70, makeCont(seq));
    }

    const expectedArgsSuffix = Array.from({ length: 74 }, (_, i) => {
      const seq = i + 1;
      return `,"c${String(seq).padStart(2, "0")}":${seq}`;
    }).join("");
    const expectedResultSuffix = Array.from({ length: 74 }, (_, i) => {
      const seq = i + 1;
      return `|c${String(seq).padStart(2, "0")}`;
    }).join("");

    // Control 1: C1..C70 vs C5..C74 in BOTH directions -> exact C1..C74 once.
    for (const merged of [
      mergeToolOccurrenceRows(cont1to70, cont5to74),
      mergeToolOccurrenceRows(cont5to74, cont1to70),
    ]) {
      expect(merged.previewIncomplete).toBeUndefined();
      expect(merged.mergedContinuationIds?.length).toBe(74);
      expect(merged.tool?.args).toBe(expectedArgsSuffix);
      expect(merged.tool?.result).toBe(expectedResultSuffix);
    }

    // Control 2: origin+C1..C70 vs no-origin+C1..C74 in BOTH directions -> exact origin+C1..C74 once.
    for (const merged of [
      mergeToolOccurrenceRows(origin1to70, cont1to74),
      mergeToolOccurrenceRows(cont1to74, origin1to70),
    ]) {
      expect(merged.id).toBe(occA);
      expect(merged.previewIncomplete).toBeUndefined();
      expect(merged.mergedContinuationIds?.length).toBe(74);
      expect(merged.tool?.args).toBe(`{"head":0${expectedArgsSuffix}`);
      expect(merged.tool?.result).toBe(`origin${expectedResultSuffix}`);
    }
  });

  it("preserves explicit compacted empty replace across older origin re-seed and fails closed on unresolvable compacted overlaps", () => {
    const occA = "nexus-occurrence:v1:checker-r9-empty-and-fail-closed";
    const oldOrigin: NexusStreamRow = {
      id: occA,
      occurrenceId: occA,
      messageId: null,
      streamEventId: "0",
      sourceSeq: "0",
      role: "tool",
      when: 1000,
      text: "",
      tool: {
        id: "call-r9-fc",
        name: "Edit",
        status: "unknown",
        args: '{"old":"keep-away"}',
        result: "stale-old-result",
      },
    };
    const makeCont = (
      seq: number,
      opts: {
        argsMode?: "none" | "append" | "replace";
        args?: string;
        resultMode?: "none" | "append" | "replace";
        result?: string;
      } = {},
    ): NexusStreamRow => ({
      id: `${occA}:cont:boot-A:${seq}`,
      occurrenceId: occA,
      messageId: null,
      streamEventId: String(seq),
      sourceSeq: String(seq),
      role: "tool",
      when: 1000 + seq,
      text: "",
      toolArgsMode: opts.argsMode ?? "append",
      toolResultMode: opts.resultMode ?? "append",
      tool: {
        id: "call-r9-fc",
        name: "Edit",
        status: "running",
        args: opts.args ?? `,"k${seq}":${seq}`,
        result: opts.result ?? `|c${seq}`,
      },
    });

    // Control 3a: Compact explicit empty replace into originBase (>512 records at production cap 512),
    // then re-seed older origin with non-empty args/result -> empty stays "".
    let clearedOrigin = mergeToolOccurrenceRows(
      oldOrigin,
      makeCont(1, { argsMode: "replace", args: "", resultMode: "replace", result: "" }),
    );
    for (let seq = 2; seq <= 520; seq += 1) {
      clearedOrigin = mergeToolOccurrenceRows(
        clearedOrigin,
        makeCont(seq, { argsMode: "none", args: "{}", resultMode: "none", result: "" }),
      );
    }
    expect(clearedOrigin.originBase?.argsReplaced).toBe(true);
    expect(clearedOrigin.originBase?.resultReplaced).toBe(true);
    expect(clearedOrigin.tool?.args).toBe("");
    expect(clearedOrigin.tool?.result).toBe("");

    for (const reseeded of [
      mergeToolOccurrenceRows(clearedOrigin, oldOrigin),
      mergeToolOccurrenceRows(oldOrigin, clearedOrigin),
    ]) {
      expect(reseeded.tool?.args).toBe("");
      expect(reseeded.tool?.result).toBe("");
      expect(reseeded.originBase?.argsReplaced).toBe(true);
      expect(reseeded.originBase?.resultReplaced).toBe(true);
    }

    // Control 3b: Compact explicit empty replace into a compacted continuation record (no origin),
    // then fold onto older origin -> empty stays "".
    let clearedCont = makeCont(1, {
      argsMode: "replace",
      args: "",
      resultMode: "replace",
      result: "",
    });
    for (let seq = 2; seq <= 520; seq += 1) {
      clearedCont = mergeToolOccurrenceRows(
        clearedCont,
        makeCont(seq, { argsMode: "none", args: "{}", resultMode: "none", result: "" }),
      );
    }
    for (const folded of [
      mergeToolOccurrenceRows(oldOrigin, clearedCont),
      mergeToolOccurrenceRows(clearedCont, oldOrigin),
    ]) {
      expect(folded.tool?.args).toBe("");
      expect(folded.tool?.result).toBe("");
      // Re-seeding older origin again keeps "" as well.
      const reseededAgain = mergeToolOccurrenceRows(folded, oldOrigin);
      expect(reseededAgain.tool?.args).toBe("");
      expect(reseededAgain.tool?.result).toBe("");
    }

    // Control 4a: Compacted C1..C7 vs C5..C11 (small cap 4: C1..C10 -> [C1..C7]+C8..C10 vs C5..C14 -> [C5..C11]+C12..C14).
    let chunk1 = makeCont(1);
    for (let seq = 2; seq <= 10; seq += 1) {
      chunk1 = mergeToolOccurrenceRows(chunk1, makeCont(seq), 4);
    }
    let chunk2 = makeCont(5);
    for (let seq = 6; seq <= 14; seq += 1) {
      chunk2 = mergeToolOccurrenceRows(chunk2, makeCont(seq), 4);
    }
    for (const overlap of [
      mergeToolOccurrenceRows(chunk1, chunk2, 4),
      mergeToolOccurrenceRows(chunk2, chunk1, 4),
    ]) {
      expect(overlap.previewIncomplete).toBe(true);
      expect(overlap.tool?.result).toBe(
        "[earlier output incomplete — reload full history]\n|c12|c13|c14",
      );
      expect(overlap.tool?.args).toBe(
        '[earlier output incomplete — reload full history]\n,"k12":12,"k13":13,"k14":14',
      );
    }

    // Control 4a at production 512 cap: C1..C520 ([C1..C9]) vs C5..C525 ([C5..C14]).
    let prodChunk1 = makeCont(1);
    for (let seq = 2; seq <= 520; seq += 1) {
      prodChunk1 = mergeToolOccurrenceRows(prodChunk1, makeCont(seq));
    }
    let prodChunk2 = makeCont(5);
    for (let seq = 6; seq <= 525; seq += 1) {
      prodChunk2 = mergeToolOccurrenceRows(prodChunk2, makeCont(seq));
    }
    for (const prodOverlap of [
      mergeToolOccurrenceRows(prodChunk1, prodChunk2),
      mergeToolOccurrenceRows(prodChunk2, prodChunk1),
    ]) {
      expect(prodOverlap.previewIncomplete).toBe(true);
      expect(prodOverlap.tool?.result?.startsWith("[earlier output incomplete — reload full history]\n|c15")).toBe(true);
      expect(prodOverlap.tool?.result?.endsWith("|c524|c525")).toBe(true);
    }

    // Control 4b: Origin compacted through C6 (origin + C1..C10 at cap 4 -> compactedThrough=C6)
    // vs compacted C1..C11 (C1..C14 at cap 4 -> [C1..C11], C12..C14).
    let originThroughC6 = oldOrigin;
    for (let seq = 1; seq <= 10; seq += 1) {
      originThroughC6 = mergeToolOccurrenceRows(originThroughC6, makeCont(seq), 4);
    }
    expect(originThroughC6.originBase?.compactedThrough?.id).toBe(`${occA}:cont:boot-A:6`);
    let compacted1to11 = makeCont(1);
    for (let seq = 2; seq <= 14; seq += 1) {
      compacted1to11 = mergeToolOccurrenceRows(compacted1to11, makeCont(seq), 4);
    }
    for (const originOverlap of [
      mergeToolOccurrenceRows(originThroughC6, compacted1to11, 4),
      mergeToolOccurrenceRows(compacted1to11, originThroughC6, 4),
    ]) {
      expect(originOverlap.previewIncomplete).toBe(true);
      expect(originOverlap.tool?.result).toBe(
        "[earlier output incomplete — reload full history]\n|c12|c13|c14",
      );
      expect(originOverlap.tool?.args).toBe(
        '[earlier output incomplete — reload full history]\n,"k12":12,"k13":13,"k14":14',
      );
    }

    // Exact uncompacted C1..C11 merged onto origin compacted through C6 stays 100% exact (no double-append).
    let exactThrough11 = originThroughC6;
    for (let seq = 1; seq <= 11; seq += 1) {
      exactThrough11 = mergeToolOccurrenceRows(exactThrough11, makeCont(seq), 4);
    }
    expect(exactThrough11.previewIncomplete).toBeUndefined();
    const expected11Result = Array.from({ length: 11 }, (_, i) => `|c${i + 1}`).join("");
    expect(exactThrough11.tool?.result).toBe(`stale-old-result${expected11Result}`);

    // Case C: Exact uncompacted replace strictly after both compacted ranges cleanly resolves the field.
    const c15Replace = makeCont(15, {
      argsMode: "replace",
      args: '{"resolved":true}',
      resultMode: "replace",
      result: "resolved-clean",
    });
    const resolvedOverlap = mergeToolOccurrenceRows(
      mergeToolOccurrenceRows(chunk1, chunk2, 4),
      c15Replace,
      4,
    );
    expect(resolvedOverlap.previewIncomplete).toBeUndefined();
    expect(resolvedOverlap.tool?.args).toBe('{"resolved":true}');
    expect(resolvedOverlap.tool?.result).toBe("resolved-clean");

    // R10 Control (m_6936faec): Merging marked-incomplete origin O..C11 with independently
    // advanced origin + C5..C16 (compacted through C12, complete on its own) must hold the
    // incomplete marker in BOTH operand orders until exact per-field replacement after C12.
    const incompleteOThrough11 = mergeToolOccurrenceRows(
      originThroughC6,
      compacted1to11,
      4,
    );
    expect(incompleteOThrough11.previewIncomplete).toBe(true);
    expect(incompleteOThrough11.originBase?.resultIncomplete).toBe(true);
    let originC5To16 = oldOrigin;
    for (let seq = 5; seq <= 16; seq += 1) {
      originC5To16 = mergeToolOccurrenceRows(originC5To16, makeCont(seq), 4);
    }
    expect(originC5To16.previewIncomplete).toBeUndefined();
    expect(originC5To16.originBase?.compactedThrough?.id).toBe(
      `${occA}:cont:boot-A:12`,
    );

    const expectedIncompleteMergedResult =
      "[earlier output incomplete — reload full history]\n|c13|c14|c15|c16";
    const expectedIncompleteMergedArgs =
      '[earlier output incomplete — reload full history]\n,"k13":13,"k14":14,"k15":15,"k16":16';
    for (const merged of [
      mergeToolOccurrenceRows(incompleteOThrough11, originC5To16, 4),
      mergeToolOccurrenceRows(originC5To16, incompleteOThrough11, 4),
    ]) {
      expect(merged.previewIncomplete).toBe(true);
      expect(merged.originBase?.argsIncomplete).toBe(true);
      expect(merged.originBase?.resultIncomplete).toBe(true);
      expect(merged.tool?.result).toBe(expectedIncompleteMergedResult);
      expect(merged.tool?.args).toBe(expectedIncompleteMergedArgs);

      // Exact per-field replacement clears ONLY the replaced field:
      // C17 replaces args -> result stays incomplete with omission marker.
      const afterArgsReplace = mergeToolOccurrenceRows(
        merged,
        makeCont(17, {
          argsMode: "replace",
          args: '{"recoveredArgs":17}',
          resultMode: "none",
          result: "",
        }),
        4,
      );
      expect(afterArgsReplace.previewIncomplete).toBe(true);
      expect(afterArgsReplace.tool?.args).toBe('{"recoveredArgs":17}');
      expect(afterArgsReplace.tool?.result).toBe(
        "[earlier output incomplete — reload full history]\n|c13|c14|c15|c16",
      );

      // C18 replaces result strictly after C12 -> resultIncomplete clears and previewIncomplete drops.
      const afterResultReplace = mergeToolOccurrenceRows(
        afterArgsReplace,
        makeCont(18, {
          argsMode: "none",
          args: "",
          resultMode: "replace",
          result: "exact-c18-result",
        }),
        4,
      );
      expect(afterResultReplace.previewIncomplete).toBeUndefined();
      expect(afterResultReplace.tool?.args).toBe('{"recoveredArgs":17}');
      expect(afterResultReplace.tool?.result).toBe("exact-c18-result");
    }

    // Two complete independently compacted origins (O+C1..C10 at C6 vs O+C5..C16 at C12)
    // also fail closed in BOTH operand orders because C1..C4 cannot be proven contained.
    for (const mergedCompleteDisjointPrefix of [
      mergeToolOccurrenceRows(originThroughC6, originC5To16, 4),
      mergeToolOccurrenceRows(originC5To16, originThroughC6, 4),
    ]) {
      expect(mergedCompleteDisjointPrefix.previewIncomplete).toBe(true);
      expect(mergedCompleteDisjointPrefix.tool?.result).toBe(
        expectedIncompleteMergedResult,
      );
      expect(mergedCompleteDisjointPrefix.tool?.args).toBe(
        expectedIncompleteMergedArgs,
      );
    }

    // R10 Addendum (m_4b5372f5): Compact C1, C3, C4, C5, C6 at cap 4 (missing C2) so [C1, C3]
    // holds only C1+C3. Re-seeding known members C1 or C3 stays cleanly suppressed, whereas late
    // exact C2 inside [C1, C3] is NOT silently dropped as complete and emits the omission marker.
    let gappedComp = makeCont(1);
    for (const seq of [3, 4, 5, 6]) {
      gappedComp = mergeToolOccurrenceRows(gappedComp, makeCont(seq), 4);
    }
    expect(gappedComp.previewIncomplete).toBeUndefined();
    expect(gappedComp.continuationRecords?.[0]?.compactedIds).toEqual([
      `${occA}:cont:boot-A:1`,
      `${occA}:cont:boot-A:3`,
    ]);
    for (const knownSeq of [1, 3]) {
      const reseededKnown = mergeToolOccurrenceRows(
        gappedComp,
        makeCont(knownSeq),
        4,
      );
      expect(reseededKnown.previewIncomplete).toBeUndefined();
      expect(reseededKnown.tool?.result).toBe("|c1|c3|c4|c5|c6");
    }
    const withLateMissingC2 = mergeToolOccurrenceRows(
      gappedComp,
      makeCont(2, { argsMode: "none", args: "{}", resultMode: "append", result: "|c2" }),
      4,
    );
    expect(withLateMissingC2.previewIncomplete).toBe(true);
    expect(withLateMissingC2.tool?.result).toBe(
      "[earlier output incomplete — reload full history]\n|c4|c5|c6",
    );
    expect(withLateMissingC2.tool?.args).toBe(
      ',"k1":1,"k3":3,"k4":4,"k5":5,"k6":6',
    );

    // Origin-backed variant of the same membership check: origin + C1, C3, C4, C5, C6, C7 at cap 4
    // compacts C1, C3 into originBase; C1/C3 stay suppressed while missing C2 marks incomplete.
    let gappedOrigin = oldOrigin;
    for (const seq of [1, 3, 4, 5, 6, 7]) {
      gappedOrigin = mergeToolOccurrenceRows(gappedOrigin, makeCont(seq), 4);
    }
    expect(gappedOrigin.previewIncomplete).toBeUndefined();
    expect(gappedOrigin.originBase?.compactedThrough?.id).toBe(
      `${occA}:cont:boot-A:3`,
    );
    expect(gappedOrigin.originBase?.compactedIds).toEqual([
      `${occA}:cont:boot-A:1`,
      `${occA}:cont:boot-A:3`,
    ]);
    expect(
      mergeToolOccurrenceRows(gappedOrigin, makeCont(1), 4).previewIncomplete,
    ).toBeUndefined();
    const originWithLateC2 = mergeToolOccurrenceRows(
      gappedOrigin,
      makeCont(2),
      4,
    );
    expect(originWithLateC2.previewIncomplete).toBe(true);
    expect(originWithLateC2.tool?.result).toBe(
      "[earlier output incomplete — reload full history]\n|c4|c5|c6|c7",
    );

    // R11 Control 1 (upd_11c0bc91): Equal bytes with different compacted IDs must NOT be treated
    // as equal provenance. Independently compact O + append C1='x' and O + append C2='x' at small
    // cap (for both result and args), test both orders, and verify exact later-replace recovery.
    const baseEqOrigin: NexusStreamRow = {
      ...oldOrigin,
      tool: {
        ...oldOrigin.tool!,
        args: "O",
        result: "R",
      },
    };
    const eqResA = mergeToolOccurrenceRows(
      mergeToolOccurrenceRows(
        baseEqOrigin,
        makeCont(1, { argsMode: "none", args: "", resultMode: "append", result: "x" }),
        1,
      ),
      makeCont(3, { argsMode: "none", args: "", resultMode: "none", result: "" }),
      1,
    );
    const eqResB = mergeToolOccurrenceRows(
      mergeToolOccurrenceRows(
        baseEqOrigin,
        makeCont(2, { argsMode: "none", args: "", resultMode: "append", result: "x" }),
        1,
      ),
      makeCont(4, { argsMode: "none", args: "", resultMode: "none", result: "" }),
      1,
    );
    expect(eqResA.originBase?.result).toBe("Rx");
    expect(eqResB.originBase?.result).toBe("Rx");
    expect(eqResA.originBase?.compactedIds).toEqual([`${occA}:cont:boot-A:1`]);
    expect(eqResB.originBase?.compactedIds).toEqual([`${occA}:cont:boot-A:2`]);
    for (const mergedEqRes of [
      mergeToolOccurrenceRows(eqResA, eqResB, 1),
      mergeToolOccurrenceRows(eqResB, eqResA, 1),
    ]) {
      expect(mergedEqRes.previewIncomplete).toBe(true);
      expect(mergedEqRes.originBase?.resultIncomplete).toBe(true);
      expect(mergedEqRes.originBase?.argsIncomplete).toBeUndefined();
      expect(mergedEqRes.tool?.result).toBe(
        "[earlier output incomplete — reload full history]",
      );
      expect(mergedEqRes.tool?.args).toBe("O");
      const recovered = mergeToolOccurrenceRows(
        mergedEqRes,
        makeCont(5, { argsMode: "none", args: "", resultMode: "replace", result: "Rxx" }),
        1,
      );
      expect(recovered.previewIncomplete).toBeUndefined();
      expect(recovered.tool?.result).toBe("Rxx");
      expect(recovered.tool?.args).toBe("O");
    }

    const eqArgsA = mergeToolOccurrenceRows(
      mergeToolOccurrenceRows(
        baseEqOrigin,
        makeCont(1, { argsMode: "append", args: "x", resultMode: "none", result: "" }),
        1,
      ),
      makeCont(3, { argsMode: "none", args: "", resultMode: "none", result: "" }),
      1,
    );
    const eqArgsB = mergeToolOccurrenceRows(
      mergeToolOccurrenceRows(
        baseEqOrigin,
        makeCont(2, { argsMode: "append", args: "x", resultMode: "none", result: "" }),
        1,
      ),
      makeCont(4, { argsMode: "none", args: "", resultMode: "none", result: "" }),
      1,
    );
    expect(eqArgsA.originBase?.args).toBe("Ox");
    expect(eqArgsB.originBase?.args).toBe("Ox");
    for (const mergedEqArgs of [
      mergeToolOccurrenceRows(eqArgsA, eqArgsB, 1),
      mergeToolOccurrenceRows(eqArgsB, eqArgsA, 1),
    ]) {
      expect(mergedEqArgs.previewIncomplete).toBe(true);
      expect(mergedEqArgs.originBase?.argsIncomplete).toBe(true);
      expect(mergedEqArgs.originBase?.resultIncomplete).toBeUndefined();
      expect(mergedEqArgs.tool?.args).toBe(
        "[earlier output incomplete — reload full history]",
      );
      expect(mergedEqArgs.tool?.result).toBe("R");
      const recovered = mergeToolOccurrenceRows(
        mergedEqArgs,
        makeCont(5, { argsMode: "replace", args: "Oxx", resultMode: "none", result: "" }),
        1,
      );
      expect(recovered.previewIncomplete).toBeUndefined();
      expect(recovered.tool?.args).toBe("Oxx");
      expect(recovered.tool?.result).toBe("R");
    }

    // R11 Control 2 (upd_1154f0f8): Incomplete [C1, C3] (marked resultIncomplete by late C2,
    // args clean) merged with clean [C1, C4] ({C1, C3, C4}, never saw C2) must preserve
    // resultIncomplete in BOTH operand orders (and across seed/prependPage), while keeping
    // clean args intact, until exact later replace clears result.
    let cleanC1ToC4 = makeCont(1);
    for (const seq of [3, 4, 5, 6, 7]) {
      cleanC1ToC4 = mergeToolOccurrenceRows(cleanC1ToC4, makeCont(seq), 4);
    }
    expect(cleanC1ToC4.previewIncomplete).toBeUndefined();
    expect(cleanC1ToC4.continuationRecords?.[0]?.compactedIds).toEqual([
      `${occA}:cont:boot-A:1`,
      `${occA}:cont:boot-A:3`,
      `${occA}:cont:boot-A:4`,
    ]);
    for (const mergedContSubset of [
      mergeToolOccurrenceRows(withLateMissingC2, cleanC1ToC4, 4),
      mergeToolOccurrenceRows(cleanC1ToC4, withLateMissingC2, 4),
    ]) {
      expect(mergedContSubset.previewIncomplete).toBe(true);
      expect(mergedContSubset.continuationRecords?.[0]?.resultIncomplete).toBe(true);
      expect(mergedContSubset.continuationRecords?.[0]?.argsIncomplete).toBeUndefined();
      expect(mergedContSubset.tool?.result).toBe(
        "[earlier output incomplete — reload full history]\n|c5|c6|c7",
      );
      expect(mergedContSubset.tool?.args).toBe(
        ',"k1":1,"k3":3,"k4":4,"k5":5,"k6":6,"k7":7',
      );
      const cleared = mergeToolOccurrenceRows(
        mergedContSubset,
        makeCont(8, {
          argsMode: "none",
          args: "",
          resultMode: "replace",
          result: "exact-c8-result",
        }),
        4,
      );
      expect(cleared.previewIncomplete).toBeUndefined();
      expect(cleared.tool?.result).toBe("exact-c8-result");
      expect(cleared.tool?.args).toBe(
        ',"k1":1,"k3":3,"k4":4,"k5":5,"k6":6,"k7":7',
      );
    }

    // Compacted origin [C1, C3, C4] (clean, never saw C2) merging with incomplete [C1, C3]
    // must NOT swallow resultIncomplete in either order, and keeps clean args intact.
    let cleanOriginC1ToC4 = oldOrigin;
    for (const seq of [1, 3, 4, 5, 6, 7, 8]) {
      cleanOriginC1ToC4 = mergeToolOccurrenceRows(cleanOriginC1ToC4, makeCont(seq), 4);
    }
    expect(cleanOriginC1ToC4.previewIncomplete).toBeUndefined();
    expect(cleanOriginC1ToC4.originBase?.compactedIds).toEqual([
      `${occA}:cont:boot-A:1`,
      `${occA}:cont:boot-A:3`,
      `${occA}:cont:boot-A:4`,
    ]);
    for (const mergedOriginSubset of [
      mergeToolOccurrenceRows(cleanOriginC1ToC4, withLateMissingC2, 4),
      mergeToolOccurrenceRows(withLateMissingC2, cleanOriginC1ToC4, 4),
    ]) {
      expect(mergedOriginSubset.previewIncomplete).toBe(true);
      expect(mergedOriginSubset.originBase?.resultIncomplete).toBe(true);
      expect(mergedOriginSubset.originBase?.argsIncomplete).toBeUndefined();
      expect(mergedOriginSubset.tool?.result).toBe(
        "[earlier output incomplete — reload full history]\n|c5|c6|c7|c8",
      );
      expect(mergedOriginSubset.tool?.args).toBe(
        '{"old":"keep-away"},"k1":1,"k3":3,"k4":4,"k5":5,"k6":6,"k7":7,"k8":8',
      );
      const cleared = mergeToolOccurrenceRows(
        mergedOriginSubset,
        makeCont(9, {
          argsMode: "none",
          args: "",
          resultMode: "replace",
          result: "exact-c9-result",
        }),
        4,
      );
      expect(cleared.previewIncomplete).toBeUndefined();
      expect(cleared.tool?.result).toBe("exact-c9-result");
      expect(cleared.tool?.args).toBe(
        '{"old":"keep-away"},"k1":1,"k3":3,"k4":4,"k5":5,"k6":6,"k7":7,"k8":8',
      );
    }

    // Store seed() + prependPage() merges the same compacted summaries without dropping
    // the incomplete flag in either order (both continuation-only and origin-backed).
    const pageMeta = {
      hasBefore: true,
      beforeCursor: { rowId: occA, seq: 1 },
      afterCursor: { rowId: occA, seq: 10 },
      headRootId: "root",
      headRevision: 1,
    };
    for (const [firstRow, secondRow, expectedResult] of [
      [
        withLateMissingC2,
        cleanC1ToC4,
        "[earlier output incomplete — reload full history]\n|c5|c6|c7",
      ],
      [
        cleanC1ToC4,
        withLateMissingC2,
        "[earlier output incomplete — reload full history]\n|c5|c6|c7",
      ],
      [
        cleanOriginC1ToC4,
        withLateMissingC2,
        "[earlier output incomplete — reload full history]\n|c5|c6|c7|c8",
      ],
      [
        withLateMissingC2,
        cleanOriginC1ToC4,
        "[earlier output incomplete — reload full history]\n|c5|c6|c7|c8",
      ],
    ] as const) {
      const store = new NexusSessionStreamStore();
      store.seed("codex-r11", [firstRow], false, store.getSnapshot("codex-r11").revision, pageMeta);
      store.setHistoryLoading("codex-r11", true);
      store.prependPage("codex-r11", [secondRow], { ...pageMeta, hasBefore: false });
      const rows = Array.from(store.getSnapshot("codex-r11").rows.values());
      expect(rows).toHaveLength(1);
      expect(rows[0].previewIncomplete).toBe(true);
      expect(rows[0].tool?.result).toBe(expectedResult);
    }
  });

  it("treats identical repeated queue_snapshot, queue_inspection, and turn_active mutations as structural no-ops", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    const cmd = {
      commandId: "cmd-1",
      clientMessageId: "client-1",
      sessionId: "s_organizer",
      text: "hello",
      state: "queued" as const,
      createdAt: 100,
      sequence: 2,
      revision: 2,
      correlationOwned: true,
    };
    const obs = {
      sessionId: "s_organizer",
      state: "verifiedIdle" as const,
      owner: "native-A",
      revision: 1,
      steerCapability: "native_steer" as const,
    };

    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueSequence: 2,
      queueRevision: 2,
      redirectMode: "native_steer",
      turnActive: false,
      commands: [cmd],
      observation: obs,
    });

    const listener = vi.fn();
    const laneListener = vi.fn();
    const unsubGlobal = store.subscribe(listener);
    const unsubLane = store.subscribeLane("organizer", laneListener);
    const baseline = store.getSnapshot("organizer");

    // Repeated identical queue_snapshot must not allocate a new Map, bump revision, or notify.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueSequence: 2,
      queueRevision: 2,
      redirectMode: "native_steer",
      turnActive: false,
      commands: [{ ...cmd }],
      observation: { ...obs },
    });
    const afterSnapshot = store.getSnapshot("organizer");
    expect(afterSnapshot.revision).toBe(baseline.revision);
    expect(afterSnapshot.queueCommands).toBe(baseline.queueCommands);
    expect(listener).not.toHaveBeenCalled();
    expect(laneListener).not.toHaveBeenCalled();

    // Repeated identical queue_inspection must be a structural no-op.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_inspection",
      correlationCurrent: true,
      queueSequence: 2,
      queueRevision: 2,
      command: { ...cmd },
    });
    const afterInspection = store.getSnapshot("organizer");
    expect(afterInspection.revision).toBe(baseline.revision);
    expect(afterInspection.queueCommands).toBe(baseline.queueCommands);
    expect(listener).not.toHaveBeenCalled();
    expect(laneListener).not.toHaveBeenCalled();

    // Repeated identical turn_active must be a structural no-op (both with observation owner and without).
    store.apply({
      session: "organizer",
      op: "turn_active",
      turnActive: false,
      turnEndObserved: false,
    });
    expect(store.getSnapshot("organizer").revision).toBe(baseline.revision);
    expect(listener).not.toHaveBeenCalled();

    const ownerless = new NexusSessionStreamStore();
    const ownerlessListener = vi.fn();
    ownerless.subscribe(ownerlessListener);
    ownerless.apply({ session: "idle-lane", op: "turn_active", turnActive: true });
    const busyRev = ownerless.getSnapshot("idle-lane").revision;
    ownerlessListener.mockClear();
    ownerless.apply({ session: "idle-lane", op: "turn_active", turnActive: true });
    expect(ownerless.getSnapshot("idle-lane").revision).toBe(busyRev);
    expect(ownerlessListener).not.toHaveBeenCalled();
    ownerless.apply({ session: "idle-lane", op: "turn_active", turnActive: false, turnEndObserved: false });
    const idleRev = ownerless.getSnapshot("idle-lane").revision;
    ownerlessListener.mockClear();
    ownerless.apply({ session: "idle-lane", op: "turn_active", turnActive: false, turnEndObserved: false });
    expect(ownerless.getSnapshot("idle-lane").revision).toBe(idleRev);
    expect(ownerlessListener).not.toHaveBeenCalled();

    unsubGlobal();
    unsubLane();

    // Reordering identical queue entries MUST rebuild the Map in the new order.
    const cmdB = {
      commandId: "cmd-2",
      clientMessageId: "client-2",
      sessionId: "s_organizer",
      text: "second",
      state: "queued" as const,
      createdAt: 101,
      sequence: 3,
      revision: 3,
      correlationOwned: true,
    };
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueSequence: 3,
      queueRevision: 3,
      commands: [cmd, cmdB],
    });
    expect([...store.getSnapshot("organizer").queueCommands.keys()]).toEqual(["cmd-1", "cmd-2"]);
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueSequence: 4,
      queueRevision: 4,
      commands: [cmdB, cmd],
    });
    expect([...store.getSnapshot("organizer").queueCommands.keys()]).toEqual(["cmd-2", "cmd-1"]);
  });

  it("subscribeLane isolates notifications to the committed lane", () => {
    const store = new NexusSessionStreamStore();
    const laneAListener = vi.fn();
    const laneBListener = vi.fn();
    const unsubA = store.subscribeLane("laneA", laneAListener);
    const unsubB = store.subscribeLane("laneB", laneBListener);

    store.apply({
      session: "laneB",
      op: "upsert",
      row: { id: "m1", messageId: "m1", role: "agent", when: 1, text: "hi" },
    });
    expect(laneBListener).toHaveBeenCalledTimes(1);
    expect(laneAListener).not.toHaveBeenCalled();

    store.applyBatch([
      { session: "laneB", op: "append_text", rowId: "m1", delta: "!" },
    ]);
    expect(laneBListener).toHaveBeenCalledTimes(2);
    expect(laneAListener).not.toHaveBeenCalled();

    store.apply({
      session: "laneA",
      op: "upsert",
      row: { id: "m2", messageId: "m2", role: "agent", when: 2, text: "yo" },
    });
    expect(laneAListener).toHaveBeenCalledTimes(1);
    expect(laneBListener).toHaveBeenCalledTimes(2);

    store.discard("laneA");
    expect(laneAListener).toHaveBeenCalledTimes(2);
    expect(laneBListener).toHaveBeenCalledTimes(2);

    unsubA();
    unsubB();
  });

  it("subscribeCompactionState ignores routine text/queue commits and fires only on compaction transitions", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    const compactionListener = vi.fn();
    const unsub = store.subscribeCompactionState(compactionListener);
    const startRev = store.getCompactionLiveRevision();

    // Routine text delta and queue ticks do not trigger compaction listeners.
    store.apply({
      session: "organizer",
      op: "upsert",
      row: { id: "m1", messageId: "m1", role: "agent", when: 1, text: "chunk" },
    });
    store.apply({ session: "organizer", op: "turn_active", turnActive: true });
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      queueSequence: 1,
      queueRevision: 1,
      commands: [queueCommand("c1", "queued", 1)],
    });
    expect(compactionListener).not.toHaveBeenCalled();
    expect(store.getCompactionLiveRevision()).toBe(startRev);

    // Compaction start fires listener and bumps revision.
    store.apply({
      session: "organizer",
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "cmp-1", phase: "started", trigger: "auto" },
    });
    expect(compactionListener).toHaveBeenCalledTimes(1);
    const activeRev = store.getCompactionLiveRevision();
    expect(activeRev).toBeGreaterThan(startRev);

    // Routine text delta while compacting does not refire compaction listener.
    store.apply({ session: "organizer", op: "append_text", rowId: "m1", delta: " more" });
    expect(compactionListener).toHaveBeenCalledTimes(1);
    expect(store.getCompactionLiveRevision()).toBe(activeRev);

    // Adding a waiting queued message while compacting updates waiting count and fires.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      queueSequence: 2,
      queueRevision: 2,
      commands: [queueCommand("c1", "queued", 1), queueCommand("c2", "queued", 2)],
    });
    expect(compactionListener).toHaveBeenCalledTimes(2);
    expect(store.getCompactionLiveRevision()).toBeGreaterThan(activeRev);

    // Compaction end fires listener again.
    store.apply({
      session: "organizer",
      op: "compaction_state",
      state: "completed",
      compaction: { operationId: "cmp-1", phase: "ended", trigger: "auto" },
    });
    expect(compactionListener).toHaveBeenCalledTimes(3);

    unsub();
  });

  it("rejects conflicting foreign clientId in queue_snapshot fast path without advancing clock or clearing receipt provenance", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    const cmdA: NexusQueueCommand = {
      commandId: "cmd-1",
      clientMessageId: "client-A",
      sessionId: "s_organizer",
      text: "hello",
      state: "queued",
      createdAt: 100,
      sequence: 10,
      revision: 1,
      correlationOwned: true,
    };
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueSequence: 10,
      queueRevision: 1,
      commands: [cmdA],
    });

    const listener = vi.fn();
    const unsub = store.subscribeLane("organizer", listener);
    const baselineRev = store.getSnapshot("organizer").revision;

    // Conflicting snapshot naming foreign client B@20 under the same commandId
    // with unchanged snapshot metadata must not commit/notify or advance clock.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueSequence: 10,
      queueRevision: 1,
      commands: [
        {
          ...cmdA,
          clientMessageId: "client-B",
          state: "completed",
          sequence: 20,
          revision: 20,
        },
      ],
    });
    expect(store.getSnapshot("organizer").revision).toBe(baselineRev);
    expect(listener).not.toHaveBeenCalled();
    expect(store.getSnapshot("organizer").queueCommands.get("cmd-1")).toMatchObject({
      clientMessageId: "client-A",
      state: "queued",
      sequence: 10,
      revision: 1,
    });

    // Also verify a seq=20 snapshot carrying foreign B@20 does not advance cmd-1's clock.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueSequence: 20,
      queueRevision: 20,
      commands: [
        {
          ...cmdA,
          clientMessageId: "client-B",
          state: "completed",
          sequence: 20,
          revision: 20,
        },
      ],
    });
    expect(store.getSnapshot("organizer").queueCommands.get("cmd-1")).toMatchObject({
      clientMessageId: "client-A",
      state: "queued",
      sequence: 10,
      revision: 1,
    });

    // Legitimate A failed@19 must still be accepted (B@20 must not have poisoned cmd-1's clock).
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_transition",
      correlationCurrent: true,
      queueSequence: 19,
      command: {
        ...cmdA,
        state: "failed",
        sequence: 19,
        revision: 2,
        error: "rejected",
      },
    });
    expect(store.getSnapshot("organizer").queueCommands.get("cmd-1")).toMatchObject({
      clientMessageId: "client-A",
      state: "failed",
      sequence: 19,
      revision: 2,
      error: "rejected",
    });

    // Verify receipt-only provenance is also preserved when fast path rejects foreign client.
    const store2 = new NexusSessionStreamStore();
    store2.bindRuntimeSession("organizer", "s_organizer");
    store2.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueSequence: 10,
      queueRevision: 1,
      commands: [
        {
          ...cmdA,
          state: "completed",
          nativeQueued: true,
          sequence: 10,
          revision: 1,
        },
      ],
    });
    store2.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "command_receipt",
      commandKind: "harness.prompt",
      commandId: "cmd-1",
      clientId: "client-A",
      sessionId: "s_organizer",
      state: "completed",
      seq: 15,
      revision: 2,
      callerId: "s_human",
      result: { delivered: false },
    });
    store2.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueSequence: 20,
      queueRevision: 20,
      commands: [
        {
          ...cmdA,
          clientMessageId: "client-B",
          state: "completed",
          sequence: 20,
          revision: 20,
        },
      ],
    });
    // Closing snapshot for A@15 still reconciles using preserved receipt provenance.
    store2.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      correlationCurrent: true,
      queueSequence: 20,
      queueRevision: 20,
      commands: [
        {
          ...cmdA,
          state: "completed",
          sequence: 15,
          revision: 2,
        },
      ],
    });
    expect(
      store2.getSnapshot("organizer").queueCommands.get("cmd-1")?.nativeQueued,
    ).toBeUndefined();

    unsub();
  });

  it("identical same-owner socket queue_snapshot advances activityRevision to retire stale HTTP reads with 0 render commits", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");
    const obsA = {
      sessionId: "s_organizer",
      state: "nativeOpen" as const,
      owner: "A",
      revision: 1,
      steerCapability: "native_steer" as const,
    };

    // 1. Socket queue_snapshot with native observation owner A.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      queueSequence: 10,
      queueRevision: 10,
      observation: obsA,
    });
    expect(store.getSnapshot("organizer").observation?.owner).toBe("A");
    expect(store.getSnapshot("organizer").turnActive).toBe(true);

    // 2. Capture HTTP queue freshness (simulating in-flight HTTP read).
    const heldHttpRead = store.captureActivityRead("organizer");
    expect(heldHttpRead()).toBe(true);

    const listener = vi.fn();
    const laneListener = vi.fn();
    const unsubGlobal = store.subscribe(listener);
    const unsubLane = store.subscribeLane("organizer", laneListener);
    const baselineRev = store.getSnapshot("organizer").revision;

    // 3. Identical socket queue_snapshot owner A arrives again:
    //    must invalidate heldHttpRead WITHOUT bumping revision or notifying UI.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      queueSequence: 10,
      queueRevision: 10,
      observation: { ...obsA },
    });
    expect(store.getSnapshot("organizer").revision).toBe(baselineRev);
    expect(listener).not.toHaveBeenCalled();
    expect(laneListener).not.toHaveBeenCalled();
    expect(heldHttpRead()).toBe(false);

    // 4. Delayed HTTP queue read resolves with stale owner B using earlier captured freshness:
    //    stale HTTP owner B must be retired and NOT overwrite A.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      queueSequence: 10,
      queueRevision: 10,
      observationReadCurrent: heldHttpRead(),
      observation: {
        sessionId: "s_organizer",
        state: "verifiedIdle",
        owner: "B",
        revision: 2,
        steerCapability: "none",
      },
    });
    expect(store.getSnapshot("organizer").observation?.owner).toBe("A");
    expect(store.getSnapshot("organizer").turnActive).toBe(true);

    unsubGlobal();
    unsubLane();
  });

  it("equal-valued distinct turn_active brackets and unbracketed RUN_ERROR retire held HTTP reads with 0 render commits while exact replays are strict no-ops", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("organizer", "s_organizer");

    // 1. Initial RUN_STARTED (ev-201) flips turnActive -> true.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "turn_active",
      turnActive: true,
      sourceEventId: "ev-201",
    });
    expect(store.getSnapshot("organizer").turnActive).toBe(true);

    // Capture in-flight HTTP read between two equal-valued distinct RUN_STARTED brackets.
    const heldReadBusy = store.captureActivityRead("organizer");
    expect(heldReadBusy()).toBe(true);

    const listener = vi.fn();
    const laneListener = vi.fn();
    const unsubGlobal = store.subscribe(listener);
    const unsubLane = store.subscribeLane("organizer", laneListener);
    const busyRev = store.getSnapshot("organizer").revision;

    // 2. Distinct ev-202 (same turnActive: true) retires heldReadBusy with 0 state.revision bump and 0 notify.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "turn_active",
      turnActive: true,
      sourceEventId: "ev-202",
    });
    expect(store.getSnapshot("organizer").revision).toBe(busyRev);
    expect(listener).not.toHaveBeenCalled();
    expect(laneListener).not.toHaveBeenCalled();
    expect(heldReadBusy()).toBe(false);

    // Delayed HTTP read using earlier freshness is retired and cannot overwrite turnActive.
    if (heldReadBusy()) {
      store.apply({
        session: "organizer",
        runtimeSessionId: "s_organizer",
        op: "turn_active",
        turnActive: false,
        turnEndObserved: false,
      });
    }
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      queueSequence: 0,
      queueRevision: 0,
      observationReadCurrent: heldReadBusy(),
      observation: {
        sessionId: "s_organizer",
        state: "verifiedIdle",
        owner: "stale-http",
        revision: 1,
        steerCapability: "none",
      },
    });
    expect(store.getSnapshot("organizer").turnActive).toBe(true);
    expect(store.getSnapshot("organizer").observation).toBeUndefined();
    expect(store.getSnapshot("organizer").revision).toBe(busyRev);
    expect(listener).not.toHaveBeenCalled();

    // 3. Exact replay of ev-202 is a strict no-op: does not advance activityRevision, revision, or notify.
    const readAfterBusyReplay = store.captureActivityRead("organizer");
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "turn_active",
      turnActive: true,
      sourceEventId: "ev-202",
    });
    expect(readAfterBusyReplay()).toBe(true);
    expect(store.getSnapshot("organizer").revision).toBe(busyRev);
    expect(listener).not.toHaveBeenCalled();
    expect(laneListener).not.toHaveBeenCalled();

    // 4. First RUN_FINISHED (ev-203) flips turnActive -> false and advances turnEndRevision.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "turn_active",
      turnActive: false,
      sourceEventId: "ev-203",
    });
    expect(store.getSnapshot("organizer").turnActive).toBe(false);
    const firstTurnEndRev = store.getSnapshot("organizer").turnEndRevision;
    expect(firstTurnEndRev).toBeGreaterThan(0);

    listener.mockClear();
    laneListener.mockClear();
    const idleRev = store.getSnapshot("organizer").revision;
    const heldReadIdle = store.captureActivityRead("organizer");
    expect(heldReadIdle()).toBe(true);

    // 5. Equal-valued distinct RUN_FINISHED (ev-204) retires heldReadIdle with 0 revision bump and 0 notify.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "turn_active",
      turnActive: false,
      sourceEventId: "ev-204",
    });
    expect(store.getSnapshot("organizer").revision).toBe(idleRev);
    expect(store.getSnapshot("organizer").turnEndRevision).toBe(firstTurnEndRev);
    expect(listener).not.toHaveBeenCalled();
    expect(laneListener).not.toHaveBeenCalled();
    expect(heldReadIdle()).toBe(false);

    // Delayed HTTP read cannot overwrite idle state either.
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "queue_snapshot",
      queueSequence: 0,
      queueRevision: 0,
      observationReadCurrent: heldReadIdle(),
      observation: {
        sessionId: "s_organizer",
        state: "nativeOpen",
        owner: "stale-http",
        revision: 2,
        steerCapability: "none",
      },
    });
    expect(store.getSnapshot("organizer").turnActive).toBe(false);
    expect(store.getSnapshot("organizer").observation).toBeUndefined();
    expect(store.getSnapshot("organizer").revision).toBe(idleRev);
    expect(listener).not.toHaveBeenCalled();

    // Exact replay of ev-204 is a strict no-op.
    const readAfterIdleReplay = store.captureActivityRead("organizer");
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "turn_active",
      turnActive: false,
      sourceEventId: "ev-204",
    });
    expect(readAfterIdleReplay()).toBe(true);
    expect(store.getSnapshot("organizer").revision).toBe(idleRev);
    expect(listener).not.toHaveBeenCalled();

    // 6. Legacy unbracketed RUN_ERROR (no sourceEventId) retires held reads without visual commit.
    const heldReadLegacy = store.captureActivityRead("organizer");
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "turn_active",
      turnActive: false,
    });
    expect(heldReadLegacy()).toBe(false);
    expect(store.getSnapshot("organizer").revision).toBe(idleRev);
    expect(listener).not.toHaveBeenCalled();
    expect(laneListener).not.toHaveBeenCalled();

    const heldReadLegacy2 = store.captureActivityRead("organizer");
    store.apply({
      session: "organizer",
      runtimeSessionId: "s_organizer",
      op: "turn_active",
      turnActive: false,
    });
    expect(heldReadLegacy2()).toBe(false);
    expect(store.getSnapshot("organizer").revision).toBe(idleRev);
    expect(listener).not.toHaveBeenCalled();

    unsubGlobal();
    unsubLane();
  });

  it("seed preserves settledRowRevisions across WS reconnect redraw without settled:true when occurrenceId and content match, and clears on delta or settled:false", () => {
    const store = new NexusSessionStreamStore();
    const id = "occ-ws-reconnect";
    const row = {
      id,
      occurrenceId: id,
      messageId: "m_ws_1",
      role: "agent" as const,
      when: 100,
      text: "1. First item\n2. Second item",
      sourceSeq: "conn1:10",
      settled: true,
    };
    store.seed("organizer", [row], false);
    expect(isRowMarkdownSettled(store.getSnapshot("organizer"), id)).toBe(true);

    // WS reconnect ObserveReader resets sourceSeq and omits settled:true with identical canonical content.
    store.seed(
      "organizer",
      [
        {
          id,
          occurrenceId: id,
          messageId: "m_ws_1",
          role: "agent" as const,
          when: 100,
          text: "1. First item\n2. Second item",
          sourceSeq: "conn2:1",
        },
      ],
      false,
      store.getSnapshot("organizer").revision,
    );
    expect(isRowMarkdownSettled(store.getSnapshot("organizer"), id)).toBe(true);

    // Explicitly unsettled redraw (`settled: false`) clears settlement.
    store.seed(
      "organizer",
      [
        {
          id,
          occurrenceId: id,
          messageId: "m_ws_1",
          role: "agent" as const,
          when: 100,
          text: "1. First item\n2. Second item",
          sourceSeq: "conn2:2",
          settled: false,
        },
      ],
      true,
      store.getSnapshot("organizer").revision,
    );
    expect(isRowMarkdownSettled(store.getSnapshot("organizer"), id)).toBe(false);

    // Re-settle, then verify a changed-content redraw clears settledRowRevisions.
    store.seed("organizer", [{ ...row, sourceSeq: "conn2:3", settled: true }], false);
    expect(isRowMarkdownSettled(store.getSnapshot("organizer"), id)).toBe(true);
    store.seed(
      "organizer",
      [
        {
          id,
          occurrenceId: id,
          messageId: "m_ws_1",
          role: "agent" as const,
          when: 100,
          text: "1. First item\n2. Second item\n3. Third item",
          sourceSeq: "conn2:4",
        },
      ],
      true,
      store.getSnapshot("organizer").revision,
    );
    expect(isRowMarkdownSettled(store.getSnapshot("organizer"), id)).toBe(false);
  });

  it("seed refuses cross-version settlement reuse when occurrenceId is absent on either the settled row or the redraw", () => {
    const store = new NexusSessionStreamStore();

    // (a) Absent occurrenceId on both the settled row and the same-byte redraw.
    const unstampedId = "msg-unstamped";
    store.seed(
      "organizer",
      [
        {
          id: unstampedId,
          messageId: unstampedId,
          role: "agent" as const,
          when: 100,
          text: "1. First\n2. Second",
          sourceSeq: "conn1:10",
          settled: true,
        },
      ],
      false,
    );
    expect(isRowMarkdownSettled(store.getSnapshot("organizer"), unstampedId)).toBe(true);

    store.seed(
      "organizer",
      [
        {
          id: unstampedId,
          messageId: unstampedId,
          role: "agent" as const,
          when: 100,
          text: "1. First\n2. Second",
          sourceSeq: "conn2:1",
        },
      ],
      false,
      store.getSnapshot("organizer").revision,
    );
    expect(isRowMarkdownSettled(store.getSnapshot("organizer"), unstampedId)).toBe(false);

    // (b) Stamped settled row redrawn by an unstamped same-byte snapshot.
    const stampedId = "occ-stamped";
    store.seed(
      "organizer",
      [
        {
          id: stampedId,
          occurrenceId: stampedId,
          messageId: "m_stamped",
          role: "agent" as const,
          when: 200,
          text: "1. Alpha\n2. Beta",
          sourceSeq: "conn1:20",
          settled: true,
        },
      ],
      false,
    );
    expect(isRowMarkdownSettled(store.getSnapshot("organizer"), stampedId)).toBe(true);

    store.seed(
      "organizer",
      [
        {
          id: stampedId,
          messageId: null,
          role: "agent" as const,
          when: 200,
          text: "1. Alpha\n2. Beta",
          sourceSeq: "conn2:2",
        },
      ],
      false,
      store.getSnapshot("organizer").revision,
    );
    expect(isRowMarkdownSettled(store.getSnapshot("organizer"), stampedId)).toBe(false);
  });

  it("accepts RUN_FINISHED turnEnded upsert on a settled row without losing settlement and preserves turnEnded across equal-content snapshots", () => {
    const store = new NexusSessionStreamStore();
    const id = "occ-turn-ended-noop";
    store.apply({
      session: "planner",
      op: "upsert",
      sourceSeq: "conn1:44",
      row: {
        id,
        occurrenceId: id,
        messageId: "m_noop_1",
        role: "agent",
        when: 100,
        text: "No response requested.",
        sourceSeq: "conn1:44",
        settled: true,
      },
    });
    expect(isRowMarkdownSettled(store.getSnapshot("planner"), id)).toBe(true);
    expect(store.getSnapshot("planner").rows.get(id)?.turnEnded).toBeUndefined();

    // RUN_FINISHED emits an attested upsert with both settled=true and turnEnded=true at the same sourceSeq.
    store.apply({
      session: "planner",
      op: "upsert",
      row: {
        id,
        occurrenceId: id,
        messageId: "m_noop_1",
        role: "agent",
        when: 100,
        text: "No response requested.",
        sourceSeq: "conn1:44",
        settled: true,
        turnEnded: true,
      },
    });
    expect(store.getSnapshot("planner").rows.get(id)?.turnEnded).toBe(true);
    expect(isRowMarkdownSettled(store.getSnapshot("planner"), id)).toBe(true);

    // An equal-content snapshot missing turnEnded does not regress turnEnded.
    store.seed(
      "planner",
      [
        {
          id,
          occurrenceId: id,
          messageId: "m_noop_1",
          role: "agent",
          when: 100,
          text: "No response requested.",
          sourceSeq: "conn1:44",
          settled: true,
        },
      ],
      false,
      store.getSnapshot("planner").revision,
    );
    expect(store.getSnapshot("planner").rows.get(id)?.turnEnded).toBe(true);
    expect(isRowMarkdownSettled(store.getSnapshot("planner"), id)).toBe(true);
  });

  it("never inherits turnEnded across different source versions or unstamped legacy rows with matching ID/body", () => {
    const store = new NexusSessionStreamStore();
    const reusedId = "legacy-msg-reused";

    // Active turn emits a newer settled text item reusing an older ID and no-op-looking prefix body.
    store.apply({
      session: "planner",
      op: "upsert",
      sourceSeq: "conn1:200",
      row: {
        id: reusedId,
        messageId: reusedId,
        role: "agent",
        when: 200,
        text: "No response requested.",
        sourceSeq: "conn1:200",
        settled: true,
      },
    });
    expect(isRowMarkdownSettled(store.getSnapshot("planner"), reusedId)).toBe(true);
    expect(store.getSnapshot("planner").rows.get(reusedId)?.turnEnded).toBeUndefined();

    // Older history snapshot arrives carrying turnEnded=true for the SAME ID/body at an OLDER sourceSeq.
    store.seed(
      "planner",
      [
        {
          id: reusedId,
          messageId: reusedId,
          role: "agent",
          when: 100,
          text: "No response requested.",
          sourceSeq: "conn1:100",
          settled: true,
          turnEnded: true,
        },
      ],
      false,
      store.getSnapshot("planner").revision,
    );
    expect(store.getSnapshot("planner").rows.get(reusedId)?.sourceSeq).toBe("conn1:200");
    expect(store.getSnapshot("planner").rows.get(reusedId)?.turnEnded).toBeUndefined();

    // End-to-end chat contract check: because the newer row did not inherit old
    // turnEnded, its no-op-looking prefix stays visible while the active turn is inFlight.
    const liveRow = store.getSnapshot("planner").rows.get(reusedId)!;
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "session",
      target: "planner",
      operatorName: "me",
      claudeSession: true,
      onSubmit: async () => {},
      rows: [
        {
          key: reusedId,
          author: "planner",
          authorKind: "agent",
          sessionId: "planner",
          when: liveRow.when,
          summary: liveRow.text,
          body: liveRow.text,
          mine: false,
          presence: "online",
          markdownSettled: isRowMarkdownSettled(store.getSnapshot("planner"), reusedId),
          ...(liveRow.turnEnded === true ? { liveTurnEnded: true } : {}),
        },
      ],
      inFlight: true,
    });
    expect(contract.core.transcript.rows.map((r) => r.id)).toEqual([reusedId]);

    // Unstamped legacy row held across an in-flight bootstrap snapshot (no occurrenceId, no sourceSeq)
    // must never inherit turnEnded by text equality alone.
    const legacyId = "legacy-unstamped";
    const legacyBootRev = store.getSnapshot("planner").revision;
    store.apply({
      session: "planner",
      op: "upsert",
      row: {
        id: legacyId,
        messageId: legacyId,
        role: "agent",
        when: 300,
        text: "No response requested.",
        settled: true,
      },
    });
    store.seed(
      "planner",
      [
        {
          id: legacyId,
          messageId: legacyId,
          role: "agent",
          when: 250,
          text: "No response requested.",
          settled: true,
          turnEnded: true,
        },
      ],
      false,
      legacyBootRev,
    );
    expect(store.getSnapshot("planner").rows.get(legacyId)?.when).toBe(300);
    expect(store.getSnapshot("planner").rows.get(legacyId)?.turnEnded).toBeUndefined();

    // Same-ledger exact-version snapshot (matching occurrenceId + sourceSeq + canonical content) DOES carry turnEnded
    // onto a held row during bootstrap.
    const exactId = "occ-exact-match";
    const exactBootRev = store.getSnapshot("planner").revision;
    store.apply({
      session: "planner",
      op: "upsert",
      sourceSeq: "conn1:310",
      row: {
        id: exactId,
        occurrenceId: exactId,
        messageId: "m_exact",
        role: "agent",
        when: 310,
        text: "No response requested.",
        sourceSeq: "conn1:310",
        settled: true,
      },
    });
    store.seed(
      "planner",
      [
        {
          id: exactId,
          occurrenceId: exactId,
          messageId: "m_exact",
          role: "agent",
          when: 310,
          text: "No response requested.",
          sourceSeq: "conn1:310",
          settled: true,
          turnEnded: true,
        },
      ],
      false,
      exactBootRev,
    );
    expect(store.getSnapshot("planner").rows.get(exactId)?.turnEnded).toBe(true);
  });

  it("forceClearIdle clears stale turnActive under Unknown or NativeOpen observation while keeping delayed RUN_STARTED blocked on VerifiedIdle", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("drafter", "s_drafter");
    store.apply({
      session: "drafter",
      runtimeSessionId: "s_drafter",
      op: "queue_snapshot",
      queueSequence: 1,
      queueRevision: 1,
      observation: {
        sessionId: "s_drafter",
        state: "nativeOpen",
        owner: "acp-1",
        revision: 1,
        steerCapability: "native_steer",
      },
    });
    expect(store.getSnapshot("drafter").turnActive).toBe(true);

    // Daemon restart moves observation to Unknown; stale turnActive was still true.
    store.apply({
      session: "drafter",
      runtimeSessionId: "s_drafter",
      op: "queue_snapshot",
      queueSequence: 2,
      queueRevision: 2,
      observation: {
        sessionId: "s_drafter",
        state: "unknown",
        owner: "acp-2",
        revision: 1,
        steerCapability: "native_steer",
      },
    });
    expect(store.getSnapshot("drafter").turnActive).toBe(true);

    // Explicit forceClearIdle (interrupt reason="idle" or ACTIVE_TURN_REQUIRED) clears stale busy
    // under Unknown observation and upgrades observation to verifiedIdle.
    store.apply({
      session: "drafter",
      runtimeSessionId: "s_drafter",
      op: "turn_active",
      turnActive: false,
      turnEndObserved: true,
      forceClearIdle: true,
    });
    expect(store.getSnapshot("drafter").turnActive).toBe(false);
    expect(store.getSnapshot("drafter").observation?.state).toBe("verifiedIdle");

    // Explicit forceClearIdle clears even a stale nativeOpen observation and upgrades to verifiedIdle.
    store.apply({
      session: "drafter",
      runtimeSessionId: "s_drafter",
      op: "queue_snapshot",
      queueSequence: 3,
      queueRevision: 3,
      observation: {
        sessionId: "s_drafter",
        state: "nativeOpen",
        owner: "acp-2",
        revision: 2,
        steerCapability: "native_steer",
      },
    });
    expect(store.getSnapshot("drafter").turnActive).toBe(true);
    store.apply({
      session: "drafter",
      runtimeSessionId: "s_drafter",
      op: "turn_active",
      turnActive: false,
      turnEndObserved: false,
      forceClearIdle: true,
    });
    expect(store.getSnapshot("drafter").turnActive).toBe(false);
    expect(store.getSnapshot("drafter").observation?.state).toBe("verifiedIdle");

    // Delayed bare RUN_STARTED must still never reopen a VerifiedIdle lane.
    store.apply({
      session: "drafter",
      runtimeSessionId: "s_drafter",
      op: "turn_active",
      turnActive: true,
      turnEndObserved: true,
    });
    expect(store.getSnapshot("drafter").turnActive).toBe(false);
  });
});
