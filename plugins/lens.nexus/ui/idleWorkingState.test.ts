import { describe, expect, it } from "vitest";
import { buildCodexTurns } from "@/ui/features/chat/history/turnBuilder";
import { NexusSessionStreamStore, type NexusTurnObservation } from "./sessionStreamStore";

function lane() {
  const store = new NexusSessionStreamStore();
  store.bindRuntimeSession("one", "s_one");
  const observe = (state: NexusTurnObservation["state"], revision: number) => store.apply({
    session: "one", op: "queue_snapshot", queueSequence: 1,
    observation: { sessionId: "s_one", state, owner: "native-A", revision, steerCapability: "none" },
  });
  const thinking = () => buildCodexTurns({
    ready: true, bootError: null, hasItems: true,
    inFlight: store.getSnapshot("one").turnActive,
    groupedStream: [{ id: "tools", kind: "tool_call_group", calls: [{
      id: "tool", kind: "tool_call", name: "nexus", params: {}, status: "done", timestamp: 1,
    }] }],
  }).some(turn => turn.kind === "turn" && turn.items.some(item => item.kind === "thinking"));
  return { store, observe, thinking };
}

describe("T-126 native activity owns working dots", () => {
  it.each(["turn_active", "lane_state"] as const)("ignores a late bare %s after native idle on a tool-only turn", op => {
    const { store, observe, thinking } = lane();
    observe("nativeOpen", 1);
    expect(thinking()).toBe(true); // A finished tool alone cannot finish its turn.
    observe("verifiedIdle", 2); // No RUN_FINISHED or assistant text is required.
    expect(thinking()).toBe(false);
    const ended = store.getSnapshot("one").turnEndRevision;
    const readCurrent = store.captureActivityRead("one");
    store.apply({ session: "one", op, turnActive: true });
    store.apply({ session: "one", op: "turn_active", turnActive: false });
    expect(thinking()).toBe(false);
    expect(store.getSnapshot("one").turnEndRevision).toBe(ended);
    expect(readCurrent()).toBe(true); // An ignored bracket cannot veto a native read.
    observe("nativeOpen", 3);
    expect(thinking()).toBe(true); // A real next turn still restarts the indicator.
    observe("verifiedIdle", 2);
    store.apply({ session: "one", op: "turn_active", turnActive: false });
    expect(thinking()).toBe(true); // Old idle/end cannot finish the new turn.
  });

  it("does not turn missing or unknown evidence into idle", () => {
    const { store, observe, thinking } = lane();
    observe("nativeOpen", 1);
    observe("unknown", 2);
    store.apply({ session: "one", op: "turn_active", turnActive: false });
    expect(thinking()).toBe(true);
    observe("verifiedIdle", 3);
    expect(thinking()).toBe(false);
  });

  it("keeps legacy bracket activity on an ownerless lane", () => {
    const { store, thinking } = lane();
    store.apply({ session: "one", op: "turn_active", turnActive: true });
    expect(thinking()).toBe(true);
    store.apply({ session: "one", op: "turn_active", turnActive: false });
    expect(thinking()).toBe(false);
  });

  it("cannot clear another lane or use a foreign session's idle", () => {
    const { store, observe, thinking } = lane();
    observe("nativeOpen", 1);
    store.apply({ session: "other", op: "turn_active", turnActive: true });
    store.apply({ session: "one", op: "queue_snapshot", observation: {
      sessionId: "foreign", state: "verifiedIdle", owner: "native-A", revision: 9, steerCapability: "none",
    } });
    expect(thinking()).toBe(true);
    observe("verifiedIdle", 2);
    expect(thinking()).toBe(false);
    expect(store.getSnapshot("other").turnActive).toBe(true);
  });
});
