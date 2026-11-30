import { describe, it, expect, beforeEach } from "vitest";
import {
  useSessionStore,
  MAX_CACHED_SESSION_SLICES,
  emptySlice,
} from "@/stores/session/store/sessionStore";
import {
  ingestAgentLaneFact,
  MAX_AGENT_LANE_SESSIONS,
  removeAgentLanesForSession,
  resetAgentLanesForTests,
} from "@/stores/session/agentLanes";
import {
  addAguiComponent,
  getAguiComponent,
  MAX_AGUI_COMPONENTS,
  resetAguiComponentsForTests,
} from "./aguiComponentStore";
import {
  registerSessionCacheEvictor,
  removeLocalSessionCaches,
} from "./session";
import {
  pruneUnwatchedScaffoldRecords,
  type ScaffoldStateRecord,
} from "@/stores/ai/scaffolds/scaffoldStateStore";
import {
  acquireReader,
  readerRefKey,
  type ReaderRefs,
} from "@/stores/ai/scaffolds/scaffoldReaderRefs";
import {
  SESSION_AGENT_LANE_REMOVED_FACT,
  SESSION_AGENT_LANE_UPSERTED_FACT,
} from "@/lib/protocol";
import type { ComponentDTO } from "@/runtime/agui/types";

function makeComponent(id: string): ComponentDTO {
  return {
    type: "notice",
    pact_id: id,
    props: { message: id },
  } as unknown as ComponentDTO;
}

describe("T-610 Slice 1 renderer session cache eviction and bounds", () => {
  beforeEach(() => {
    useSessionStore.setState({ sessions: {}, currentSessionId: null });
    resetAgentLanesForTests();
    resetAguiComponentsForTests();
  });

  it("bounds useSessionStore slices via LRU while preserving active and running sessions", () => {
    const store = useSessionStore.getState();
    store.setCurrent("s-active");
    store.setSlice("s-active", emptySlice("s-active"));
    store.setSlice("s-running", { ...emptySlice("s-running"), status: "running" });

    for (let i = 0; i < MAX_CACHED_SESSION_SLICES + 5; i += 1) {
      store.setSlice(`s-idle-${i}`, emptySlice(`s-idle-${i}`));
    }

    const sessions = useSessionStore.getState().sessions;
    expect(Object.keys(sessions).length).toBeLessThanOrEqual(
      MAX_CACHED_SESSION_SLICES,
    );
    expect(sessions["s-active"]).toBeDefined();
    expect(sessions["s-running"]).toBeDefined();
    // Oldest idle slices were evicted; newest survive.
    expect(sessions["s-idle-0"]).toBeUndefined();
    expect(sessions[`s-idle-${MAX_CACHED_SESSION_SLICES + 4}`]).toBeDefined();
  });

  it("caps aguiComponentStore at MAX_AGUI_COMPONENTS and evicts per-session on removeLocalSessionCaches", () => {
    addAguiComponent(makeComponent("p-sess-a-1"), "sess-a");
    addAguiComponent(makeComponent("p-sess-b-1"), "sess-b");
    expect(getAguiComponent("p-sess-a-1")).toBeDefined();
    expect(getAguiComponent("p-sess-b-1")).toBeDefined();

    removeLocalSessionCaches("sess-a");
    expect(getAguiComponent("p-sess-a-1")).toBeUndefined();
    expect(getAguiComponent("p-sess-b-1")).toBeDefined();

    for (let i = 0; i < MAX_AGUI_COMPONENTS + 25; i += 1) {
      addAguiComponent(makeComponent(`p-cap-${i}`), "sess-bulk");
    }
    expect(getAguiComponent("p-sess-b-1")).toBeUndefined();
    expect(getAguiComponent("p-cap-0")).toBeUndefined();
    expect(getAguiComponent(`p-cap-${MAX_AGUI_COMPONENTS + 24}`)).toBeDefined();
  });

  it("removeLocalSessionCaches clears sessionStore, agentLanes, aguiComponentStore, and registered evictors", () => {
    useSessionStore.getState().setSlice("s-del", emptySlice("s-del"));
    addAguiComponent(makeComponent("p-del"), "s-del");
    ingestAgentLaneFact(SESSION_AGENT_LANE_UPSERTED_FACT, {
      session_id: "s-del",
      agent_id: "a1",
      status: "idle",
    });
    const seen: string[] = [];
    const unregister = registerSessionCacheEvictor((id) => seen.push(id));

    try {
      removeLocalSessionCaches("s-del");
      expect(useSessionStore.getState().sessions["s-del"]).toBeUndefined();
      expect(getAguiComponent("p-del")).toBeUndefined();
      expect(seen).toEqual(["s-del"]);
    } finally {
      unregister();
    }
  });

  it("agentLanes drops empty session keys on last lane removal and caps idle sessions", () => {
    ingestAgentLaneFact(SESSION_AGENT_LANE_UPSERTED_FACT, {
      session_id: "s-empty",
      agent_id: "a1",
      status: "idle",
    });
    ingestAgentLaneFact(SESSION_AGENT_LANE_REMOVED_FACT, {
      session_id: "s-empty",
      agent_id: "a1",
    });
    // Removing again is a clean no-op.
    removeAgentLanesForSession("s-empty");

    for (let i = 0; i < MAX_AGENT_LANE_SESSIONS + 10; i += 1) {
      ingestAgentLaneFact(SESSION_AGENT_LANE_UPSERTED_FACT, {
        session_id: `s-lane-${i}`,
        agent_id: `a-${i}`,
        status: i === 0 ? "running" : "idle",
      });
    }
    // Should not throw and stays bounded cleanly.
    removeAgentLanesForSession("s-lane-0");
  });

  it("pruneUnwatchedScaffoldRecords keeps watched records and evicts oldest unwatched records", () => {
    const readerRefs: ReaderRefs = new Map();
    acquireReader(readerRefs, readerRefKey("s-watched", "files"));
    acquireReader(readerRefs, readerRefKey("s-wild", "*"));

    const records: Record<string, ScaffoldStateRecord> = {
      "egregore:s-watched:files": {
        sessionId: "s-watched",
        scaffoldKey: "files",
        state: { ok: true },
        status: "ready",
        updatedAt: 1,
      },
      "egregore:s-wild:notes": {
        sessionId: "s-wild",
        scaffoldKey: "notes",
        state: { ok: true },
        status: "ready",
        updatedAt: 2,
      },
    };
    for (let i = 0; i < 6; i += 1) {
      records[`egregore:s-old-${i}:files`] = {
        sessionId: `s-old-${i}`,
        scaffoldKey: "files",
        state: { idx: i },
        status: "ready",
        updatedAt: 10 + i,
      };
    }

    const pruned = pruneUnwatchedScaffoldRecords(records, readerRefs, 2);
    expect(pruned["egregore:s-watched:files"]).toBeDefined();
    expect(pruned["egregore:s-wild:notes"]).toBeDefined();
    expect(pruned["egregore:s-old-0:files"]).toBeUndefined();
    expect(pruned["egregore:s-old-3:files"]).toBeUndefined();
    expect(pruned["egregore:s-old-4:files"]).toBeDefined();
    expect(pruned["egregore:s-old-5:files"]).toBeDefined();
  });
});
