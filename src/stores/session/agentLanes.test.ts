import { afterEach, describe, expect, it } from "vitest";
import {
  ingestAgentLaneFact,
  removeLane,
  resetAgentLanesForTests,
  upsertLane,
  type SessionLaneMap,
} from "./agentLanes";
import {
  SESSION_AGENT_LANE_REMOVED_FACT,
  SESSION_AGENT_LANE_STATUS_CHANGED_FACT,
  SESSION_AGENT_LANE_UPSERTED_FACT,
} from "@/lib/protocol";

afterEach(() => resetAgentLanesForTests());

describe("upsertLane", () => {
  it("creates a lane entry from an upserted fact payload", () => {
    const lanes = upsertLane(
      {},
      {
        agent_id: "pager",
        task_id: "s1:pager",
        role: "auxiliary",
        lifecycle: "resident",
        status: "ready",
        is_main: false,
        parent_agent_id: "main",
      },
      100,
    );
    expect(lanes.pager).toMatchObject({
      agentId: "pager",
      taskId: "s1:pager",
      role: "auxiliary",
      lifecycle: "resident",
      status: "ready",
      isMain: false,
      parentAgentId: "main",
      updatedAt: 100,
    });
  });

  it("merges partial status-changed payloads over the previous entry", () => {
    const initial = upsertLane(
      {},
      { agent_id: "pager", role: "auxiliary", status: "ready", is_main: false },
      100,
    );
    const updated = upsertLane(
      initial,
      { agent_id: "pager", status: "running" },
      200,
    );
    expect(updated.pager).toMatchObject({
      role: "auxiliary",
      status: "running",
      updatedAt: 200,
    });
  });

  it("ignores payloads without an agent_id", () => {
    const lanes: SessionLaneMap = {};
    expect(upsertLane(lanes, { status: "running" }, 1)).toBe(lanes);
  });
});

describe("removeLane", () => {
  it("drops the lane and returns the same map for unknown ids", () => {
    const lanes = upsertLane({}, { agent_id: "pager", status: "ready" }, 1);
    expect(removeLane(lanes, { agent_id: "pager" }).pager).toBeUndefined();
    expect(removeLane(lanes, { agent_id: "ghost" })).toBe(lanes);
  });
});

describe("ingestAgentLaneFact", () => {
  it("keys lanes by session and handles the full fact lifecycle", () => {
    ingestAgentLaneFact(SESSION_AGENT_LANE_UPSERTED_FACT, {
      session_id: "s1",
      agent_id: "main",
      role: "main",
      status: "ready",
      is_main: true,
    });
    ingestAgentLaneFact(SESSION_AGENT_LANE_STATUS_CHANGED_FACT, {
      session_id: "s1",
      agent_id: "main",
      status: "running",
    });
    ingestAgentLaneFact(SESSION_AGENT_LANE_REMOVED_FACT, {
      session_id: "s1",
      agent_id: "main",
    });
    // ingestion without session_id is a no-op
    ingestAgentLaneFact(SESSION_AGENT_LANE_UPSERTED_FACT, { agent_id: "x" });
  });
});
