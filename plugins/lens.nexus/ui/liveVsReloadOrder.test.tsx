// @vitest-environment jsdom
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { cleanup, render, screen, fireEvent } from "@testing-library/react";

const mockLogsSearch = vi.fn(async () => ({
  lines: [],
  total_scanned: 0,
  total_matched: 0,
  truncated: false,
  truncated_by: null,
  scope_fallback: null,
  capabilities: {
    driver_available: false,
    reason: null,
    semantic_available: false,
    vector_available: false,
  },
}));

vi.mock("@/runtime", () => ({
  useLensRuntime: () => ({
    logs: {
      sources: vi.fn(async () => ({
        sources: [],
        capabilities: {
          driver_available: false,
          reason: null,
          semantic_available: false,
          vector_available: false,
        },
      })),
      ingest: vi.fn(async () => ({
        ingested: 0,
        skipped: 0,
        sources_scanned: 0,
        capabilities: {
          driver_available: false,
          reason: null,
          semantic_available: false,
          vector_available: false,
        },
      })),
      search: mockLogsSearch,
      semanticSearch: vi.fn(async () => ({ hits: [], capabilities: {} })),
      facets: vi.fn(async () => ({
        components: [],
        levels: [],
        max_time: null,
        min_time: null,
        sources: [],
      })),
      window: vi.fn(async () => ({ lines: [] })),
    },
  }),
}));

vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => ({ sessionId: "s_drafter" }),
}));

import {
  resetChatOrderAuditForTests,
  getChatOrderAuditSnapshot,
  getSessionOrderAuditStats,
} from "@/lib/chatOrderAudit";
import { LogsDockSurface } from "@/ui/features/logs/LogsDockSurface";
import type { NexusConversationRow } from "./chatContract";
import {
  orderConversationRows,
  SessionOrderAuditor,
} from "./conversationOrder";
import {
  reconcileCachedConversationRows,
  sanitizeRowForLocalCache,
} from "./localChatCache";
import type { RecordingEvidence } from "./recordingEvidence";
import { SessionOutgoingRows } from "./sessionOutgoing";
import { NexusSessionStreamStore, type NexusStreamRow } from "./sessionStreamStore";
import { NexusUi, type NexusSessionLaneAuthority } from "./runtime";

function pactHookStreamRow(
  revision: number,
  doc: { kind: string; data: Record<string, unknown> },
  createdAtNs: number,
  options?: { file?: string; ordinal?: number; when?: number },
): NexusStreamRow {
  const file = options?.file ?? "pact_order_file";
  const ordinal = options?.ordinal ?? 0;
  const entry: Record<string, unknown> = {
    branch_id: "main",
    revision,
    ordinal,
    ...(createdAtNs > 0 ? { created_at_ns: createdAtNs } : {}),
    record: {
      schema: "nexus.recording.hook.v1",
      kind: "nexus.recording.hook.v1",
      record_id: `hook_${revision}_${ordinal}`,
      ...(createdAtNs > 0 ? { created_at_ns: createdAtNs } : {}),
      content_refs: [],
      external_refs: [],
      index_keys: ["nexus-hook:reload"],
      payload: {
        version: 1,
        binding: {
          gateway: "http://127.0.0.1:4100",
          agentId: "a_drafter",
          sessionId: "s_drafter",
        },
        generation: "gen-order",
        event: {
          protocol: "nexus.agent-hook/v1",
          invocationId: `inv_${revision}_${ordinal}`,
          binding: {
            agentId: "a_drafter",
            runtimeId: "s_drafter",
            sessionId: "s_drafter",
          },
          document: doc,
        },
      },
    },
  };
  return {
    id: `nexus-hook:v1:${file}:${revision}:${ordinal}`,
    occurrenceId: `nexus-hook:v1:${file}:${revision}:${ordinal}`,
    messageId: null,
    role: "evidence",
    source: "pact",
    when: options?.when ?? (createdAtNs > 0 ? Math.floor(createdAtNs / 1_000_000) : 0),
    text: `Saved evidence · ${doc.kind}`,
    evidence: {
      binding: {
        gateway: "http://127.0.0.1:4100",
        agentId: "a_drafter",
        sessionId: "s_drafter",
      },
      recordingId: "rec_order",
      nativeVersion: {
        fileIdentity: file,
        branchId: "main",
        revision,
      },
      entry,
      kind: doc.kind,
      label: "agent hook observation",
    } as unknown as RecordingEvidence,
  };
}

function makeRow(
  overrides: Partial<NexusConversationRow> & { key: string; body: string; when: number },
): NexusConversationRow {
  return {
    author: "Drafter",
    authorKind: "codex",
    sessionId: "s_drafter",
    mine: false,
    ...overrides,
  };
}

describe("single conversation-order authority across live, reload, cache, and logs", () => {
  beforeEach(() => {
    resetChatOrderAuditForTests();
    mockLogsSearch.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("1. Headless Codex (codex-acp, direct / NO proxy): hook confirmation -> rollout JSONL transcript_seen -> PACT reload produce identical order and 0 moves after PACT", () => {
    const stream = new NexusSessionStreamStore();
    let clock = 1_797_520_000_000;
    const outgoing = new SessionOutgoingRows({ now: () => clock });
    const auditor = new SessionOrderAuditor();
    const lane = "s_drafter";

    // Earlier completed turn already visible in PACT with real created_at_ns.
    const priorPrompt = makeRow({
      key: "u_prev",
      rowSource: "pact",
      mine: true,
      author: "Supervisor",
      authorKind: "human",
      body: "Check the settings panel",
      when: 1_797_519_900_000,
      order: { kind: "pact", fileIdentity: "pact_drafter", revision: 1, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "pact_drafter", revision: 1, ordinal: 0 },
    });
    const priorReply = makeRow({
      key: "a_prev",
      rowSource: "pact",
      body: "Looking at Settings now.",
      when: 1_797_519_910_000,
      order: { kind: "pact", fileIdentity: "pact_drafter", revision: 2, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "pact_drafter", revision: 2, ordinal: 0 },
    });

    // Operator sends a prompt to direct headless Codex (NO proxy installed/routed).
    const cid = "cm_drafter_direct_1";
    outgoing.begin(lane, {
      gateway: "http://127.0.0.1:4100",
      agentId: "a_drafter",
      sessionId: "s_drafter",
      clientMessageId: cid,
      text: "Drafter, don't we have more settings?",
      canonical: [priorPrompt, priorReply],
      isCurrent: () => true,
    });

    // Step A: ACP agent_message chunk arrives early + hook confirmation arrives WITHOUT nativePosition.
    const earlyAcpReply = makeRow({
      key: "acp_chunk_1",
      rowSource: "live",
      messageId: "acp_msg_1",
      body: "Yes, Projects and Roles settings are in the new tabs.",
      when: 1_797_520_005_000,
    });
    stream.applyBatch([
      {
        session: lane,
        op: "delivery_status",
        delivery: {
          kind: "hook_seen",
          tier: "hook",
          state: "sent",
          confirmed: true,
          proxyRouted: false,
          clientMessageId: cid,
          ts: 1_797_520_001_000,
        },
      },
    ]);
    outgoing.observe(stream);
    const afterHook = outgoing.project(lane, [priorPrompt, priorReply, earlyAcpReply], "Supervisor");
    auditor.observe(afterHook, {
      session: lane,
      harness: "codex",
      deliveryEvents: stream.getSnapshot(lane).deliveryEvents,
    });

    // Step B: 250ms later, Nexus emits Codex rollout JSONL transcript_seen with normalized transcript orderKey (NO proxy!).
    clock += 250;
    stream.applyBatch([
      {
        session: lane,
        op: "delivery_status",
        delivery: {
          kind: "transcript_seen",
          tier: "transcript",
          state: "sent",
          confirmed: true,
          confirmedBy: "transcript",
          proxyRouted: false,
          nativePosition: { index: 68036, tsMs: 1_797_520_000_500 },
          orderKey: { source: "transcript", index: 68036, tsMs: 1_797_520_000_500 },
          clientMessageId: cid,
          ts: 1_797_520_000_500,
        },
      },
    ]);
    const revBeforeRollout = outgoing.getRevision();
    outgoing.observe(stream);
    expect(outgoing.getRevision()).toBeGreaterThan(revBeforeRollout);

    const liveAfterRollout = outgoing.project(lane, [priorPrompt, priorReply, earlyAcpReply], "Supervisor");
    expect(liveAfterRollout.map((r) => r.body)).toEqual([
      "Check the settings panel",
      "Looking at Settings now.",
      "Drafter, don't we have more settings?",
      "Yes, Projects and Roles settings are in the new tabs.",
    ]);
    expect(liveAfterRollout[2]?.order).toEqual({
      kind: "transcript",
      index: 68036,
      tsMs: 1_797_520_000_500,
    });
    auditor.observe(liveAfterRollout, {
      session: lane,
      harness: "codex",
      deliveryEvents: stream.getSnapshot(lane).deliveryEvents,
    });

    // Step C: PACT records arrive with real created_at_ns; live order MUST equal reload order with 0 moves after PACT.
    const pactPrompt = makeRow({
      key: "pact_u_3",
      rowSource: "pact",
      clientMessageId: cid,
      mine: true,
      author: "Supervisor",
      authorKind: "human",
      body: "Drafter, don't we have more settings?",
      when: 1_797_520_000_500,
      order: { kind: "pact", fileIdentity: "pact_drafter", revision: 3, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "pact_drafter", revision: 3, ordinal: 0 },
    });
    const pactReply = makeRow({
      key: "acp_chunk_1",
      rowSource: "pact",
      messageId: "acp_msg_1",
      body: "Yes, Projects and Roles settings are in the new tabs.",
      when: 1_797_520_005_000,
      order: { kind: "pact", fileIdentity: "pact_drafter", revision: 4, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "pact_drafter", revision: 4, ordinal: 0 },
    });
    const liveWithPact = outgoing.project(
      lane,
      [priorPrompt, priorReply, pactReply, pactPrompt],
      "Supervisor",
    );
    const reloadFromPact = orderConversationRows([priorReply, pactReply, priorPrompt, pactPrompt]);

    expect(liveWithPact.map((r) => r.body)).toEqual(reloadFromPact.map((r) => r.body));
    expect(liveWithPact.map((r) => r.body)).toEqual([
      "Check the settings panel",
      "Looking at Settings now.",
      "Drafter, don't we have more settings?",
      "Yes, Projects and Roles settings are in the new tabs.",
    ]);
    auditor.observe(liveWithPact, {
      session: lane,
      harness: "codex",
      deliveryEvents: stream.getSnapshot(lane).deliveryEvents,
    });
    auditor.observe(reloadFromPact, {
      session: lane,
      harness: "codex",
      isReload: true,
    });

    const stats = getSessionOrderAuditStats(lane);
    expect(stats).not.toBeNull();
    expect(stats?.movesAfterPact).toBe(0);
    expect(stats?.pactDisagreements).toBe(0);
  });

  it("2. Proxy ON: handles queued-while-busy, compaction-immutable monotonic positions, and flags PACT disagreement without letting PACT override proxy order", () => {
    const stream = new NexusSessionStreamStore();
    let clock = 1_797_521_000_000;
    const outgoing = new SessionOutgoingRows({ now: () => clock });
    const auditor = new SessionOrderAuditor();
    const lane = "s_claude_proxy";

    const busyReply = makeRow({
      key: "reply_busy",
      rowSource: "pact",
      author: "planner",
      authorKind: "claude",
      sessionId: lane,
      body: "Finishing the previous turn.",
      when: 1_797_521_000_100,
      order: { kind: "pact", fileIdentity: "pact_planner", revision: 1, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "pact_planner", revision: 1, ordinal: 0 },
    });

    // Case 1: Queued while agent is busy -> stays pending (no proxy orderKey yet) until request carries it.
    outgoing.begin(lane, {
      gateway: "http://127.0.0.1:4100",
      agentId: "a_planner",
      sessionId: lane,
      clientMessageId: "cm_p1",
      text: "First queued prompt",
      canonical: [busyReply],
      isCurrent: () => true,
    });
    const whileQueued = outgoing.project(lane, [busyReply], "Supervisor");
    expect(whileQueued).toHaveLength(1);
    expect(outgoing.pendingAuxMessages(lane).map((m) => m.clientMessageId)).toEqual(["cm_p1"]);

    // Proxy observes request carrying cm_p1 at model index 14.
    clock += 500;
    stream.applyBatch([
      {
        session: lane,
        op: "delivery_status",
        delivery: {
          kind: "input_seen",
          tier: "proxy",
          state: "sent",
          confirmed: true,
          confirmedBy: "proxy",
          proxyRouted: true,
          nativePosition: { index: 14, tsMs: 1_797_521_000_500 },
          orderKey: { source: "proxy", index: 14, tsMs: 1_797_521_000_500 },
          clientMessageId: "cm_p1",
          ts: 1_797_521_000_500,
        },
      },
    ]);
    outgoing.observe(stream);
    const afterProxy1 = outgoing.project(lane, [busyReply], "Supervisor");
    expect(afterProxy1[1]?.order).toEqual({ kind: "proxy", index: 14, tsMs: 1_797_521_000_500 });

    // Case 3: After compaction shrinks the model request, Nexus keeps cm_p1 at 14 and assigns cm_p2 monotonic 15.
    // Even if a stale duplicate event tries to lower cm_p1 to index 2, proxy order stays immutable at 14.
    outgoing.begin(lane, {
      gateway: "http://127.0.0.1:4100",
      agentId: "a_planner",
      sessionId: lane,
      clientMessageId: "cm_p2",
      text: "Post-compaction prompt",
      canonical: afterProxy1,
      isCurrent: () => true,
    });
    stream.applyBatch([
      {
        session: lane,
        op: "delivery_status",
        delivery: {
          kind: "input_seen",
          tier: "proxy",
          state: "sent",
          confirmed: true,
          confirmedBy: "proxy",
          proxyRouted: true,
          nativePosition: { index: 2, tsMs: 1_797_521_002_000 },
          orderKey: { source: "proxy", index: 2, tsMs: 1_797_521_002_000 },
          clientMessageId: "cm_p1",
          ts: 1_797_521_002_000,
        },
      },
      {
        session: lane,
        op: "delivery_status",
        delivery: {
          kind: "input_seen",
          tier: "proxy",
          state: "sent",
          confirmed: true,
          confirmedBy: "proxy",
          proxyRouted: true,
          nativePosition: { index: 15, tsMs: 1_797_521_002_500 },
          orderKey: { source: "proxy", index: 15, tsMs: 1_797_521_002_500 },
          clientMessageId: "cm_p2",
          ts: 1_797_521_002_500,
        },
      },
    ]);
    outgoing.observe(stream);
    const afterCompaction = outgoing.project(lane, [busyReply], "Supervisor");
    expect(afterCompaction.map((r) => r.body)).toEqual([
      "Finishing the previous turn.",
      "First queued prompt",
      "Post-compaction prompt",
    ]);
    expect(afterCompaction[1]?.order).toEqual({ kind: "proxy", index: 14, tsMs: 1_797_521_000_500 });
    expect(afterCompaction[2]?.order).toEqual({ kind: "proxy", index: 15, tsMs: 1_797_521_002_500 });

    // PACT disagreement check: PACT recorded cm_p2 at rev 2 and cm_p1 at rev 3 (inverted vs proxy 14 < 15).
    // Proxy order MUST win (never overridden by PACT), and auditor MUST flag pactDisagreement=true!
    const pactP1 = makeRow({
      key: "u_p1",
      rowSource: "pact",
      clientMessageId: "cm_p1",
      mine: true,
      author: "Supervisor",
      authorKind: "human",
      sessionId: lane,
      body: "First queued prompt",
      when: 1_797_521_000_500,
      order: { kind: "proxy", index: 14, tsMs: 1_797_521_000_500 },
      pactOrder: { kind: "pact", fileIdentity: "pact_planner", revision: 3, ordinal: 0 },
    });
    const pactP2 = makeRow({
      key: "u_p2",
      rowSource: "pact",
      clientMessageId: "cm_p2",
      mine: true,
      author: "Supervisor",
      authorKind: "human",
      sessionId: lane,
      body: "Post-compaction prompt",
      when: 1_797_521_002_500,
      order: { kind: "proxy", index: 15, tsMs: 1_797_521_002_500 },
      pactOrder: { kind: "pact", fileIdentity: "pact_planner", revision: 2, ordinal: 0 },
    });
    const orderedDisagree = orderConversationRows([busyReply, pactP2, pactP1]);
    expect(orderedDisagree.map((r) => r.clientMessageId)).toEqual([undefined, "cm_p1", "cm_p2"]);

    auditor.observe([busyReply], { session: lane, harness: "claude" });
    const auditEvents = auditor.observe(orderedDisagree, { session: lane, harness: "claude" });
    expect(auditEvents.some((e) => e.pactDisagreement === true)).toBe(true);
    expect(getSessionOrderAuditStats(lane)?.pactDisagreements).toBeGreaterThan(0);
  });

  it("3. Back/Forward nav remount replay (operator repro): cache restore + live tail keeps earlier user prompts strictly ABOVE later replies", () => {
    const u1 = makeRow({
      key: "u_2342",
      rowSource: "pact",
      clientMessageId: "cm_2342",
      mine: true,
      author: "Supervisor",
      authorKind: "human",
      sessionId: "s_planner",
      body: "proxy should always be the authority",
      when: 1_797_522_120_000,
      order: { kind: "pact", fileIdentity: "pact_planner", revision: 100, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "pact_planner", revision: 100, ordinal: 0 },
    });
    const u2 = makeRow({
      key: "u_2345",
      rowSource: "pact",
      clientMessageId: "cm_2345",
      mine: true,
      author: "Supervisor",
      authorKind: "human",
      sessionId: "s_planner",
      body: "what about the frames?",
      when: 1_797_522_300_000,
      order: { kind: "pact", fileIdentity: "pact_planner", revision: 101, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "pact_planner", revision: 101, ordinal: 0 },
    });
    const framesReply = makeRow({
      key: "a_2348",
      rowSource: "pact",
      author: "planner",
      authorKind: "claude",
      sessionId: "s_planner",
      body: "The Frames answer is ready.",
      when: 1_797_522_480_000,
      order: { kind: "pact", fileIdentity: "pact_planner", revision: 102, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "pact_planner", revision: 102, ordinal: 0 },
    });

    // Save to localChatCache (must preserve order, pactOrder, clientMessageId, rowSource, and non-zero when).
    const cached = [u1, u2, framesReply]
      .map((row) => sanitizeRowForLocalCache(row))
      .filter((row): row is NexusConversationRow => row !== null);
    expect(cached).toHaveLength(3);
    for (const row of cached) {
      expect(row.when).toBeGreaterThan(0);
      expect(row.rowSource).toBe("pact");
      expect(row.pactOrder).toBeDefined();
    }

    // Back/Forward nav remount: live tail delivers the 23:48 reply BEFORE re-hydrating u1/u2.
    const remounted = reconcileCachedConversationRows(cached, [framesReply, u1, u2], {
      mode: "append",
    });
    expect(remounted.map((r) => r.key)).toEqual(["u_2342", "u_2345", "a_2348"]);

    // Even if a legacy cached reply had when=0, pactOrder keeps it AFTER u1/u2.
    const legacyZeroReply = { ...framesReply, when: 0 };
    const remountedLegacy = reconcileCachedConversationRows([legacyZeroReply, u1, u2], [u1, u2, legacyZeroReply], {
      mode: "append",
    });
    expect(remountedLegacy.map((r) => r.key)).toEqual(["u_2342", "u_2345", "a_2348"]);
  });

  it("4. PACT historyFollowRows projection carries real non-zero when and explicit rowSource='pact' on every projected row", () => {
    const ui = new NexusUi({
      backend: { invoke: async () => ({}) },
      events: { on: () => () => {} },
    } as never);
    const authority: NexusSessionLaneAuthority = {
      agentId: "a_drafter",
      sessionId: "s_drafter",
      gatewayUrl: "http://127.0.0.1:4100",
    };
    const key = ui.sessionLaneKey("Drafter", authority);
    const savedRows: NexusStreamRow[] = [
      pactHookStreamRow(
        1,
        { kind: "user_input", data: { clientMessageId: "cm_pact_ts_1", text: "Show real timestamp" } },
        1_797_523_000_123_000_000,
        { when: 0 }, // Even if wire `when` was 0, runtime extracts created_at_ns from the PACT record!
      ),
      pactHookStreamRow(
        2,
        { kind: "text", data: { itemId: "item_ts_2", text: "Stamped from PACT created_at_ns." } },
        1_797_523_001_456_000_000,
        { when: 0 },
      ),
      pactHookStreamRow(
        3,
        { kind: "turn_end", data: {} },
        1_797_523_002_000_000_000,
        { when: 0 },
      ),
    ];
    ui.sessionStream.seed(key, savedRows, false, 0, {
      canonicalRowIds: savedRows.map((row) => row.id!),
      canonicalContent: savedRows,
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      headRootId: "pact_order_file",
      headRevision: savedRows.length,
    });
    ui.sessionStream.setFollowingHistory(key, true);

    const projected = ui.sessionConversationRows("Drafter", "Supervisor", authority);
    expect(projected.map((r) => r.body)).toEqual([
      "Show real timestamp",
      "Stamped from PACT created_at_ns.",
    ]);
    for (const row of projected) {
      expect(row.when).toBeGreaterThan(0);
      expect(row.rowSource).toBe("pact");
      expect(row.pactOrder).toBeDefined();
    }
    expect(projected[0]?.when).toBe(1_797_523_000_123);
    expect(projected[1]?.when).toBe(1_797_523_001_456);
  });

  it("5. Pagination prepend (+N uniform shift) produces 0 false misplacements", () => {
    const auditor = new SessionOrderAuditor();
    const row3 = makeRow({
      key: "r3",
      rowSource: "pact",
      body: "Turn 3",
      when: 3000,
      order: { kind: "pact", fileIdentity: "f1", revision: 3, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "f1", revision: 3, ordinal: 0 },
    });
    const row4 = makeRow({
      key: "r4",
      rowSource: "pact",
      body: "Turn 4",
      when: 4000,
      order: { kind: "pact", fileIdentity: "f1", revision: 4, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "f1", revision: 4, ordinal: 0 },
    });
    auditor.observe([row3, row4], { session: "s_page", harness: "codex" });

    const row1 = makeRow({
      key: "r1",
      rowSource: "pact",
      body: "Turn 1",
      when: 1000,
      order: { kind: "pact", fileIdentity: "f1", revision: 1, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "f1", revision: 1, ordinal: 0 },
    });
    const row2 = makeRow({
      key: "r2",
      rowSource: "pact",
      body: "Turn 2",
      when: 2000,
      order: { kind: "pact", fileIdentity: "f1", revision: 2, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "f1", revision: 2, ordinal: 0 },
    });
    auditor.observe([row1, row2, row3, row4], { session: "s_page", harness: "codex" });

    const stats = getSessionOrderAuditStats("s_page");
    expect(stats?.misplacements ?? 0).toBe(0);
    expect(stats?.movesAfterPact ?? 0).toBe(0);
  });

  it("6. LogsDockSurface surfaces per-session misplacement counters and filters to lens.delivery.order_audit on click", () => {
    const auditor = new SessionOrderAuditor();
    const rA = makeRow({
      key: "ra",
      rowSource: "live",
      clientMessageId: "cm_audit_a",
      body: "Initial",
      when: 1000,
    });
    const rB = makeRow({
      key: "rb",
      rowSource: "live",
      body: "Reply",
      when: 2000,
    });
    auditor.observe([rB, rA], { session: "s_drafter", harness: "codex" });
    auditor.observe(
      [
        {
          ...rA,
          order: { kind: "transcript", index: 10, tsMs: 1000 },
        },
        rB,
      ],
      { session: "s_drafter", harness: "codex" },
    );

    expect(getChatOrderAuditSnapshot().totalMisplacements).toBe(1);
    expect(getChatOrderAuditSnapshot().totalMovesAfterPact).toBe(0);

    render(<LogsDockSurface paneId="logs-test" />);
    const pill = screen.getByTestId("logs-order-audit-counter");
    expect(pill.textContent).toContain("Order moves: 1");
    expect(pill.textContent).toContain("1 session");
    expect(pill.textContent).toContain("0 after PACT");
    fireEvent.click(pill);
    expect(mockLogsSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: expect.objectContaining({
          events: ["lens.delivery.order_audit"],
        }),
      }),
    );
  });

  it("7. findPrimaryPositionSlot never inverts same-authority proxy rows when PACT disagrees or timestamps skew", () => {
    // Regression: [A1(rev 1), U2(proxy 2, rev 2), A2(rev 3), U1(proxy 0, rev 4)]
    // U1 (proxy 0) MUST always render BEFORE U2 (proxy 2) regardless of PACT inversion or when=0/skewed timestamps.
    const a1 = makeRow({
      key: "a1",
      rowSource: "pact",
      body: "Reply 1",
      when: 0,
      order: { kind: "pact", fileIdentity: "f_inv", revision: 1, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "f_inv", revision: 1, ordinal: 0 },
    });
    const a2 = makeRow({
      key: "a2",
      rowSource: "pact",
      body: "Reply 2",
      when: 0,
      order: { kind: "pact", fileIdentity: "f_inv", revision: 3, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "f_inv", revision: 3, ordinal: 0 },
    });
    const u1 = makeRow({
      key: "u1",
      rowSource: "pact",
      mine: true,
      author: "Supervisor",
      authorKind: "human",
      clientMessageId: "cm_u1",
      body: "Earlier prompt (proxy 0)",
      when: 2000,
      order: { kind: "proxy", index: 0, tsMs: 2000 },
      pactOrder: { kind: "pact", fileIdentity: "f_inv", revision: 4, ordinal: 0 },
    });
    const u2 = makeRow({
      key: "u2",
      rowSource: "pact",
      mine: true,
      author: "Supervisor",
      authorKind: "human",
      clientMessageId: "cm_u2",
      body: "Later prompt (proxy 2)",
      when: 3000,
      order: { kind: "proxy", index: 2, tsMs: 3000 },
      pactOrder: { kind: "pact", fileIdentity: "f_inv", revision: 2, ordinal: 0 },
    });

    const ordered = orderConversationRows([a1, u2, a2, u1]);
    const u1Idx = ordered.findIndex((r) => r.key === "u1");
    const u2Idx = ordered.findIndex((r) => r.key === "u2");
    expect(u1Idx).toBeGreaterThanOrEqual(0);
    expect(u2Idx).toBeGreaterThan(u1Idx);
    expect(ordered.map((r) => r.key)).toEqual(["a1", "a2", "u1", "u2"]);

    // Also verify skewed timestamps without PACT never invert proxy 0 vs proxy 2.
    const a1Timed = makeRow({ key: "t_a1", rowSource: "live", body: "R1", when: 500 });
    const a2Timed = makeRow({ key: "t_a2", rowSource: "live", body: "R2", when: 2500 });
    const u1Skew = makeRow({
      key: "t_u1",
      rowSource: "live",
      mine: true,
      author: "Supervisor",
      authorKind: "human",
      body: "Proxy 0 skewed ts",
      when: 3000,
      order: { kind: "proxy", index: 0, tsMs: 3000 },
    });
    const u2Skew = makeRow({
      key: "t_u2",
      rowSource: "live",
      mine: true,
      author: "Supervisor",
      authorKind: "human",
      body: "Proxy 2 skewed ts",
      when: 1500,
      order: { kind: "proxy", index: 2, tsMs: 1500 },
    });
    const orderedSkew = orderConversationRows([a1Timed, u2Skew, a2Timed, u1Skew]);
    expect(orderedSkew.findIndex((r) => r.key === "t_u2")).toBeGreaterThan(
      orderedSkew.findIndex((r) => r.key === "t_u1"),
    );
  });

  it("8. SessionOrderAuditor counts only relative neighbour changes, ignoring prepends, middle insertions, and front prunes", () => {
    const auditor = new SessionOrderAuditor();
    const mk = (id: string, rev?: number) =>
      makeRow({
        key: id,
        messageId: id,
        rowSource: rev !== undefined ? "pact" : "live",
        body: id,
        when: 1000,
        ...(rev !== undefined
          ? {
              order: { kind: "pact" as const, fileIdentity: "f1", revision: rev, ordinal: 0 },
              pactOrder: { kind: "pact" as const, fileIdentity: "f1", revision: rev, ordinal: 0 },
            }
          : {}),
      });

    // Initial live view: [A, B, C]
    auditor.observe([mk("A"), mk("B"), mk("C")], { session: "s_rel", harness: "claude" });

    // Interleaved insertions + PACT arrival: [P0, A(rev 2), T1, B(rev 4), T2, T3, C(rev 7)]
    // Absolute indices shift +1, +2, +4, yet A < B < C relative order is 100% unchanged!
    const pactEvents = auditor.observe(
      [mk("P0", 1), mk("A", 2), mk("T1", 3), mk("B", 4), mk("T2", 5), mk("T3", 6), mk("C", 7)],
      { session: "s_rel", harness: "claude" },
    );
    expect(pactEvents.every((e) => e.moved_by === 0)).toBe(true);
    expect(getSessionOrderAuditStats("s_rel")?.misplacements ?? 0).toBe(0);

    // Front window trim + reload: drop P0, A -> [T1, B, T2, T3, C, D]
    // Zero relative changes, zero negative initialIndex!
    const trimEvents = auditor.observe(
      [mk("T1", 3), mk("B", 4), mk("T2", 5), mk("T3", 6), mk("C", 7), mk("D", 8)],
      { session: "s_rel", harness: "claude", isReload: true },
    );
    expect(trimEvents).toEqual([]);
    expect(getSessionOrderAuditStats("s_rel")?.misplacements ?? 0).toBe(0);

    // Genuine relative jump on reload: 2 rows [L1, L2] jump past 5 stationary rows [B, T2, T3, C, D]
    auditor.observe(
      [mk("L1"), mk("L2"), mk("B", 4), mk("T2", 5), mk("T3", 6), mk("C", 7), mk("D", 8)],
      { session: "s_rel2", harness: "claude" },
    );
    const jumpEvents = auditor.observe(
      [mk("B", 4), mk("T2", 5), mk("T3", 6), mk("C", 7), mk("D", 8), mk("L1"), mk("L2")],
      { session: "s_rel2", harness: "claude", isReload: true },
    );
    // Only the 2 rows that actually jumped past their neighbours are flagged (NOT the 5 stationary rows).
    expect(jumpEvents.map((e) => e.messageId)).toEqual(["L1", "L2"]);
    expect(jumpEvents.every((e) => e.moved_by === 5 && e.initialIndex >= 0)).toBe(true);
    expect(getSessionOrderAuditStats("s_rel2")?.misplacements).toBe(2);
  });

  it("9. Mid-turn sends replay (operator repro): 3 queued follow-ups with relative transcript index resets interleave live identically to reload", () => {
    const lane = "s_planner_midturn_1206";
    const auditor = new SessionOrderAuditor();

    // Live state around 12:07:01: Operator queued 3 messages mid-turn on a >256KB transcript.
    // Nexus snapshot_transcript_baseline fell back to line_count=0, emitting relative post-baseline
    // transcript indices (3, 2, 0) where the newest message got native_index=0.
    // Before this fix, comparePrimaryEntries sorted 0 < 2 < 3 and findPrimaryPositionSlot pushed
    // u1 and u2 past a1/a2/u3, grouping all three user prompts at the bottom until reload.
    const u1Live = makeRow({
      key: "pact:859",
      messageId: "mxsgs3rg",
      clientMessageId: "mxsgs3rg",
      rowSource: "pact",
      mine: true,
      author: "Supervisor",
      authorKind: "human",
      sessionId: lane,
      body: "also I can't hear anything",
      when: 1_797_566_770_000,
      order: { kind: "transcript", index: 3, tsMs: 1_797_566_770_000 },
      pactOrder: { kind: "pact", fileIdentity: "pact_planner", revision: 859, ordinal: 0 },
    });
    const a1Live = makeRow({
      key: "pact:861",
      messageId: "a_reply_1",
      rowSource: "pact",
      author: "planner",
      authorKind: "claude",
      sessionId: lane,
      body: "Reply to audio question.",
      when: 1_797_566_782_000,
      order: { kind: "pact", fileIdentity: "pact_planner", revision: 861, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "pact_planner", revision: 861, ordinal: 0 },
    });
    const u2Live = makeRow({
      key: "pact:863",
      messageId: "mxsguky0",
      clientMessageId: "mxsguky0",
      rowSource: "pact",
      mine: true,
      author: "Supervisor",
      authorKind: "human",
      sessionId: lane,
      body: "why doesn't mention work",
      when: 1_797_566_800_000,
      order: { kind: "transcript", index: 2, tsMs: 1_797_566_800_000 },
      pactOrder: { kind: "pact", fileIdentity: "pact_planner", revision: 863, ordinal: 0 },
    });
    const a2Live = makeRow({
      key: "pact:865",
      messageId: "a_reply_2",
      rowSource: "pact",
      author: "planner",
      authorKind: "claude",
      sessionId: lane,
      body: "Reply to mention question.",
      when: 1_797_566_812_000,
      order: { kind: "pact", fileIdentity: "pact_planner", revision: 865, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "pact_planner", revision: 865, ordinal: 0 },
    });
    const u3LiveUnrecorded = makeRow({
      key: "outgoing:mxsgvfoj",
      messageId: "mxsgvfoj",
      clientMessageId: "mxsgvfoj",
      rowSource: "live",
      mine: true,
      author: "Supervisor",
      authorKind: "human",
      sessionId: lane,
      body: "I need a hot fix",
      when: 1_797_566_821_000,
      order: { kind: "transcript", index: 0, tsMs: 1_797_566_821_000 },
    });

    const liveOrdered = orderConversationRows([a1Live, a2Live, u3LiveUnrecorded, u1Live, u2Live]);
    expect(liveOrdered.map((r) => r.messageId)).toEqual([
      "mxsgs3rg",
      "a_reply_1",
      "mxsguky0",
      "a_reply_2",
      "mxsgvfoj",
    ]);
    auditor.observe(liveOrdered, { session: lane, harness: "claude" });

    // PACT catches up for u3 + reply 3; reload drops transient delivery events and uses PACT order.
    const u3Pact = makeRow({
      ...u3LiveUnrecorded,
      key: "pact:867",
      rowSource: "pact",
      order: { kind: "pact", fileIdentity: "pact_planner", revision: 867, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "pact_planner", revision: 867, ordinal: 0 },
    });
    const a3Pact = makeRow({
      key: "pact:869",
      messageId: "a_reply_3",
      rowSource: "pact",
      author: "planner",
      authorKind: "claude",
      sessionId: lane,
      body: "Hotfix is on the way.",
      when: 1_797_566_835_000,
      order: { kind: "pact", fileIdentity: "pact_planner", revision: 869, ordinal: 0 },
      pactOrder: { kind: "pact", fileIdentity: "pact_planner", revision: 869, ordinal: 0 },
    });
    const reloadOrdered = orderConversationRows([
      { ...u1Live, order: u1Live.pactOrder! },
      a1Live,
      { ...u2Live, order: u2Live.pactOrder! },
      a2Live,
      u3Pact,
      a3Pact,
    ]);
    expect(reloadOrdered.map((r) => r.messageId)).toEqual([
      "mxsgs3rg",
      "a_reply_1",
      "mxsguky0",
      "a_reply_2",
      "mxsgvfoj",
      "a_reply_3",
    ]);
    const auditEvents = auditor.observe(reloadOrdered, { session: lane, harness: "claude", isReload: true });
    expect(auditEvents.every((e) => e.moved_by === 0)).toBe(true);
    expect(getSessionOrderAuditStats(lane)?.misplacements ?? 0).toBe(0);
    expect(getSessionOrderAuditStats(lane)?.movesAfterPact ?? 0).toBe(0);

    // Also verify all 3 mid-turn messages unrecorded in PACT yet with tied native_index=0 still interleave cleanly.
    const liveTied = orderConversationRows([
      makeRow({ key: "ta1", messageId: "ta1", rowSource: "live", body: "R1", when: 20_000 }),
      makeRow({ key: "ta2", messageId: "ta2", rowSource: "live", body: "R2", when: 40_000 }),
      makeRow({
        key: "tu3",
        messageId: "tu3",
        rowSource: "live",
        mine: true,
        body: "Q3",
        when: 50_000,
        order: { kind: "transcript", index: 0, tsMs: 50_000 },
      }),
      makeRow({
        key: "tu1",
        messageId: "tu1",
        rowSource: "live",
        mine: true,
        body: "Q1",
        when: 10_000,
        order: { kind: "transcript", index: 0, tsMs: 10_000 },
      }),
      makeRow({
        key: "tu2",
        messageId: "tu2",
        rowSource: "live",
        mine: true,
        body: "Q2",
        when: 30_000,
        order: { kind: "transcript", index: 0, tsMs: 30_000 },
      }),
    ]);
    expect(liveTied.map((r) => r.messageId)).toEqual(["tu1", "ta1", "tu2", "ta2", "tu3"]);

    // Permutation-invariance & strict transitivity check (zero skew-window cycle):
    // 1s-spaced sends A@10s (idx=3), B@11s (idx=2), C@12.5s (idx=0) must produce
    // the exact same order [A, B, C] under every input permutation.
    const rowA = makeRow({
      key: "p_a",
      messageId: "A",
      rowSource: "live",
      mine: true,
      body: "Prompt A",
      when: 10_000,
      order: { kind: "transcript", index: 3, tsMs: 10_000 },
    });
    const rowB = makeRow({
      key: "p_b",
      messageId: "B",
      rowSource: "live",
      mine: true,
      body: "Prompt B",
      when: 11_000,
      order: { kind: "transcript", index: 2, tsMs: 11_000 },
    });
    const rowC = makeRow({
      key: "p_c",
      messageId: "C",
      rowSource: "live",
      mine: true,
      body: "Prompt C",
      when: 12_500,
      order: { kind: "transcript", index: 0, tsMs: 12_500 },
    });
    const perms = [
      [rowA, rowB, rowC],
      [rowA, rowC, rowB],
      [rowB, rowA, rowC],
      [rowB, rowC, rowA],
      [rowC, rowA, rowB],
      [rowC, rowB, rowA],
    ];
    for (const perm of perms) {
      expect(orderConversationRows(perm).map((r) => r.messageId)).toEqual(["A", "B", "C"]);
    }
  });

  it("10. transcript/proxy user prompt with PACT order never teleports above PACT predecessors or drifts below live assistant replies", () => {
    const file = "f_order";
    // Earlier PACT history row at index 0 whose `when` is skewed AFTER the user's transcript tsMs.
    const earlierReplySkewed = makeRow({
      key: "a_early",
      messageId: "a_early",
      rowSource: "pact",
      mine: false,
      author: "planner",
      authorKind: "agent",
      body: "Earlier answer",
      when: 90_000,
      pactOrder: { kind: "pact", fileIdentity: file, revision: 10, ordinal: 0 },
      order: { kind: "pact", fileIdentity: file, revision: 10, ordinal: 0 },
    });
    const earlierPrompt = makeRow({
      key: "u_prev",
      messageId: "u_prev",
      rowSource: "pact",
      mine: true,
      author: "supervisor",
      authorKind: "human",
      body: "Previous prompt",
      when: 15_000,
      pactOrder: { kind: "pact", fileIdentity: file, revision: 20, ordinal: 0 },
      order: { kind: "pact", fileIdentity: file, revision: 20, ordinal: 0 },
    });
    // Current user message confirmed by transcript AND recorded in PACT rev 30.
    const currentPrompt = makeRow({
      key: "u_curr",
      clientMessageId: "lens:nexus:planner:mxtp583d:qa5v9k8d",
      messageId: "u_curr",
      rowSource: "pact",
      mine: true,
      author: "supervisor",
      authorKind: "human",
      body: "Current prompt",
      when: 20_000,
      pactOrder: { kind: "pact", fileIdentity: file, revision: 30, ordinal: 0 },
      order: { kind: "transcript", index: 12, tsMs: 20_000 },
    });
    // Live streaming assistant replies that have NOT been recorded in PACT yet
    // (one undated `when: 0`, one same-ms `when: 20_000`).
    const liveReply1 = makeRow({
      key: "a_live_1",
      messageId: "a_live_1",
      rowSource: "live",
      mine: false,
      author: "planner",
      authorKind: "agent",
      body: "Live chunk 1",
      when: 0,
      order: { kind: "arrival", tsMs: 0 },
    });
    const liveReply2 = makeRow({
      key: "a_live_2",
      messageId: "a_live_2",
      rowSource: "live",
      mine: false,
      author: "planner",
      authorKind: "agent",
      body: "Live chunk 2",
      when: 20_000,
      order: { kind: "arrival", tsMs: 20_000 },
    });

    const auditor = new SessionOrderAuditor();
    const promptsOnlyOrder = orderConversationRows([earlierReplySkewed, earlierPrompt, currentPrompt]);
    expect(promptsOnlyOrder.map((r) => r.key)).toEqual(["a_early", "u_prev", "u_curr"]);
    auditor.observe(promptsOnlyOrder, { session: "s_claude_order", viewerId: "main", harness: "claude" });

    const firstLiveReplyOrder = orderConversationRows([earlierReplySkewed, earlierPrompt, currentPrompt, liveReply1]);
    expect(firstLiveReplyOrder.map((r) => r.key)).toEqual(["a_early", "u_prev", "u_curr", "a_live_1"]);
    const firstLiveReplyMoves = auditor.observe(firstLiveReplyOrder, { session: "s_claude_order", viewerId: "main", harness: "claude" });
    expect(firstLiveReplyMoves.every((e) => e.moved_by === 0)).toBe(true);

    const secondLiveReplyOrder = orderConversationRows([earlierReplySkewed, earlierPrompt, currentPrompt, liveReply1, liveReply2]);
    expect(secondLiveReplyOrder.map((r) => r.key)).toEqual(["a_early", "u_prev", "u_curr", "a_live_1", "a_live_2"]);
    const secondLiveReplyMoves = auditor.observe(secondLiveReplyOrder, { session: "s_claude_order", viewerId: "main", harness: "claude" });
    expect(secondLiveReplyMoves.every((e) => e.moved_by === 0)).toBe(true);
  });

  it("an index-only transcript prompt stays behind earlier live replies as PACT arrives", () => {
    const replies = Array.from({ length: 74 }, (_, i) => makeRow({
      key: `reply-${i}`, body: "Reply", mine: false, authorKind: "codex", when: 1000 + i,
      order: { kind: "arrival", tsMs: 1000 + i },
    }));
    const prompt = makeRow({
      key: "next", body: "Next", mine: true, authorKind: "human", when: 2000,
      order: { kind: "transcript", index: 8 },
      pactOrder: { kind: "pact", fileIdentity: "lane", revision: 20, ordinal: 0 },
    });
    const order = (row: typeof prompt) =>
      orderConversationRows([...replies, row]).map(item => item.key);
    const expected = [...replies.map(item => item.key), "next"];
    expect(order(prompt)).toEqual(expected);
    expect(order({ ...prompt, pactOrder: undefined })).toEqual(expected);
    expect(order({ ...prompt, order: { kind: "transcript", index: 8, tsMs: 900 } })[0]).toBe("next");
  });

  it("10b. liveReplyMatch never catches earlier non-PACT rows (headless reply A before prompt B; earlier channel agent message before proxy prompt)", () => {
    // Counterexample (a): headless agy/Codex — prompt A (PACT), A's unrecorded reply (when 11s),
    // prompt B (transcript + PACT, ts 20s) => must render [A, reply, B], NOT [A, B, reply].
    const file = "f_headless";
    const promptA = makeRow({
      key: "u_a",
      messageId: "u_a",
      rowSource: "pact",
      mine: true,
      author: "supervisor",
      authorKind: "human",
      body: "Prompt A",
      when: 10_000,
      pactOrder: { kind: "pact", fileIdentity: file, revision: 10, ordinal: 0 },
      order: { kind: "pact", fileIdentity: file, revision: 10, ordinal: 0 },
    });
    const replyAUnrecorded = makeRow({
      key: "a_reply_unrecorded",
      messageId: "a_reply_unrecorded",
      rowSource: "live",
      mine: false,
      author: "codex",
      authorKind: "agent",
      body: "Unrecorded reply to A",
      when: 11_000,
      order: { kind: "arrival", tsMs: 11_000 },
    });
    const promptB = makeRow({
      key: "u_b",
      messageId: "u_b",
      rowSource: "pact",
      mine: true,
      author: "supervisor",
      authorKind: "human",
      body: "Prompt B",
      when: 20_000,
      pactOrder: { kind: "pact", fileIdentity: file, revision: 20, ordinal: 0 },
      order: { kind: "transcript", index: 2, tsMs: 20_000 },
    });
    expect(orderConversationRows([promptA, replyAUnrecorded, promptB]).map((r) => r.key)).toEqual([
      "u_a",
      "a_reply_unrecorded",
      "u_b",
    ]);

    // Counterexample (b): channel — another agent's earlier non-PACT message (5s),
    // followed by my proxy prompt (20s, carrying PACT order) => must render [other, prompt].
    const otherAgentMsg = makeRow({
      key: "ch_other",
      messageId: "ch_other",
      rowSource: "live",
      mine: false,
      author: "tracker",
      authorKind: "agent",
      body: "Earlier channel message from tracker",
      when: 5_000,
      order: { kind: "arrival", tsMs: 5_000 },
    });
    const myProxyPrompt = makeRow({
      key: "ch_me",
      messageId: "ch_me",
      rowSource: "pact",
      mine: true,
      author: "supervisor",
      authorKind: "human",
      body: "My later proxy prompt",
      when: 20_000,
      pactOrder: { kind: "pact", fileIdentity: "f_chan", revision: 5, ordinal: 0 },
      order: { kind: "proxy", index: 1, tsMs: 20_000 },
    });
    expect(orderConversationRows([otherAgentMsg, myProxyPrompt]).map((r) => r.key)).toEqual([
      "ch_other",
      "ch_me",
    ]);
  });

  it("11. runtime.ts sessionConversationRows anchors tail live agy row via afterAnchors so it never splices backward above PACT history", () => {
    const ui = new NexusUi({
      backend: { invoke: async () => ({}) },
      events: { on: () => () => {} },
    } as never);
    const authority: NexusSessionLaneAuthority = {
      agentId: "a_drafter",
      sessionId: "s_drafter",
      gatewayUrl: "http://127.0.0.1:4100",
    };
    const key = ui.sessionLaneKey("Drafter", authority);

    // Saved PACT rows: prompt at 50s, committed reply at 60s (item_agy_2).
    const saved1 = pactHookStreamRow(
      1,
      { kind: "user_input", data: { clientMessageId: "cm_agy_1", text: "PACT prompt 1" } },
      50_000_000_000,
    );
    const saved2 = pactHookStreamRow(
      2,
      { kind: "text", data: { itemId: "item_agy_2", text: "PACT committed reply 2" } },
      60_000_000_000,
    );
    // Live rows: item_agy_2 matches saved2 (setting lastMatchedKey), followed by an
    // unmatched tail agy row whose step timestamp (55s) precedes saved2's PACT commit ts (60s),
    // with NO subsequent matched live row (nextMatchedKey === null).
    const liveMatched: NexusStreamRow = {
      id: "live_m2",
      messageId: "item_agy_2",
      role: "agent",
      text: "PACT committed reply 2",
      when: 60_000,
      settled: true,
    };
    const liveTail: NexusStreamRow = {
      id: "live_tail_3",
      messageId: "item_agy_3",
      role: "agent",
      text: "Live agy tail row",
      when: 55_000,
      settled: false,
    };

    ui.sessionStream.seed(key, [saved1, saved2, liveMatched, liveTail], true, 0, {
      canonicalRowIds: [saved1.id!, saved2.id!],
      canonicalContent: [saved1, saved2],
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      headRootId: "pact_order_file",
      headRevision: 2,
    });
    ui.sessionStream.setFollowingHistory(key, false);

    const projectedLive = ui.sessionConversationRows("Drafter", "Supervisor", authority);
    expect(projectedLive.map((r) => r.body)).toEqual([
      "PACT prompt 1",
      "PACT committed reply 2",
      "Live agy tail row",
    ]);
    // Verify the real runtime.ts:7250 path stamped afterAnchors onto the tail live row.
    const tailOrder = projectedLive[2]?.order;
    expect(tailOrder?.kind).toBe("arrival");
    if (tailOrder?.kind === "arrival") {
      expect(tailOrder.afterAnchors).toEqual([projectedLive[1]!.key]);
    }

    // When PACT catches up with live_tail at revision 3, zero order movement occurs.
    const auditor = new SessionOrderAuditor();
    auditor.observe(projectedLive, { session: "s_agy_tail", viewerId: "main:s_drafter", harness: "agy" });
    const saved3 = pactHookStreamRow(
      3,
      { kind: "text", data: { itemId: "item_agy_3", text: "Live agy tail row" } },
      65_000_000_000,
    );
    ui.sessionStream.seed(key, [saved1, saved2, saved3], false, 1, {
      canonicalRowIds: [saved1.id!, saved2.id!, saved3.id!],
      canonicalContent: [saved1, saved2, saved3],
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      headRootId: "pact_order_file",
      headRevision: 3,
    });
    const projectedPact = ui.sessionConversationRows("Drafter", "Supervisor", authority);
    expect(projectedPact.map((r) => r.body)).toEqual([
      "PACT prompt 1",
      "PACT committed reply 2",
      "Live agy tail row",
    ]);
    const events = auditor.observe(projectedPact, {
      session: "s_agy_tail",
      viewerId: "main:s_drafter",
      harness: "agy",
    });
    expect(events.every((e) => e.moved_by === 0)).toBe(true);
  });

  it("12. SessionOrderAuditor ignores stale-epoch window trims and isolates concurrent viewers for the same session", () => {
    const file = "f_win";
    const mkPact = (n: number) =>
      makeRow({
        key: `r_${n}`,
        messageId: `m_${n}`,
        rowSource: "pact",
        body: `Row ${n}`,
        when: 1000 + n * 10,
        pactOrder: { kind: "pact", fileIdentity: file, revision: n, ordinal: 0 },
        order: { kind: "pact", fileIdentity: file, revision: n, ordinal: 0 },
      });
    const fullWindow = Array.from({ length: 40 }, (_, i) => mkPact(i + 1));
    const tailWindow = fullWindow.slice(25); // 15 tail rows (indices 0..14)

    const auditor = new SessionOrderAuditor();
    // 1. Single viewer trims from 40 rows to 15 tail rows, then expands back to 40 rows:
    //    older rows r_1..r_25 were absent during the tail epoch and must NOT cause phantom moves.
    auditor.observe(fullWindow, { session: "s_win", viewerId: "main", harness: "agy" });
    const evTrim = auditor.observe(tailWindow, { session: "s_win", viewerId: "main", harness: "agy" });
    const evExpand = auditor.observe(fullWindow, { session: "s_win", viewerId: "main", harness: "agy" });
    expect(evTrim.filter((e) => e.moved_by !== 0)).toHaveLength(0);
    expect(evExpand.filter((e) => e.moved_by !== 0)).toHaveLength(0);

    // 2. Concurrent second viewer (e.g. Peek card or split pane) alternating with main pane on same session:
    auditor.observe(tailWindow, { session: "s_win", viewerId: "peek", harness: "agy" });
    const evMainAfterPeek = auditor.observe(fullWindow, { session: "s_win", viewerId: "main", harness: "agy" });
    const evPeekAfterMain = auditor.observe(tailWindow, { session: "s_win", viewerId: "peek", harness: "agy" });
    expect(evMainAfterPeek.filter((e) => e.moved_by !== 0)).toHaveLength(0);
    expect(evPeekAfterMain.filter((e) => e.moved_by !== 0)).toHaveLength(0);
  });
});
