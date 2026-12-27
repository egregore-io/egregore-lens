import { describe, expect, it } from "vitest";
import {
  applyControlResolution,
  markAnswering,
  pruneResolvedEntries,
  upsertControlRequest,
  type ControlRequestEntry,
} from "./controlRequests";

const BASE_REQUEST = {
  kind: "control.request",
  purpose: "task_wait",
  request_id: "req-1",
  target_id: "task-1",
  audience: "both",
  status: "active",
  metadata: { tool_name: "shell", task_id: "task-1" },
  allowed_actions: ["wait", "read", "background", "cancel"],
  instructions: "shell has been running for 30s",
  session_id: "session-1",
};

describe("upsertControlRequest", () => {
  it("normalizes a request payload into an entry", () => {
    const entries = upsertControlRequest([], BASE_REQUEST, 1_000);
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.requestId).toBe("req-1");
    expect(entry.key).toBe(JSON.stringify(["session-1", "task_wait", "task-1"]));
    expect(entry.allowedActions).toEqual(["wait", "read", "background", "cancel"]);
    expect(entry.sessionId).toBe("session-1");
    expect(entry.resolution).toBeNull();
  });

  it("replaces a re-raised request for the same (purpose, target)", () => {
    // task_wait re-raises on a cadence with a NEW request_id.
    const first = upsertControlRequest([], BASE_REQUEST, 1_000);
    const second = upsertControlRequest(
      first,
      { ...BASE_REQUEST, request_id: "req-2" },
      2_000,
    );
    expect(second).toHaveLength(1);
    expect(second[0]!.requestId).toBe("req-2");
  });

  it("keeps requests for different targets side by side", () => {
    const first = upsertControlRequest([], BASE_REQUEST, 1_000);
    const second = upsertControlRequest(
      first,
      { ...BASE_REQUEST, request_id: "req-9", target_id: "task-2" },
      1_500,
    );
    expect(second).toHaveLength(2);
  });

  it("keeps audience=both task_wait requests with their live output_tail", () => {
    // The running-task card: task_wait is minted audience="both" so the user
    // sees it while the model answers it; the peek rides in output_tail.
    const entries = upsertControlRequest(
      [],
      {
        ...BASE_REQUEST,
        purpose: "task_wait",
        audience: "both",
        metadata: { command: "sleep 50", output_tail: "line 1\nline 2" },
      },
      1_000,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]!.purpose).toBe("task_wait");
    expect(entries[0]!.metadata.output_tail).toBe("line 1\nline 2");
  });

  it("keeps model-audience requests visible (audience gates answering, not seeing)", () => {
    // Hard rule: every control request surfaces in the UI. audience only decides
    // who may ANSWER — the card renders read-only when audience is "model".
    const entries = upsertControlRequest(
      [],
      { ...BASE_REQUEST, audience: "model" },
      1_000,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]!.audience).toBe("model");
  });

  it("ignores payloads without request ids", () => {
    expect(
      upsertControlRequest([], { ...BASE_REQUEST, request_id: null }, 1_000),
    ).toHaveLength(0);
  });
});

describe("applyControlResolution", () => {
  it("marks the matching entry resolved with provenance", () => {
    const entries = upsertControlRequest([], BASE_REQUEST, 1_000);
    const resolved = applyControlResolution(
      entries,
      {
        kind: "control.resolved",
        request_id: "req-1",
        action: "background",
        source: "agent:main",
        success: true,
      },
      2_000,
    );
    expect(resolved[0]!.resolution).toEqual({
      action: "background",
      source: "agent:main",
      success: true,
      note: null,
      resolvedAt: 2_000,
    });
  });

  it("does not overwrite an existing resolution (first answer wins)", () => {
    let entries = upsertControlRequest([], BASE_REQUEST, 1_000);
    entries = applyControlResolution(
      entries,
      { request_id: "req-1", action: "wait", source: "user:host", success: true },
      2_000,
    );
    entries = applyControlResolution(
      entries,
      { request_id: "req-1", action: "cancel", source: "agent:main", success: true },
      3_000,
    );
    expect(entries[0]!.resolution!.action).toBe("wait");
    expect(entries[0]!.resolution!.source).toBe("user:host");
  });

  it("ignores resolutions for unknown requests", () => {
    const entries = upsertControlRequest([], BASE_REQUEST, 1_000);
    const next = applyControlResolution(
      entries,
      { request_id: "req-unknown", action: "read", success: true },
      2_000,
    );
    expect(next[0]!.resolution).toBeNull();
  });
});

describe("pruneResolvedEntries", () => {
  it("drops resolved entries after the ttl, keeps active ones", () => {
    let entries: ControlRequestEntry[] = upsertControlRequest(
      [],
      BASE_REQUEST,
      1_000,
    );
    entries = upsertControlRequest(
      entries,
      { ...BASE_REQUEST, request_id: "req-2", target_id: "task-2" },
      1_000,
    );
    entries = applyControlResolution(
      entries,
      { request_id: "req-1", action: "cancel", success: true },
      2_000,
    );
    const pruned = pruneResolvedEntries(entries, 2_000 + 10_000, 6_000);
    expect(pruned).toHaveLength(1);
    expect(pruned[0]!.requestId).toBe("req-2");
  });
});

describe("markAnswering", () => {
  it("flags only the matching unresolved entry", () => {
    const entries = upsertControlRequest([], BASE_REQUEST, 1_000);
    const marked = markAnswering(entries, "req-1", true);
    expect(marked[0]!.answering).toBe(true);
    const unmarked = markAnswering(marked, "req-1", false);
    expect(unmarked[0]!.answering).toBe(false);
  });
});
