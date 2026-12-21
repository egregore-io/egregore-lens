import { describe, expect, it, vi } from "vitest";
import {
  COMPACTION_STALE_TIMEOUT_MS,
  NexusSessionStreamStore,
  countWaitingMessagesDuringCompaction,
  type NexusStreamRow,
} from "./sessionStreamStore";
import { NexusUi } from "./runtime";
import { buildNexusChatContract } from "./chatContract";
import { NEXUS_COMPACTION_KIND } from "./components/CompactionTranscriptMarker";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { PluginContext } from "./plugin-api";
import stuckLaneFixture from "../tests/fixtures/stuck-lane.json";

function makeFakeCtx(): PluginContext {
  const invoke = vi.fn(async () => ({ ok: true }));
  return {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    backend: { invoke },
    nav: { openSurface: vi.fn() },
    storage: {
      has: () => false,
      get: <T,>(_k: string, fallback?: T) => fallback,
      set: async () => {},
      delete: async () => {},
      keys: () => [],
      clear: async () => {},
    },
    events: { on: () => () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
}

describe("NexusSessionStreamStore compaction state", () => {
  it("tracks active -> verified completed strictly correlated by (operationId, source)", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("inspector", "s_inspector");

    store.apply({
      session: "inspector",
      runtimeSessionId: "s_inspector",
      op: "compaction_state",
      state: "active",
      compaction: {
        operationId: "cmp-1",
        phase: "started",
        source: "claude-hook",
        trigger: "auto",
        startedAt: 1_700_000_000_000,
      },
    });
    expect(store.getSnapshot("inspector").compaction.active).toMatchObject({
      operationId: "cmp-1",
      phase: "started",
      source: "claude-hook",
      trigger: "auto",
    });
    expect(store.getSnapshot("inspector").compaction.lastCompleted).toBeNull();

    // Unmatched source fails closed
    store.apply({
      session: "inspector",
      runtimeSessionId: "s_inspector",
      op: "compaction_state",
      state: "completed",
      compaction: {
        operationId: "cmp-1",
        phase: "ended",
        source: "other-source",
        endedAt: 1_700_000_010_000,
        durationMs: 10_000,
      },
    });
    expect(store.getSnapshot("inspector").compaction.active?.operationId).toBe("cmp-1");
    expect(store.getSnapshot("inspector").compaction.lastCompleted).toBeNull();

    // Unmatched operationId fails closed
    store.apply({
      session: "inspector",
      runtimeSessionId: "s_inspector",
      op: "compaction_state",
      state: "completed",
      compaction: {
        operationId: "cmp-wrong",
        phase: "ended",
        source: "claude-hook",
        endedAt: 1_700_000_010_000,
        durationMs: 10_000,
      },
    });
    expect(store.getSnapshot("inspector").compaction.active?.operationId).toBe("cmp-1");
    expect(store.getSnapshot("inspector").compaction.lastCompleted).toBeNull();

    // Exact match transitions to lastCompleted
    store.apply({
      session: "inspector",
      runtimeSessionId: "s_inspector",
      op: "compaction_state",
      state: "completed",
      compaction: {
        operationId: "cmp-1",
        phase: "ended",
        source: "claude-hook",
        trigger: "auto",
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_072_000,
        durationMs: 72_000,
      },
    });
    expect(store.getSnapshot("inspector").compaction.active).toBeNull();
    expect(store.getSnapshot("inspector").compaction.lastCompleted).toMatchObject({
      operationId: "cmp-1",
      phase: "ended",
      durationMs: 72_000,
    });
  });

  it("clears fail-closed without verified completion on cleared, runtime swap, and clearAllCompactions", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("inspector", "s_inspector_1");
    store.apply({
      session: "inspector",
      runtimeSessionId: "s_inspector_1",
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "cmp-a", phase: "started", source: "claude", trigger: "auto" },
    });

    // Explicit fail-closed clear
    store.apply({
      session: "inspector",
      runtimeSessionId: "s_inspector_1",
      op: "compaction_state",
      state: "cleared",
      reason: "cancelled",
    });
    expect(store.getSnapshot("inspector").compaction).toEqual({ active: null, lastCompleted: null });

    // Runtime swap clears fail-closed
    store.apply({
      session: "inspector",
      runtimeSessionId: "s_inspector_1",
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "cmp-b", phase: "started", source: "claude" },
    });
    store.bindRuntimeSession("inspector", "s_inspector_2");
    expect(store.getSnapshot("inspector").compaction).toEqual({ active: null, lastCompleted: null });

    // Disconnect (clearAllCompactions) clears fail-closed
    store.apply({
      session: "inspector",
      runtimeSessionId: "s_inspector_2",
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "cmp-c", phase: "started", source: "claude" },
    });
    store.clearAllCompactions();
    expect(store.getSnapshot("inspector").compaction).toEqual({ active: null, lastCompleted: null });
  });

  it("counts waiting queued/held commands only while compaction is active", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("inspector", "s_inspector");
    store.apply({
      session: "inspector",
      runtimeSessionId: "s_inspector",
      op: "queue_snapshot",
      queueRevision: 2,
      queueSequence: 2,
      commands: [
        { commandId: "c1", text: "Check retries", state: "queued", createdAt: 1, sequence: 1, revision: 1 },
        { commandId: "c2", text: "Skip Hermes", state: "claimed", createdAt: 2, sequence: 2, revision: 2 },
        { commandId: "c3", text: "Already running", state: "started", createdAt: 3, sequence: 3, revision: 3 },
        { commandId: "c4", text: "Done", state: "completed", createdAt: 4, sequence: 4, revision: 4 },
      ],
    });
    // Not compacting -> 0 waiting
    expect(countWaitingMessagesDuringCompaction(store.getSnapshot("inspector"))).toBe(0);

    store.apply({
      session: "inspector",
      runtimeSessionId: "s_inspector",
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "cmp-q", phase: "started", source: "claude", trigger: "auto" },
    });
    expect(countWaitingMessagesDuringCompaction(store.getSnapshot("inspector"))).toBe(2);

    // Dismissed command is excluded
    store.dismissQueueCommand("inspector", "c1");
    expect(
      countWaitingMessagesDuringCompaction(store.getSnapshot("inspector"), (id) =>
        store.isQueueCommandDismissed("inspector", id),
      ),
    ).toBe(1);

    // Loss of queue authority MUST suppress cached waiting count
    store.apply({
      session: "inspector",
      runtimeSessionId: "s_inspector",
      op: "queue_authority",
      available: false,
      phase: "events",
      error: "event page poll failed",
    });
    expect(countWaitingMessagesDuringCompaction(store.getSnapshot("inspector"))).toBe(0);

    // Restoring queue authority restores live waiting count
    store.apply({
      session: "inspector",
      runtimeSessionId: "s_inspector",
      op: "queue_authority",
      available: true,
      seq: 5,
    });
    expect(
      countWaitingMessagesDuringCompaction(store.getSnapshot("inspector"), (id) =>
        store.isQueueCommandDismissed("inspector", id),
      ),
    ).toBe(1);
  });
});

describe("saved Claude compaction history projection (stuck-lane.json)", () => {
  it("projects saved Claude thinking compaction doc into channel: compaction and zero empty reasoning rows", () => {
    const ctx = makeFakeCtx();
    const ui = new NexusUi(ctx);
    const events = (
      stuckLaneFixture as unknown as { transcript: { events: NexusStreamRow[] } }
    ).transcript.events;
    const laneKey = ui.sessionLaneKey("inspector");
    ui.sessionStream.seed(laneKey, events, false);
    ui.sessionStream.setFollowingHistory(laneKey, true);

    const rows = ui.sessionConversationRows("inspector", "Principal");
    const compactionRows = rows.filter((row) => row.channel === "compaction");
    expect(compactionRows.length).toBeGreaterThanOrEqual(1);
    expect(compactionRows[0]?.compaction).toMatchObject({
      phase: "started",
      trigger: "auto",
    });

    // Zero empty reasoning rows or placeholder compaction thinking boxes
    const badReasoning = rows.filter(
      (row) =>
        row.channel === "reasoning" &&
        (!row.body.trim() || /\[thinking text #\d+: 0 chars\]/.test(row.body)),
    );
    expect(badReasoning).toEqual([]);

    // Contract maps compaction rows to NEXUS_COMPACTION_KIND, never provider_reasoning
    const contract = buildNexusChatContract({
      chatPlane: ctx.chatPlane!,
      mode: "session",
      target: "inspector",
      operatorName: "Principal",
      rows,
      inFlight: false,
      onSubmit: async () => {},
    });
    const renderedCompaction = contract.core.transcript.rows.filter(
      (r) => r.kind === "message" && r.renderKind === NEXUS_COMPACTION_KIND,
    );
    expect(renderedCompaction.length).toBe(compactionRows.length);
    const providerReasoningCompaction = contract.core.transcript.rows.filter(
      (r) =>
        r.kind === "message" &&
        r.renderKind === "provider_reasoning" &&
        (!r.content.trim() || /\[thinking text #\d+: 0 chars\]/.test(r.content)),
    );
    expect(providerReasoningCompaction).toEqual([]);
    ui.dispose();
  });

  it("correlates chronological Claude pre/post saved history pair into a single ended compaction row", () => {
    const ctx = makeFakeCtx();
    const ui = new NexusUi(ctx);
    const makeSavedDoc = (id: string, rev: number, when: number, data: Record<string, unknown>): NexusStreamRow => ({
      id,
      occurrenceId: id,
      role: "evidence",
      when,
      text: "",
      evidence: {
        binding: { agentId: "a_p", gateway: "http://127.0.0.1:4100", sessionId: "s_p" },
        recordingId: "rec_1",
        nativeVersion: { branchId: "main", fileIdentity: "file_1", revision: rev },
        entry: {
          branch_id: "main",
          ordinal: 0,
          revision: rev,
          record: {
            schema: "nexus.recording.hook.v1",
            kind: "nexus.recording.hook.v1",
            record_id: `rec_${rev}`,
            payload: {
              event: {
                document: { kind: "thinking", data },
              },
            },
          },
        },
        kind: "thinking",
        label: "agent hook observation",
      } as unknown as NexusStreamRow["evidence"],
    });

    const laneKey = ui.sessionLaneKey("inspector");
    ui.sessionStream.seed(
      laneKey,
      [
        makeSavedDoc("ev-pre", 1, 1_700_000_000_000, {
          status: "compaction",
          phase: "pre",
          trigger: "auto",
          text: "",
        }),
        makeSavedDoc("ev-post", 2, 1_700_000_072_000, {
          status: "compaction",
          phase: "post",
          trigger: "auto",
          text: "",
        }),
        // Orphan post must fail closed (not fabricate a second marker)
        makeSavedDoc("ev-orphan-post", 3, 1_700_000_090_000, {
          status: "compaction",
          phase: "post",
          trigger: "manual",
          text: "",
        }),
      ],
      false,
    );
    ui.sessionStream.setFollowingHistory(laneKey, true);

    const rows = ui.sessionConversationRows("inspector", "Principal");
    const compactionRows = rows.filter((row) => row.channel === "compaction");
    expect(compactionRows).toHaveLength(1);
    expect(compactionRows[0]?.compaction).toMatchObject({
      phase: "ended",
      trigger: "auto",
      durationMs: 72_000,
    });
    ui.dispose();
  });

  it.each(["inline", "expanded"])("requires native compaction fields in %s saved history", (encoding) => {
    const ui = new NexusUi(makeFakeCtx());
    const operationId = " cmp-native ";
    const events = [
      { phase: "started" },
      { operation_id: "alias", phase: "started" },
      { operationId: "legacy-phase", phase: "pre" },
      { operationId, phase: "started" },
      { operationId, phase: " CLEARED " },
      { operationId, phase: "ended" },
    ].map((data, index): NexusStreamRow => {
      const id = `event-${index}`;
      const event = { document: { kind: "compaction", data } };
      return {
        id,
        occurrenceId: id,
        role: "evidence",
        when: index + 1,
        text: "",
        evidence: {
          binding: { agentId: "a_p", gateway: "http://127.0.0.1:4100", sessionId: "s_p" },
          recordingId: "rec_1",
          nativeVersion: { branchId: "main", fileIdentity: "file_1", revision: index + 1 },
          entry: {
            branch_id: "main",
            ordinal: 0,
            revision: index + 1,
            record: { schema: "nexus.recording.hook.v1", payload: encoding === "inline" ? { event } : {} },
            ...(encoding === "expanded" ? { hook: event } : {}),
          },
          kind: "compaction",
          label: "agent hook observation",
        },
      };
    });
    const key = ui.sessionLaneKey("inspector");
    ui.sessionStream.seed(key, events, false);
    ui.sessionStream.setFollowingHistory(key, true);

    expect(ui.sessionConversationRows("inspector", "Principal")).toMatchObject([
      { channel: "compaction", compaction: { operationId, phase: "ended" } },
    ]);
    ui.dispose();
  });

  it.each([
    ["cancelled", "thinking"],
    ["cleared", "thinking"],
    ["cleared", "compaction"],
  ])("saved started -> %s -> ended in %s history never shows Context compacted", (clearPhase, keyedDocumentKind) => {
    const ctx = makeFakeCtx();
    const ui = new NexusUi(ctx);
    const makeSavedDoc = (id: string, rev: number, when: number, data: Record<string, unknown>): NexusStreamRow => ({
      id,
      occurrenceId: id,
      role: "evidence",
      when,
      text: "",
      evidence: {
        binding: { agentId: "a_p", gateway: "http://127.0.0.1:4100", sessionId: "s_p" },
        recordingId: "rec_1",
        nativeVersion: { branchId: "main", fileIdentity: "file_1", revision: rev },
        entry: {
          branch_id: "main",
          ordinal: 0,
          revision: rev,
          record: {
            schema: "nexus.recording.hook.v1",
            kind: "nexus.recording.hook.v1",
            record_id: `rec_${rev}`,
            payload: {
              event: {
                document: { kind: data.operationId ? keyedDocumentKind : "thinking", data },
              },
            },
          },
        },
        kind: "thinking",
        label: "agent hook observation",
      } as unknown as NexusStreamRow["evidence"],
    });

    const laneKey = ui.sessionLaneKey("inspector");
    ui.sessionStream.seed(
      laneKey,
      [
        // Keyed by operationId: repeated start -> start -> clear -> ended
        makeSavedDoc("ev-start-1a", 1, 1_700_000_000_000, {
          status: "compaction",
          operationId: "cmp-cancelled-1",
          source: "agy-screen",
          phase: "started",
          trigger: "manual",
          text: "",
        }),
        makeSavedDoc("ev-start-1b", 2, 1_700_000_002_000, {
          status: "compaction",
          operationId: "cmp-cancelled-1",
          source: "agy-screen",
          phase: "started",
          trigger: "manual",
          text: "",
        }),
        makeSavedDoc("ev-cancel-1", 3, 1_700_000_005_000, {
          status: "compaction",
          operationId: "cmp-cancelled-1",
          source: "agy-screen",
          phase: clearPhase,
          text: "",
        }),
        makeSavedDoc("ev-end-1", 4, 1_700_000_010_000, {
          status: "compaction",
          operationId: "cmp-cancelled-1",
          source: "agy-screen",
          phase: "ended",
          text: "",
        }),
        // Legacy pair without operationId: repeated pre -> pre -> unknown -> post
        makeSavedDoc("ev-pre-2a", 5, 1_700_000_020_000, {
          status: "compaction",
          phase: "pre",
          trigger: "auto",
          text: "",
        }),
        makeSavedDoc("ev-pre-2b", 6, 1_700_000_022_000, {
          status: "compaction",
          phase: "pre",
          trigger: "auto",
          text: "",
        }),
        makeSavedDoc("ev-unk-2", 7, 1_700_000_025_000, {
          status: "compaction",
          phase: "unknown",
          text: "",
        }),
        makeSavedDoc("ev-post-2", 8, 1_700_000_030_000, {
          status: "compaction",
          phase: "post",
          text: "",
        }),
      ],
      false,
    );
    ui.sessionStream.setFollowingHistory(laneKey, true);

    const rows = ui.sessionConversationRows("inspector", "Principal");
    const compactionRows = rows.filter((row) => row.channel === "compaction");
    expect(compactionRows).toEqual([]);
    ui.dispose();
  });

  it("legacy compaction B (different source, different trigger, or across gap) never ends legacy A", () => {
    const ctx = makeFakeCtx();
    const ui = new NexusUi(ctx);
    const makeSavedDoc = (
      id: string,
      rev: number,
      when: number,
      data: Record<string, unknown>,
    ): NexusStreamRow => ({
      id,
      occurrenceId: id,
      role: "evidence",
      when,
      text: "",
      evidence: {
        binding: { agentId: "a_p", gateway: "http://127.0.0.1:4100", sessionId: "s_p" },
        recordingId: "rec_1",
        nativeVersion: { branchId: "main", fileIdentity: "file_1", revision: rev },
        entry: {
          branch_id: "main",
          ordinal: 0,
          revision: rev,
          record: {
            schema: "nexus.recording.hook.v1",
            kind: "nexus.recording.hook.v1",
            record_id: `rec_${rev}`,
            payload: { event: { document: { kind: "thinking", data } } },
          },
        },
        kind: "thinking",
        label: "agent hook observation",
      } as unknown as NexusStreamRow["evidence"],
    });

    const laneKey = ui.sessionLaneKey("inspector");
    const page1 = [
      // Legacy A from source-a (auto)
      makeSavedDoc("ev-legacy-a-pre", 1, 1_700_000_000_000, {
        status: "compaction",
        source: "source-a",
        phase: "pre",
        trigger: "auto",
        text: "",
      }),
      // Legacy B from source-b tries to end A -> MUST fail closed
      makeSavedDoc("ev-legacy-b-post", 2, 1_700_000_010_000, {
        status: "compaction",
        source: "source-b",
        phase: "post",
        trigger: "auto",
        text: "",
      }),
      // Legacy B from same source-a but mismatched trigger "manual" tries to end A -> MUST fail closed
      makeSavedDoc("ev-legacy-b-trigger-post", 3, 1_700_000_020_000, {
        status: "compaction",
        source: "source-a",
        phase: "post",
        trigger: "manual",
        text: "",
      }),
    ];
    ui.sessionStream.seed(laneKey, page1, false, 0, {
      hasBefore: false,
      beforeCursor: null,
      canonicalRowIds: page1.map((r) => r.id!),
      headRootId: "root-legacy",
      headRevision: 3,
    });
    // Non-adjacent page after an unread gap: legacy post from same source-a/auto MUST NOT end pre-gap A
    const page2 = [
      makeSavedDoc("ev-legacy-post-after-gap", 20, 1_700_000_090_000, {
        status: "compaction",
        source: "source-a",
        phase: "post",
        trigger: "auto",
        text: "",
      }),
    ];
    ui.sessionStream.seed(laneKey, page2, false, 0, {
      hasBefore: false,
      beforeCursor: null,
      canonicalRowIds: page2.map((r) => r.id!),
      headRootId: "root-legacy",
      headRevision: 20,
    });
    ui.sessionStream.setFollowingHistory(laneKey, true);

    const rows = ui.sessionConversationRows("inspector", "Principal");
    const compactionRows = rows.filter((row) => row.channel === "compaction");
    expect(compactionRows).toHaveLength(1);
    expect(compactionRows[0]?.compaction).toMatchObject({
      phase: "started",
      source: "source-a",
      trigger: "auto",
    });
    ui.dispose();
  });

  it("removing a cancelled compaction row with gapBefore transfers gapBefore onto already-drawn text instead of skipping it", () => {
    const ctx = makeFakeCtx();
    const ui = new NexusUi(ctx);
    const makeSavedDoc = (
      id: string,
      rev: number,
      when: number,
      kind: string,
      data: Record<string, unknown>,
    ): NexusStreamRow => ({
      id,
      occurrenceId: id,
      role: "evidence",
      when,
      text: "",
      evidence: {
        binding: { agentId: "a_p", gateway: "http://127.0.0.1:4100", sessionId: "s_p" },
        recordingId: "rec_1",
        nativeVersion: { branchId: "main", fileIdentity: "file_1", revision: rev },
        entry: {
          branch_id: "main",
          ordinal: 0,
          revision: rev,
          record: {
            schema: "nexus.recording.hook.v1",
            kind: "nexus.recording.hook.v1",
            record_id: `rec_${rev}`,
            payload: { event: { document: { kind, data } } },
          },
        },
        kind,
        label: "agent hook observation",
      } as unknown as NexusStreamRow["evidence"],
    });

    const laneKey = ui.sessionLaneKey("inspector");
    // Seed an initial saved page at revision 1, then a non-adjacent newer page starting at revision 10
    // so historyBreaks marks ev-start (rev 10) with an unread history gap before it.
    const page1 = [
      makeSavedDoc("ev-text-1", 1, 1_700_000_000_000, "text", { text: "Before gap" }),
    ];
    ui.sessionStream.seed(laneKey, page1, false, 0, {
      hasBefore: false,
      beforeCursor: null,
      canonicalRowIds: page1.map((r) => r.id!),
      headRootId: "root-1",
      headRevision: 1,
    });
    const page2 = [
      makeSavedDoc("ev-cmp-start", 10, 1_700_000_100_000, "thinking", {
        status: "compaction",
        operationId: "cmp-gap",
        source: "claude",
        phase: "started",
        trigger: "auto",
        text: "",
      }),
      makeSavedDoc("ev-text-2", 11, 1_700_000_105_000, "text", { itemId: "msg-2", text: "Already drawn right after gap" }),
      makeSavedDoc("ev-cmp-cancel", 12, 1_700_000_110_000, "thinking", {
        status: "compaction",
        operationId: "cmp-gap",
        source: "claude",
        phase: "cancelled",
        text: "",
      }),
      makeSavedDoc("ev-text-3", 13, 1_700_000_115_000, "text", { itemId: "msg-3", text: "Later message" }),
    ];
    ui.sessionStream.seed(laneKey, page2, false, 0, {
      hasBefore: false,
      beforeCursor: null,
      canonicalRowIds: page2.map((r) => r.id!),
      headRootId: "root-1",
      headRevision: 13,
    });
    ui.sessionStream.setFollowingHistory(laneKey, true);

    const rows = ui.sessionConversationRows("inspector", "Principal");
    expect(rows.map((r) => r.body)).toEqual([
      "Before gap",
      "Already drawn right after gap",
      "Later message",
    ]);
    // Gap divider MUST sit before "Already drawn right after gap", NOT skip it onto "Later message"
    expect(rows[0]?.gapBefore).toBeFalsy();
    expect(rows[1]?.gapBefore).toBe(true);
    expect(rows[2]?.gapBefore).toBeFalsy();
    ui.dispose();
  });

  it("deduplicates overlapping saved and live compaction rows and coalesces legacy pre with keyed started", () => {
    const ctx = makeFakeCtx();
    const ui = new NexusUi(ctx);
    const makeSavedDoc = (
      id: string,
      rev: number,
      when: number,
      kind: string,
      data: Record<string, unknown>,
    ): NexusStreamRow => ({
      id,
      occurrenceId: id,
      role: "evidence",
      when,
      text: "",
      evidence: {
        binding: { agentId: "a_helper", gateway: "http://127.0.0.1:4100", sessionId: "s_helper" },
        recordingId: "rec_1",
        nativeVersion: { branchId: "main", fileIdentity: "file_1", revision: rev },
        entry: {
          branch_id: "main",
          ordinal: 0,
          revision: rev,
          record: {
            schema: "nexus.recording.hook.v1",
            kind: "nexus.recording.hook.v1",
            record_id: `rec_${rev}`,
            payload: {
              event: {
                document: { kind, data },
              },
            },
          },
        },
        kind,
        label: "agent hook observation",
      } as unknown as NexusStreamRow["evidence"],
    });

    const laneKey = ui.sessionLaneKey("helper");
    // Seed BOTH a legacy unkeyed thinking/compaction "pre" AND a canonical keyed kind="compaction" "started",
    // PLUS a live observer compaction row for the exact same compaction episode.
    ui.sessionStream.seed(
      laneKey,
      [
        makeSavedDoc("ev-1", 1, 1_700_000_000_000, "text", { text: "Status summary" }),
        makeSavedDoc("ev-2", 2, 1_700_000_001_000, "thinking", {
          status: "compaction",
          phase: "pre",
          trigger: "manual",
          text: "",
        }),
        makeSavedDoc("ev-3", 3, 1_700_000_001_050, "compaction", {
          operationId: "cmp-helper-1",
          source: "claude-hook",
          phase: "started",
          trigger: "manual",
        }),
      ],
      false,
    );
    ui.sessionStream.apply({
      session: laneKey,
      op: "upsert",
      row: {
        id: "compaction:claude-hook:cmp-helper-1",
        occurrenceId: "compaction:claude-hook:cmp-helper-1",
        role: "system",
        channel: "compaction",
        when: 1_700_000_001_050,
        text: "",
        compaction: {
          operationId: "cmp-helper-1",
          source: "claude-hook",
          phase: "started",
          trigger: "manual",
          startedAt: 1_700_000_001_050,
        },
      },
    });

    const rows = ui.sessionConversationRows("helper", "Principal");
    const compactionRows = rows.filter((row) => row.channel === "compaction");
    expect(compactionRows).toHaveLength(1);
    expect(compactionRows[0]?.compaction).toMatchObject({
      operationId: "cmp-helper-1",
      source: "claude-hook",
      phase: "started",
      trigger: "manual",
    });

    // When the live observer receives completion, the merged single row upgrades cleanly to "ended".
    ui.sessionStream.apply({
      session: laneKey,
      op: "upsert",
      row: {
        id: "compaction:claude-hook:cmp-helper-1",
        occurrenceId: "compaction:claude-hook:cmp-helper-1",
        role: "system",
        channel: "compaction",
        when: 1_700_000_012_000,
        text: "",
        compaction: {
          operationId: "cmp-helper-1",
          source: "claude-hook",
          phase: "ended",
          trigger: "manual",
          startedAt: 1_700_000_001_050,
          endedAt: 1_700_000_012_000,
        },
      },
    });
    const afterEnd = ui.sessionConversationRows("helper", "Principal").filter((row) => row.channel === "compaction");
    expect(afterEnd).toHaveLength(1);
    expect(afterEnd[0]?.compaction?.phase).toBe("ended");
    ui.dispose();
  });

  it("settles an unended active compaction quietly after COMPACTION_STALE_TIMEOUT_MS without fabricating completion", () => {
    vi.useFakeTimers();
    try {
      const store = new NexusSessionStreamStore();
      store.bindRuntimeSession("helper", "s_helper");
      store.apply({
        session: "helper",
        runtimeSessionId: "s_helper",
        op: "compaction_state",
        state: "active",
        compaction: {
          operationId: "cmp-stuck",
          phase: "started",
          source: "claude-hook",
          trigger: "manual",
        },
      });
      store.apply({
        session: "helper",
        runtimeSessionId: "s_helper",
        op: "upsert",
        row: {
          id: "compaction:claude-hook:cmp-stuck",
          role: "system",
          channel: "compaction",
          when: Date.now(),
          text: "",
          compaction: {
            operationId: "cmp-stuck",
            phase: "started",
            source: "claude-hook",
            trigger: "manual",
          },
        },
      });
      expect(store.getSnapshot("helper").compaction.active?.operationId).toBe("cmp-stuck");

      vi.advanceTimersByTime(COMPACTION_STALE_TIMEOUT_MS - 1);
      expect(store.getSnapshot("helper").compaction.active?.operationId).toBe("cmp-stuck");

      vi.advanceTimersByTime(1);
      expect(store.getSnapshot("helper").compaction).toEqual({ active: null, lastCompleted: null });
      expect(store.getSnapshot("helper").rows.has("compaction:claude-hook:cmp-stuck")).toBe(false);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps distinct canonical keyed compaction starts separate and never moves a dropped duplicate's gapBefore backwards", () => {
    const ctx = makeFakeCtx();
    const ui = new NexusUi(ctx);
    const makeSavedDoc = (
      id: string,
      rev: number,
      when: number,
      kind: string,
      data: Record<string, unknown>,
    ): NexusStreamRow => ({
      id,
      occurrenceId: id,
      role: "evidence",
      when,
      text: "",
      evidence: {
        binding: { agentId: "a_helper", gateway: "http://127.0.0.1:4100", sessionId: "s_helper" },
        recordingId: "rec_1",
        nativeVersion: { branchId: "main", fileIdentity: "file_1", revision: rev },
        entry: {
          branch_id: "main",
          ordinal: 0,
          revision: rev,
          record: {
            schema: "nexus.recording.hook.v1",
            kind: "nexus.recording.hook.v1",
            record_id: `rec_${rev}`,
            payload: { event: { document: { kind, data } } },
          },
        },
        kind,
        label: "agent hook observation",
      } as unknown as NexusStreamRow["evidence"],
    });

    const laneKey = ui.sessionLaneKey("helper");
    // Two distinct canonical operations with same source + manual trigger.
    ui.sessionStream.seed(
      laneKey,
      [
        makeSavedDoc("ev-1", 1, 1_700_000_000_000, "text", { text: "Before" }),
        makeSavedDoc("ev-a", 2, 1_700_000_001_000, "compaction", {
          operationId: "op-a",
          source: "claude-hook",
          phase: "started",
          trigger: "manual",
        }),
        makeSavedDoc("ev-b", 3, 1_700_000_002_000, "compaction", {
          operationId: "op-b",
          source: "claude-hook",
          phase: "started",
          trigger: "manual",
        }),
      ],
      false,
    );

    const rows = ui.sessionConversationRows("helper", "Principal");
    const cmpRows = rows.filter((row) => row.channel === "compaction");
    expect(cmpRows).toHaveLength(2);
    expect(cmpRows.map((row) => row.compaction?.operationId)).toEqual(["op-a", "op-b"]);

    // Live completion for op-a must only settle op-a, leaving op-b intact.
    ui.sessionStream.apply({
      session: laneKey,
      op: "upsert",
      row: {
        id: "compaction:claude-hook:op-a",
        occurrenceId: "compaction:claude-hook:op-a",
        role: "system",
        channel: "compaction",
        when: 1_700_000_005_000,
        text: "",
        compaction: {
          operationId: "op-a",
          source: "claude-hook",
          phase: "ended",
          trigger: "manual",
          startedAt: 1_700_000_001_000,
          endedAt: 1_700_005_000,
        },
      },
    });
    const afterEndA = ui.sessionConversationRows("helper", "Principal").filter((row) => row.channel === "compaction");
    expect(afterEndA).toHaveLength(2);
    expect(afterEndA[0]?.compaction).toMatchObject({ operationId: "op-a", phase: "ended" });
    expect(afterEndA[1]?.compaction).toMatchObject({ operationId: "op-b", phase: "started" });

    // Unkeyed compactions separated by an unread gap must never collapse across the gap,
    // and dropping a late duplicate with gapBefore keeps the divider at the gap boundary.
    const unreadGapLane = ui.sessionLaneKey("inspector");
    const page1 = [
      makeSavedDoc("p-1", 1, 1_700_000_010_000, "text", { text: "First" }),
      makeSavedDoc("p-leg-1", 2, 1_700_000_011_000, "thinking", {
        status: "compaction",
        phase: "pre",
        trigger: "manual",
        text: "",
      }),
    ];
    ui.sessionStream.seed(unreadGapLane, page1, false, 0, {
      hasBefore: false,
      beforeCursor: null,
      canonicalRowIds: page1.map((r) => r.id!),
      headRootId: "root-gap",
      headRevision: 2,
    });
    const page2 = [
      makeSavedDoc("p-leg-2", 10, 1_700_000_050_000, "thinking", {
        status: "compaction",
        phase: "pre",
        trigger: "manual",
        text: "",
      }),
      makeSavedDoc("p-2", 11, 1_700_000_055_000, "text", { text: "After gap" }),
    ];
    ui.sessionStream.seed(unreadGapLane, page2, false, 0, {
      hasBefore: false,
      beforeCursor: null,
      canonicalRowIds: page2.map((r) => r.id!),
      headRootId: "root-gap",
      headRevision: 11,
    });
    ui.sessionStream.setFollowingHistory(unreadGapLane, true);

    const unreadGapLaneRows = ui.sessionConversationRows("inspector", "Principal");
    const unreadGapLaneCompactions = unreadGapLaneRows.filter((row) => row.channel === "compaction");
    expect(unreadGapLaneCompactions).toHaveLength(2);
    expect(unreadGapLaneCompactions[0]?.gapBefore).toBeFalsy();
    expect(unreadGapLaneCompactions[1]?.gapBefore).toBe(true);
    ui.dispose();
  });

  it("lets a compatible legacy post settle an upgraded legacy start in the same contiguous window, never unrelated or across unread gaps", () => {
    const ctx = makeFakeCtx();
    const ui = new NexusUi(ctx);
    const makeSavedDoc = (
      id: string,
      rev: number,
      when: number,
      kind: string,
      data: Record<string, unknown>,
    ): NexusStreamRow => ({
      id,
      occurrenceId: id,
      role: "evidence",
      when,
      text: "",
      evidence: {
        binding: { agentId: "a_helper", gateway: "http://127.0.0.1:4100", sessionId: "s_helper" },
        recordingId: "rec_1",
        nativeVersion: { branchId: "main", fileIdentity: "file_1", revision: rev },
        entry: {
          branch_id: "main",
          ordinal: 0,
          revision: rev,
          record: {
            schema: "nexus.recording.hook.v1",
            kind: "nexus.recording.hook.v1",
            record_id: `rec_${rev}`,
            payload: { event: { document: { kind, data } } },
          },
        },
        kind,
        label: "agent hook observation",
      } as unknown as NexusStreamRow["evidence"],
    });

    // 1) Contiguous window: legacy pre -> keyed start -> compatible legacy post MUST settle to "ended".
    const contiguousLane = ui.sessionLaneKey("helper");
    ui.sessionStream.seed(
      contiguousLane,
      [
        makeSavedDoc("ev-1", 1, 1_700_000_000_000, "thinking", {
          status: "compaction",
          phase: "pre",
          trigger: "manual",
          text: "",
        }),
        makeSavedDoc("ev-2", 2, 1_700_000_000_200, "compaction", {
          operationId: "cmp-upgraded",
          source: "claude-hook",
          phase: "started",
          trigger: "manual",
        }),
        makeSavedDoc("ev-3", 3, 1_700_000_008_000, "thinking", {
          status: "compaction",
          phase: "post",
          trigger: "manual",
          text: "",
        }),
      ],
      false,
    );
    const upgradedRows = ui
      .sessionConversationRows("helper", "Principal")
      .filter((row) => row.channel === "compaction");
    expect(upgradedRows).toHaveLength(1);
    expect(upgradedRows[0]?.compaction).toMatchObject({
      operationId: "cmp-upgraded",
      source: "claude-hook",
      phase: "ended",
      trigger: "manual",
      durationMs: 8_000,
    });

    // 2) Purely keyed start (no prior legacy pre) -> unrelated legacy post MUST NOT settle it.
    const keyedOnlyLane = ui.sessionLaneKey("inspector");
    ui.sessionStream.seed(
      keyedOnlyLane,
      [
        makeSavedDoc("p-1", 1, 1_700_000_001_000, "compaction", {
          operationId: "cmp-keyed-only",
          source: "claude-hook",
          phase: "started",
          trigger: "manual",
        }),
        makeSavedDoc("p-2", 2, 1_700_000_009_000, "thinking", {
          status: "compaction",
          phase: "post",
          trigger: "manual",
          text: "",
        }),
      ],
      false,
    );
    const keyedOnlyRows = ui
      .sessionConversationRows("inspector", "Principal")
      .filter((row) => row.channel === "compaction");
    expect(keyedOnlyRows).toHaveLength(1);
    expect(keyedOnlyRows[0]?.compaction).toMatchObject({
      operationId: "cmp-keyed-only",
      phase: "started",
    });

    // 3) Unread gap between upgraded start and legacy post MUST break legacy correlation.
    const gapCtx = makeFakeCtx();
    const gapUi = new NexusUi(gapCtx);
    const gapLane = gapUi.sessionLaneKey("helper");
    const beforeGap = [
      makeSavedDoc("g-1", 1, 1_700_000_000_000, "thinking", {
        status: "compaction",
        phase: "pre",
        trigger: "manual",
        text: "",
      }),
      makeSavedDoc("g-2", 2, 1_700_000_000_200, "compaction", {
        operationId: "cmp-across-gap",
        source: "claude-hook",
        phase: "started",
        trigger: "manual",
      }),
    ];
    gapUi.sessionStream.seed(gapLane, beforeGap, false, 0, {
      hasBefore: false,
      beforeCursor: null,
      canonicalRowIds: beforeGap.map((r) => r.id!),
      headRootId: "root-2",
      headRevision: 2,
    });
    const afterGap = [
      makeSavedDoc("g-3", 10, 1_700_000_020_000, "thinking", {
        status: "compaction",
        phase: "post",
        trigger: "manual",
        text: "",
      }),
      makeSavedDoc("g-4", 11, 1_700_000_021_000, "text", { text: "Later" }),
    ];
    gapUi.sessionStream.seed(gapLane, afterGap, false, 0, {
      hasBefore: false,
      beforeCursor: null,
      canonicalRowIds: afterGap.map((r) => r.id!),
      headRootId: "root-2",
      headRevision: 11,
    });
    gapUi.sessionStream.setFollowingHistory(gapLane, true);
    const acrossGapRows = gapUi
      .sessionConversationRows("helper", "Principal")
      .filter((row) => row.channel === "compaction");
    expect(acrossGapRows).toHaveLength(1);
    expect(acrossGapRows[0]?.compaction).toMatchObject({
      operationId: "cmp-across-gap",
      phase: "started",
    });

    gapUi.dispose();
    ui.dispose();
  });

  it("stale compaction timeout preserves independent turnEndRevision and nativeTurnEvidence.liveIdleRevision", () => {
    vi.useFakeTimers();
    try {
      const store = new NexusSessionStreamStore();
      store.bindRuntimeSession("helper", "s_helper");
      store.apply({ session: "helper", op: "turn_active", turnActive: true });
      store.apply({
        session: "helper",
        runtimeSessionId: "s_helper",
        op: "compaction_state",
        state: "active",
        compaction: {
          operationId: "cmp-turn-proof",
          phase: "started",
          source: "claude-hook",
          trigger: "manual",
        },
      });
      store.apply({
        session: "helper",
        runtimeSessionId: "s_helper",
        op: "upsert",
        row: {
          id: "compaction:claude-hook:cmp-turn-proof",
          role: "system",
          channel: "compaction",
          when: Date.now(),
          text: "",
          compaction: {
            operationId: "cmp-turn-proof",
            phase: "started",
            source: "claude-hook",
            trigger: "manual",
          },
        },
      });
      // Observe a real turn end during active compaction.
      store.apply({ session: "helper", op: "turn_active", turnActive: false });
      const beforeTimeout = store.getSnapshot("helper");
      expect(beforeTimeout.turnEndRevision).toBeGreaterThan(0);
      const observedTurnEndRevision = beforeTimeout.turnEndRevision;

      vi.advanceTimersByTime(COMPACTION_STALE_TIMEOUT_MS);
      const afterTimeout = store.getSnapshot("helper");
      expect(afterTimeout.compaction).toEqual({ active: null, lastCompleted: null });
      expect(afterTimeout.rows.has("compaction:claude-hook:cmp-turn-proof")).toBe(false);
      // Independent turn-end proof MUST survive stale display timeout untouched!
      expect(afterTimeout.turnEndRevision).toBe(observedTurnEndRevision);

      // Same check under native observation authority (liveIdleRevision).
      store.bindRuntimeSession("inspector", "s_inspector");
      store.apply({
        session: "inspector",
        runtimeSessionId: "s_inspector",
        op: "queue_snapshot",
        observation: {
          sessionId: "s_inspector",
          state: "nativeOpen",
          owner: "harness",
          revision: 1,
          steerCapability: "none",
        },
      });
      store.apply({
        session: "inspector",
        runtimeSessionId: "s_inspector",
        op: "compaction_state",
        state: "active",
        compaction: {
          operationId: "cmp-native-proof",
          phase: "started",
          source: "claude-hook",
          trigger: "manual",
        },
      });
      store.apply({
        session: "inspector",
        runtimeSessionId: "s_inspector",
        op: "queue_snapshot",
        observation: {
          sessionId: "s_inspector",
          state: "verifiedIdle",
          owner: "harness",
          revision: 2,
          steerCapability: "none",
        },
      });
      const laneBeforeTimeout = store.getSnapshot("inspector");
      expect(laneBeforeTimeout.turnEndRevision).toBeGreaterThan(0);
      const observedLiveIdleRevision = laneBeforeTimeout.nativeTurnEvidence?.liveIdleRevision ?? 0;
      expect(observedLiveIdleRevision).toBeGreaterThan(0);

      vi.advanceTimersByTime(COMPACTION_STALE_TIMEOUT_MS);
      const laneAfterTimeout = store.getSnapshot("inspector");
      expect(laneAfterTimeout.compaction).toEqual({ active: null, lastCompleted: null });
      expect(laneAfterTimeout.turnEndRevision).toBe(laneBeforeTimeout.turnEndRevision);
      expect(laneAfterTimeout.nativeTurnEvidence?.liveIdleRevision).toBe(observedLiveIdleRevision);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an operator request separate from a neighboring automatic or unlabelled compaction", () => {
    const ui = new NexusUi(makeFakeCtx());
    const lane = ui.sessionLaneKey("inspector");
    ui.sessionStream.seed(lane, [
      { id: "request", role: "operator", when: 1, text: "/compact", settled: true },
      {
        id: "auto",
        role: "system",
        channel: "compaction",
        when: 2,
        text: "",
        compaction: { operationId: "automatic", phase: "ended", trigger: "auto" },
      },
      { id: "request-unlabelled", role: "operator", when: 3, text: "/compact", settled: true },
      {
        id: "unlabelled",
        role: "system",
        channel: "compaction",
        when: 4,
        text: "",
        compaction: { operationId: "unlabelled", phase: "ended" },
      },
    ], false);
    const rows = ui.sessionConversationRows("inspector", "Principal");
    expect(rows.map((row) => row.body)).toContain("/compact");
    expect(rows.filter((row) => row.body === "/compact")).toHaveLength(2);
    const unlabelledRow = rows.find((row) => row.compaction?.operationId === "unlabelled");
    expect(unlabelledRow?.compaction?.trigger).toBeUndefined();
    ui.dispose();
  });

  it("folds bare /compact user bubbles into subsequent manual compaction episodes, preserves gapBefore, and keeps /compact <note>", () => {
    const ctx = makeFakeCtx();
    const ui = new NexusUi(ctx);
    const makeSavedDoc = (
      id: string,
      rev: number,
      when: number,
      kind: string,
      data: Record<string, unknown>,
    ): NexusStreamRow => ({
      id,
      occurrenceId: id,
      role: "evidence",
      when,
      text: "",
      evidence: {
        binding: { agentId: "a_helper", gateway: "http://127.0.0.1:4100", sessionId: "s_helper" },
        recordingId: "rec_1",
        nativeVersion: { branchId: "main", fileIdentity: "file_1", revision: rev },
        entry: {
          branch_id: "main",
          ordinal: 0,
          revision: rev,
          record: {
            schema: "nexus.recording.hook.v1",
            kind: "nexus.recording.hook.v1",
            record_id: `rec_${rev}`,
            payload: { event: { document: { kind, data } } },
          },
        },
        kind,
        label: "agent hook observation",
      } as unknown as NexusStreamRow["evidence"],
    });

    const compactFoldLane = ui.sessionLaneKey("helper");
    const page1 = [
      makeSavedDoc("b-0", 1, 1_700_000_000_000, "text", { text: "Before gap" }),
    ];
    ui.sessionStream.seed(compactFoldLane, page1, false, 0, {
      hasBefore: false,
      beforeCursor: null,
      canonicalRowIds: page1.map((r) => r.id!),
      headRootId: "root-fold",
      headRevision: 1,
    });
    const page2 = [
      // Bare /compact sits right after the unread gap (carries gapBefore: true)
      makeSavedDoc("b-1", 5, 1_700_000_010_000, "user_input", { text: "/compact" }),
      // Affirmatively manual compaction -> absorbs bare /compact and preserves gapBefore
      makeSavedDoc("b-2", 6, 1_700_000_011_000, "compaction", {
        operationId: "cmp-manual-1",
        source: "claude-hook",
        phase: "started",
        trigger: "manual",
      }),
      makeSavedDoc("b-3", 7, 1_700_000_015_000, "compaction", {
        operationId: "cmp-manual-1",
        source: "claude-hook",
        phase: "ended",
        trigger: "manual",
      }),
      // /compact <note> MUST stay visible even when followed by compaction
      makeSavedDoc("b-4", 8, 1_700_000_020_000, "user_input", { text: "/compact keep the API decisions" }),
      makeSavedDoc("b-5", 9, 1_700_000_021_000, "compaction", {
        operationId: "cmp-noted",
        source: "claude-hook",
        phase: "started",
        trigger: "manual",
      }),
      // Bare /compact followed by normal assistant message (no compaction) -> stays visible
      makeSavedDoc("b-6", 10, 1_700_000_030_000, "user_input", { text: "/compact" }),
      makeSavedDoc("b-7", 11, 1_700_000_031_000, "text", { text: "Still here" }),
    ];
    ui.sessionStream.seed(compactFoldLane, page2, false, 0, {
      hasBefore: false,
      beforeCursor: null,
      canonicalRowIds: page2.map((r) => r.id!),
      headRootId: "root-fold",
      headRevision: 11,
    });
    ui.sessionStream.setFollowingHistory(compactFoldLane, true);

    const rows = ui.sessionConversationRows("helper", "Principal");
    expect(rows.map((r) => ({ body: r.body, channel: r.channel ?? null, gapBefore: Boolean(r.gapBefore) }))).toEqual([
      { body: "Before gap", channel: null, gapBefore: false },
      { body: "", channel: "compaction", gapBefore: true },
      { body: "/compact keep the API decisions", channel: null, gapBefore: false },
      { body: "", channel: "compaction", gapBefore: false },
      { body: "/compact", channel: null, gapBefore: false },
      { body: "Still here", channel: null, gapBefore: false },
    ]);
    const compactions = rows.filter((r) => r.channel === "compaction");
    expect(compactions[0]?.compaction).toMatchObject({ phase: "ended", trigger: "manual" });

    // Non-followingHistory mixed live+saved stream: bare /compact before affirmative manual compaction folds cleanly too.
    const noteLane = ui.sessionLaneKey("inspector");
    ui.sessionStream.seed(
      noteLane,
      [
        { id: "u-1", role: "operator", when: 1, text: "/compact", settled: true },
        {
          id: "c-1",
          role: "system",
          channel: "compaction",
          when: 2,
          text: "",
          compaction: { operationId: "cmp-live", phase: "ended", trigger: "manual" },
        },
      ],
      false,
    );
    const noteLaneRows = ui.sessionConversationRows("inspector", "Principal");
    expect(noteLaneRows).toHaveLength(1);
    expect(noteLaneRows[0]).toMatchObject({
      channel: "compaction",
      compaction: { operationId: "cmp-live", phase: "ended", trigger: "manual" },
    });

    ui.dispose();
  });

  it("correlates manual compaction folding by exact clientMessageId witness when supplied and keeps both on mismatch", () => {
    const ctx = makeFakeCtx();
    const ui = new NexusUi(ctx);
    const makeSavedDoc = (
      id: string,
      rev: number,
      when: number,
      kind: string,
      data: Record<string, unknown>,
    ): NexusStreamRow => ({
      id,
      occurrenceId: id,
      role: "evidence",
      when,
      text: "",
      evidence: {
        binding: { agentId: "a_helper", gateway: "http://127.0.0.1:4100", sessionId: "s_helper" },
        recordingId: "rec_w",
        nativeVersion: { branchId: "main", fileIdentity: "file_w", revision: rev },
        entry: {
          branch_id: "main",
          ordinal: 0,
          revision: rev,
          record: {
            schema: "nexus.recording.hook.v1",
            kind: "nexus.recording.hook.v1",
            record_id: `rec_w_${rev}`,
            payload: { event: { document: { kind, data } } },
          },
        },
        kind,
        label: "agent hook observation",
      } as unknown as NexusStreamRow["evidence"],
    });

    const witnessLane = ui.sessionLaneKey("helper");
    const page = [
      // 1. Exact witness match (started carries clientMessageId, ended omits it) -> folds cleanly.
      makeSavedDoc("w-1", 1, 1_700_000_001_000, "user_input", {
        text: "/compact",
        clientMessageId: "req-match-1",
      }),
      makeSavedDoc("w-2", 2, 1_700_000_002_000, "compaction", {
        operationId: "cmp-match-1",
        source: "agy",
        phase: "started",
        trigger: "manual",
        clientMessageId: "req-match-1",
      }),
      makeSavedDoc("w-3", 3, 1_700_000_003_000, "compaction", {
        operationId: "cmp-match-1",
        source: "agy",
        phase: "ended",
        trigger: "manual",
      }),
      // 2. Witness mismatch (manual compaction from another console) -> MUST keep BOTH visible.
      makeSavedDoc("w-4", 4, 1_700_000_010_000, "user_input", {
        text: "/compact",
        clientMessageId: "req-lens-2",
      }),
      makeSavedDoc("w-5", 5, 1_700_000_011_000, "compaction", {
        operationId: "cmp-other-console",
        source: "agy",
        phase: "started",
        trigger: "manual",
        clientMessageId: "req-other-console-99",
      }),
      makeSavedDoc("w-6", 6, 1_700_000_012_000, "compaction", {
        operationId: "cmp-other-console",
        source: "agy",
        phase: "ended",
        trigger: "manual",
      }),
      // 3. Unwitnessed bare /compact followed by a witnessed manual compaction -> MUST keep BOTH.
      makeSavedDoc("w-7", 7, 1_700_000_020_000, "user_input", {
        text: "/compact",
      }),
      makeSavedDoc("w-8", 8, 1_700_000_021_000, "compaction", {
        operationId: "cmp-witnessed-only",
        source: "agy",
        phase: "started",
        trigger: "manual",
        client_message_id: "req-specific-77",
      }),
      makeSavedDoc("w-9", 9, 1_700_000_022_000, "compaction", {
        operationId: "cmp-witnessed-only",
        source: "agy",
        phase: "ended",
        trigger: "manual",
      }),
    ];
    ui.sessionStream.seed(witnessLane, page, false, 0, {
      hasBefore: false,
      beforeCursor: null,
      canonicalRowIds: page.map((r) => r.id!),
      headRootId: "root-witness",
      headRevision: 9,
    });
    ui.sessionStream.setFollowingHistory(witnessLane, true);

    const rows = ui.sessionConversationRows("helper", "Principal");
    expect(
      rows.map((r) => ({
        body: r.body,
        channel: r.channel ?? null,
        opId: r.compaction?.operationId ?? null,
        witness: r.compaction?.clientMessageId ?? r.clientMessageId ?? null,
      })),
    ).toEqual([
      { body: "", channel: "compaction", opId: "cmp-match-1", witness: "req-match-1" },
      { body: "/compact", channel: null, opId: null, witness: "req-lens-2" },
      { body: "", channel: "compaction", opId: "cmp-other-console", witness: "req-other-console-99" },
      { body: "/compact", channel: null, opId: null, witness: null },
      { body: "", channel: "compaction", opId: "cmp-witnessed-only", witness: "req-specific-77" },
    ]);

    ui.dispose();
  });
});
