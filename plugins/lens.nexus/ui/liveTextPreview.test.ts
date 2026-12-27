import { afterEach, expect, it, vi } from "vitest";
import { LiveTextPreviews } from "./liveTextPreview";
import { NexusSessionStreamStore } from "./sessionStreamStore";

afterEach(() => { vi.useRealTimers(); });

function mounted() {
  const stream = new NexusSessionStreamStore();
  const previews = new LiveTextPreviews();
  const unsubscribe = previews.subscribe("chat", () => {});
  const send = (delta: string, offset = 0, id = "step") =>
    previews.receive("chat", { id, delta, offset }, stream);
  const read = () => previews.get("chat")?.text;
  const answer = (id: string, text: string, channel?: "reasoning") =>
    stream.applyBatch([{ op: "upsert", session: "chat", row: { id, role: "agent", text, when: 1, channel } }]);
  return { stream, previews, send, read, answer, unsubscribe };
}

it("keeps code point offsets and drops partial or expired text without resuming mid-step", () => {
  vi.useFakeTimers();
  const { send, read, stream } = mounted();
  send("🌱");
  send(" hello", 1);
  expect(read()).toBe("🌱 hello");
  expect(stream.getSnapshot("chat").rows.size).toBe(0);
  expect(stream.getSnapshot("chat").turnActive).toBe(false);
  send("gap", 10);
  expect(read()).toBeUndefined();
  send("next", 0, "second");
  vi.advanceTimersByTime(8100);
  send(" stale", 4, "second");
  expect(read()).toBeUndefined();
});

it("replaces on real agent content without any clear or with a late clear", () => {
  const { previews, stream, send, read, answer } = mounted();
  send("provisional");
  answer("thinking", "ignore", "reasoning");
  answer("final", "");
  expect(read()).toBe("provisional");
  answer("final", "edited");
  expect(read()).toBeUndefined();
  send("second", 0, "new");
  previews.receive("chat", { id: "step", messageId: "final" }, stream);
  expect(read()).toBe("second");
  previews.reset();
  expect(read()).toBeUndefined();
});

it("ignores unmounted lanes, isolates mounted lanes and forgets the last subscriber", () => {
  const { previews, stream, send, read, unsubscribe } = mounted();
  previews.receive("other", { id: "step", delta: "secret", offset: 0 }, stream);
  expect(previews.get("other")).toBeNull();
  send("first");
  unsubscribe();
  expect(read()).toBeUndefined();
  previews.subscribe("chat", () => {});
  send(" tail", 5);
  expect(read()).toBeUndefined();
});

it("ignores prepended history and swaps when a saved text hook wins the race", () => {
  const { stream, send, read, answer } = mounted();
  answer("anchor", "old");
  send("new");
  const baseline = stream.getSnapshot("chat");
  const anchor = baseline.rows.get("anchor")!;
  const rows = new Map([
    ["older", { ...anchor, id: "older", text: "older" }],
    ["anchor", anchor],
  ]);
  vi.spyOn(stream, "getSnapshot").mockReturnValue({ ...baseline, rows });
  stream.touchLane("chat");
  expect(read()).toBe("new");
  rows.set("saved", {
    ...anchor, id: "saved", role: "evidence", evidence: {
      binding: { gateway: "local", agentId: "a", sessionId: "s" }, recordingId: "rec",
      nativeVersion: { fileIdentity: "file", branchId: "main", revision: 1 }, kind: "text", label: "text",
      entry: { revision: 1, ordinal: 0, branch_id: "main", record: { schema: "nexus.recording.hook.v1", payload: {
        event: { document: { kind: "text", data: { itemId: "msg", text: "new" } } },
      } } },
    },
  });
  stream.touchLane("chat");
  expect(read()).toBeUndefined();
});
