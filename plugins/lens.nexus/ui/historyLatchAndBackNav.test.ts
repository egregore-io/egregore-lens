import { afterEach, describe, expect, it, vi } from "vitest";
import { isTransientHistoryReadError, NexusUi } from "./runtime";

describe("transient history read latch & back-navigation history recovery", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("treats SQLite database is locked and invalid bearer token as transient history read errors", () => {
    expect(isTransientHistoryReadError(new Error("sqlite3.OperationalError: database is locked"))).toBe(true);
    expect(isTransientHistoryReadError(new Error("SQLITE_BUSY: database is locked"))).toBe(true);
    expect(isTransientHistoryReadError(new Error("Gateway returned HTTP 401: invalid bearer token"))).toBe(true);
    expect(isTransientHistoryReadError(new Error("401 Unauthorized"))).toBe(true);
    expect(isTransientHistoryReadError(new Error("HTTP 403 Forbidden: permission denied"))).toBe(false);
  });

  it("auto-retries durable history hydration after a transient database is locked failure on back-navigation remount", async () => {
    vi.useFakeTimers();
    let transcriptCalls = 0;
    const authority = {
      gatewayUrl: "http://127.0.0.1:4100",
      agentId: "a_drafter",
      sessionId: "s_drafter",
    };
    const savedRow = {
      id: "saved-1",
      role: "assistant",
      from: "Drafter",
      when: 1000,
      text: "Older saved message before back-navigation",
      evidence: {
        binding: { gateway: authority.gatewayUrl, agentId: authority.agentId, sessionId: authority.sessionId },
        recordingId: "rec-1",
        nativeVersion: { fileIdentity: "file-1", branchId: "b-1", revision: 1 },
        entry: {
          revision: 1,
          ordinal: 1,
          branch_id: "b-1",
          record: { schema: "nexus.recording.hook.v1", payload: { event: { document: { kind: "assistant_text", data: { text: "Older saved message before back-navigation" } } } } },
        },
        kind: "assistant_text",
        label: "Assistant",
      },
    };
    const tailRow = {
      id: "live-2",
      role: "assistant",
      from: "Drafter",
      when: 2000,
      text: "New live message after back-navigation",
    };

    const listeners = new Map<string, (payload: unknown) => void>();
    const ctx = {
      pluginId: "lens.nexus",
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") {
            return {
              connected: true,
              gatewayUrl: authority.gatewayUrl,
              recordingMode: "gateway",
              writeAuthenticated: true,
              localOperatorName: "Supervisor",
              localOperatorProject: "default",
              sourceGeneration: "gen-1",
            };
          }
          if (verb === "members") {
            return {
              members: [{
                name: "Drafter",
                agentId: authority.agentId,
                sessionId: authority.sessionId,
                kind: "agent",
                online: true,
              }],
            };
          }
          if (verb === "runtimes") return { runtimes: [] };
          if (verb === "threads") return { threads: [] };
          if (verb === "queue_snapshot") return { commands: [], revision: 1, sequence: 1 };
          if (verb === "observe_tail") return { events: [tailRow], live: true, activityLive: true };
          if (verb === "session_transcript") {
            transcriptCalls += 1;
            if (transcriptCalls === 1) {
              throw new Error("sqlite3.OperationalError: database is locked");
            }
            return {
              events: [savedRow],
              has_before: true,
              has_after: false,
              before_cursor: { row_id: "saved-1", seq: 1 },
              after_cursor: { row_id: "saved-1", seq: 1 },
              head_root_id: "file-1",
              head_revision: 1,
            };
          }
          return {};
        }),
      },
      events: {
        on: vi.fn((name: string, fn: (payload: unknown) => void) => {
          listeners.set(name, fn);
          return () => listeners.delete(name);
        }),
      },
      fail: vi.fn(),
      notify: vi.fn(),
      settings: { get: vi.fn(), set: vi.fn(), subscribe: vi.fn(() => () => {}) },
    } as never;

    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const release = ui.retainSessionObserver("Drafter", authority.sessionId, authority);
      const laneKey = ui.sessionLaneKey("Drafter", authority);

      // First hydration hits transient "database is locked" while observe_tail returns only the live tail.
      await expect(
        ui.bootstrapSession("Drafter", authority.sessionId, true, authority),
      ).rejects.toThrow(/database is locked/i);
      expect(transcriptCalls).toBe(1);
      expect(ui.sessionStream.getSnapshot(laneKey).hasBefore).toBe(false);

      // Advance past the 2s bounded transient retry cooldown: older saved history auto-hydrates without reload.
      await vi.advanceTimersByTimeAsync(2_100);
      expect(transcriptCalls).toBe(2);
      const snap = ui.sessionStream.getSnapshot(laneKey);
      expect(snap.hasBefore).toBe(true);
      expect([...snap.rows.values()].some((r) => r.text === "Older saved message before back-navigation")).toBe(true);

      release();
    } finally {
      ui.dispose();
    }
  });

  it("caps persistent transient history auto-retries with exponential backoff instead of looping forever", async () => {
    vi.useFakeTimers();
    let transcriptCalls = 0;
    const authority = {
      gatewayUrl: "http://127.0.0.1:4100",
      agentId: "a_drafter",
      sessionId: "s_drafter_cap",
    };

    const ctx = {
      pluginId: "lens.nexus",
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") {
            return {
              connected: true,
              gatewayUrl: authority.gatewayUrl,
              recordingMode: "gateway",
              writeAuthenticated: true,
              localOperatorName: "Supervisor",
              localOperatorProject: "default",
              sourceGeneration: "gen-1",
            };
          }
          if (verb === "members") {
            return {
              members: [
                {
                  name: "Drafter",
                  agentId: authority.agentId,
                  sessionId: authority.sessionId,
                  kind: "agent",
                  online: true,
                },
              ],
            };
          }
          if (verb === "runtimes") return { runtimes: [] };
          if (verb === "threads") return { threads: [] };
          if (verb === "queue_snapshot") return { commands: [], revision: 1, sequence: 1 };
          if (verb === "observe_tail") return { events: [], live: true, activityLive: true };
          if (verb === "session_transcript") {
            transcriptCalls += 1;
            throw new Error("HTTP 503 Service Unavailable");
          }
          return {};
        }),
      },
      events: { on: vi.fn(() => () => {}) },
      fail: vi.fn(),
      notify: vi.fn(),
      settings: { get: vi.fn(), set: vi.fn(), subscribe: vi.fn(() => () => {}) },
    } as never;

    const ui = new NexusUi(ctx);

    try {
      await ui.store.refresh();
      const release = ui.retainSessionObserver("Drafter", authority.sessionId, authority);

      await expect(
        ui.bootstrapSession("Drafter", authority.sessionId, true, authority),
      ).rejects.toThrow(/503/);
      expect(transcriptCalls).toBe(1);

      // Advance 5 minutes: 4 capped exponential auto-retries (2s, 4s, 8s, 16s) -> 1 + 4 = 5 total, then stops.
      await vi.advanceTimersByTimeAsync(300_000);
      expect(transcriptCalls).toBe(5);

      // Advancing another 5 minutes fires zero additional automatic retries.
      await vi.advanceTimersByTimeAsync(300_000);
      expect(transcriptCalls).toBe(5);

      release();
    } finally {
      ui.dispose();
    }
  });
});
