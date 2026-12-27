import { describe, expect, it } from "vitest";
import { NexusSessionStreamStore } from "./sessionStreamStore";

const SESSION = "gw::a_drafter::s_drafter";

describe("retire completed sequence=0 queued prompts after queue-lane drop/reattach", () => {
  it("retires a local queued (sequence=0) command when an authoritative post-send queue_snapshot omits it", () => {
    const store = new NexusSessionStreamStore();

    // Baseline queue_snapshot before send (seq 39197)
    store.applyBatch([
      {
        session: SESSION,
        op: "queue_snapshot",
        runtimeSessionId: "s_drafter",
        queueSequence: 39197,
        queueRevision: 1,
        commands: [],
      },
    ]);

    // HTTP 202 prompt acceptance inserts a local queued command with sequence=0
    store.applyBatch([
      {
        session: SESSION,
        op: "queue_transition",
        runtimeSessionId: "s_drafter",
        correlationCurrent: true,
        command: {
          commandId: "cmd_725ec803",
          clientMessageId: "lens:nexus:Drafter:mxptu80z:t26f6gal",
          sessionId: "s_drafter",
          text: "As much as I like the schedule of projects...",
          state: "queued",
          createdAt: 1797407205030,
          correlationOwned: true,
        },
      },
    ]);
    expect(store.getSnapshot(SESSION).queueCommands.has("cmd_725ec803")).toBe(true);

    // A stale in-flight snapshot at the pre-send sequence (39197) must NOT wipe it prematurely
    store.applyBatch([
      {
        session: SESSION,
        op: "queue_snapshot",
        runtimeSessionId: "s_drafter",
        queueSequence: 39197,
        queueRevision: 1,
        commands: [],
      },
    ]);
    expect(store.getSnapshot(SESSION).queueCommands.has("cmd_725ec803")).toBe(true);

    // Queue lane drops/reattaches and delivers an authoritative post-send snapshot (seq 39201, commands: [])
    store.applyBatch([
      {
        session: SESSION,
        op: "queue_snapshot",
        runtimeSessionId: "s_drafter",
        queueSequence: 39201,
        queueRevision: 4,
        commands: [],
      },
    ]);
    expect(store.getSnapshot(SESSION).queueCommands.has("cmd_725ec803")).toBe(false);
  });

  it("retires a local queued (sequence=0) command immediately when PACT pact_recorded arrives", () => {
    const store = new NexusSessionStreamStore();

    store.applyBatch([
      {
        session: SESSION,
        op: "queue_transition",
        runtimeSessionId: "s_drafter",
        correlationCurrent: true,
        command: {
          commandId: "cmd_pact_done",
          clientMessageId: "cmsg_pact_done",
          sessionId: "s_drafter",
          text: "already in context",
          state: "queued",
          createdAt: 1797407205030,
          correlationOwned: true,
        },
      },
    ]);
    expect(store.getSnapshot(SESSION).queueCommands.has("cmd_pact_done")).toBe(true);

    store.applyBatch([
      {
        session: SESSION,
        op: "delivery_status",
        delivery: {
          kind: "pact_recorded",
          tier: "pact",
          state: "in_context",
          sessionId: "s_drafter",
          clientMessageId: "cmsg_pact_done",
          ts: 1797407206000,
        },
      },
    ]);
    expect(store.getSnapshot(SESSION).queueCommands.has("cmd_pact_done")).toBe(false);
  });
});
