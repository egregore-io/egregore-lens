// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BridgeChatReader,
  BridgeLiveHub,
  anyBridgeChatEnabled,
  isBridgeChatEnabled,
  isBridgeHeadedChatEnabled,
  joinHistoryWithBridgeRows,
  resetBridgeChatEnabledCacheForTests,
  setBridgeChatEnabled,
  setBridgeHeadedChatEnabled,
  shouldReadChatOverBridge,
  shouldReadHeadedChatOverBridge,
  type BridgeLiveTransport,
} from "./bridgeChatReader";
import type { NexusConversationRow } from "./chatContract";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";
import { resetNexusStatusCacheForTest } from "./nexusStatusCache";

const phone = vi.hoisted(() => ({ data: new Map<string, unknown>(), active: false }));
vi.mock("@/lib/phoneCache", () => ({
  phoneRead: async (key: string) => structuredClone(phone.data.get(key)),
  phoneWrite: async (key: string, value: unknown) => { phone.data.set(key, structuredClone(value)); },
  phoneCacheActive: () => phone.active,
  subscribePhoneCacheReset: () => () => undefined,
  phoneStorage: {
    getItem: (key: string) => phone.data.get(key) ?? null,
    setItem: (key: string, value: string) => phone.data.set(key, value),
    removeItem: (key: string) => phone.data.delete(key),
  },
}));

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(k: string) { return map.get(k) ?? null; },
    key(i: number) { return [...map.keys()][i] ?? null; },
    removeItem(k: string) { map.delete(k); },
    setItem(k: string, v: string) { map.set(k, v); },
  };
}

const instances: NexusUi[] = [];
afterEach(() => {
  while (instances.length) instances.pop()?.dispose();
  resetBridgeChatEnabledCacheForTests();
  resetNexusStatusCacheForTest();
});

describe("headless bridge chat reader", () => {
  it("gates reading over the bridge on per-agent switch, headless mode, and live capability", () => {
    const storage = memoryStorage();
    expect(isBridgeChatEnabled("a_scout", storage)).toBe(false);
    expect(anyBridgeChatEnabled(storage)).toBe(false);
    expect(
      shouldReadChatOverBridge({ agentId: "a_scout", isHeadless: true, bridgeAvailable: true, storage }),
    ).toBe(false);

    setBridgeChatEnabled("a_scout", true, storage);
    expect(isBridgeChatEnabled("a_scout", storage)).toBe(true);
    expect(anyBridgeChatEnabled(storage)).toBe(true);
    expect(
      shouldReadChatOverBridge({ agentId: "a_scout", isHeadless: true, bridgeAvailable: true, storage }),
    ).toBe(true);
    expect(
      shouldReadChatOverBridge({ agentId: "a_scout", isHeadless: false, bridgeAvailable: true, storage }),
    ).toBe(false);
    expect(
      shouldReadChatOverBridge({ agentId: "a_scout", isHeadless: true, bridgeAvailable: false, storage }),
    ).toBe(false);
    expect(
      shouldReadChatOverBridge({ agentId: "a_other", isHeadless: true, bridgeAvailable: true, storage }),
    ).toBe(false);
  });

  it("starts after restart when at least one agent is enabled, and never connects when none are enabled", async () => {
    const storage = memoryStorage();
    const onEventSpy = vi.fn(() => () => {});
    const statusSpy = vi.fn(async () => ({ available: true, reason: "connected" }));
    const transport: BridgeLiveTransport = {
      status: statusSpy,
      onEvent: onEventSpy,
    };

    // With no agents enabled: ensureStartedIfEnabled does nothing and never connects.
    const idleHub = new BridgeLiveHub(transport);
    expect(idleHub.ensureStartedIfEnabled(storage)).toBe(false);
    expect(idleHub.isStarted()).toBe(false);
    expect(onEventSpy).not.toHaveBeenCalled();

    // Persist an enabled agent, then simulate a fresh Lens restart with a new hub instance.
    setBridgeChatEnabled("a_scout", true, storage);
    const restartedHub = new BridgeLiveHub(transport);
    expect(restartedHub.ensureStartedIfEnabled(storage)).toBe(true);
    expect(restartedHub.isStarted()).toBe(true);
    expect(onEventSpy).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(restartedHub.isAvailable()).toBe(true);

    // Disabling the last agent stops the hub cleanly.
    restartedHub.setAgentEnabled("a_scout", false, storage);
    expect(restartedHub.isStarted()).toBe(false);
  });

  it("isolates two sessions of the same agent in one replay and excludes helper sub-streams", () => {
    const replay = [
      {
        walKey: "s_old:t_1",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 1,
            bridgeSeq: 1,
            agentId: "a_scout",
            sessionId: "s_old",
            step: 100,
            data: { pieceKind: "text", turnId: "t_1", payload: { text: "Old session reply" } },
          },
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 2,
            bridgeSeq: 2,
            agentId: "a_scout",
            sessionId: "s_new",
            step: 200,
            data: { pieceKind: "text", turnId: "t_2", payload: { text: "New session reply" } },
          },
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 3,
            bridgeSeq: 3,
            agentId: "a_scout",
            sessionId: "s_new",
            helperId: "helper_1",
            step: 201,
            data: { pieceKind: "text", turnId: "t_2", payload: { text: "Helper sub-stream" } },
          },
        ],
      },
    ];

    const oldReader = new BridgeChatReader("a_scout", "s_old");
    const newReader = new BridgeChatReader("a_scout", "s_new");
    oldReader.ingestReplay(replay);
    newReader.ingestReplay(replay);

    expect(oldReader.rows().map((r) => r.body)).toEqual(["Old session reply"]);
    expect(newReader.rows().map((r) => r.body)).toEqual(["New session reply"]);
  });

  it("rebuilds cleanly after a live.gap in the middle of an answer with no missing chunks or duplicates", async () => {
    const storage = memoryStorage();
    setBridgeChatEnabled("a_scout", true, storage);
    type EmitFn = Parameters<BridgeLiveTransport["onEvent"]>[0];
    const emitRef: { current: EmitFn | null } = { current: null };
    const transport: BridgeLiveTransport = {
      async status() {
        return { available: true, reason: "connected" };
      },
      onEvent(listener) {
        emitRef.current = listener;
        return () => { emitRef.current = null; };
      },
    };
    const hub = new BridgeLiveHub(transport);
    hub.ensureStartedIfEnabled(storage);
    await Promise.resolve();

    // First half of an answer arrives live
    emitRef.current?.({
      type: "event",
      event: "live.piece",
      data: {
        event: "live.piece",
        bootId: "boot-1",
        liveSeq: 1,
        bridgeSeq: 1,
        agentId: "a_scout",
        sessionId: "s_scout",
        step: 100,
        data: { pieceKind: "text", turnId: "t_1", payload: { text: "First half " } },
      },
    });
    expect(hub.rowsForHeadlessSession("a_scout", "s_scout", true, storage)?.[0]?.body).toBe("First half ");

    // Gap arrives, followed by a fresh subscribed snapshot containing the running answer
    emitRef.current?.({ type: "gap" });
    emitRef.current?.({
      type: "subscribed",
      snapshot: {
        openTurns: [
          {
            sessionId: "s_scout",
            agentId: "a_scout",
            turnId: "t_1",
            ended: false,
            frames: [
              {
                event: "live.piece",
                bootId: "boot-1",
                liveSeq: 1,
                bridgeSeq: 1,
                agentId: "a_scout",
                sessionId: "s_scout",
                step: 100,
                data: { pieceKind: "text", turnId: "t_1", payload: { text: "First half " } },
              },
              {
                event: "live.piece",
                bootId: "boot-1",
                liveSeq: 2,
                bridgeSeq: 2,
                agentId: "a_scout",
                sessionId: "s_scout",
                step: 100,
                data: { pieceKind: "text", turnId: "t_1", payload: { text: "and second half." } },
              },
            ],
          },
        ],
      },
      replay: [],
    });

    const rebuilt = hub.rowsForHeadlessSession("a_scout", "s_scout", true, storage);
    expect(rebuilt).toHaveLength(1);
    expect(rebuilt?.[0]?.body).toBe("First half and second half.");
    hub.stop();
  });

  it("draws tool steps as tool rows and logs unknown piece kinds without rendering them", () => {
    const unknownLogged: string[] = [];
    const reader = new BridgeChatReader("a_scout", "s_scout", {
      onUnknownPiece: (piece) => unknownLogged.push(piece.pieceKind),
    });

    reader.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 1,
      bridgeSeq: 1,
      agentId: "a_scout",
      sessionId: "s_scout",
      step: 100,
      data: {
        pieceKind: "tool_use",
        turnId: "t_1",
        payload: { toolCallId: "call_1", name: "read_file", input: { path: "README.md" } },
      },
    });
    reader.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 2,
      bridgeSeq: 2,
      agentId: "a_scout",
      sessionId: "s_scout",
      step: 101,
      data: {
        pieceKind: "tool_result",
        turnId: "t_1",
        payload: { toolCallId: "call_1", result: "ok" },
      },
    });
    reader.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 3,
      bridgeSeq: 3,
      agentId: "a_scout",
      sessionId: "s_scout",
      step: 102,
      data: {
        pieceKind: "mystery_future_kind",
        turnId: "t_1",
        payload: { foo: "bar" },
      },
    });

    const rows = reader.rows({ author: "scout", me: "operator" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tool: {
        id: "call_1",
        name: "read_file",
        status: "done",
        args: '{"path":"README.md"}',
        result: "ok",
      },
    });
    expect(unknownLogged).toEqual(["mystery_future_kind"]);
  });

  it("joins pre-WAL legacy history and pending local sends cleanly at the bridge seam", () => {
    const legacyRows: (NexusConversationRow & { outgoingStatus?: "waiting" | "not_delivered" })[] = [
      {
        key: "old-1",
        author: "operator",
        authorKind: "human",
        sessionId: "s_scout",
        mine: true,
        when: 1000,
        body: "Older question before WAL",
        messageId: "m_old",
      },
      {
        key: "seam-user",
        author: "operator",
        authorKind: "human",
        sessionId: "s_scout",
        mine: true,
        when: 2000,
        body: "Confirmed in bridge",
        messageId: "m_seam",
      },
      {
        key: "inflight-user",
        author: "operator",
        authorKind: "human",
        sessionId: "s_scout",
        mine: true,
        when: 3000,
        body: "Still sending",
        clientMessageId: "c_pending",
        outgoingStatus: "waiting",
      },
    ];
    const bridgeRows: NexusConversationRow[] = [
      {
        key: "bridge:100:m_seam",
        rowSource: "live",
        order: { kind: "step", step: 100, liveSeq: 1, bridgeSeq: 1 },
        author: "operator",
        authorKind: "human",
        sessionId: "s_scout",
        mine: true,
        when: 2000,
        body: "Confirmed in bridge",
        messageId: "m_seam",
      },
      {
        key: "bridge:101",
        rowSource: "live",
        order: { kind: "step", step: 101, liveSeq: 2, bridgeSeq: 2 },
        author: "scout",
        authorKind: "agent",
        sessionId: "s_scout",
        mine: false,
        when: 2100,
        body: "Bridge answer",
      },
    ];

    const joined = joinHistoryWithBridgeRows(legacyRows, bridgeRows);
    expect(joined.map((r) => r.body)).toEqual([
      "Older question before WAL",
      "Confirmed in bridge",
      "Bridge answer",
      "Still sending",
    ]);
  });

  it("updates revision and notifies listeners per session without invalidating unrelated sessions", async () => {
    const storage = memoryStorage();
    setBridgeChatEnabled("a_one", true, storage);
    setBridgeChatEnabled("a_two", true, storage);
    type EmitFn = Parameters<BridgeLiveTransport["onEvent"]>[0];
    const emitRef: { current: EmitFn | null } = { current: null };
    const transport: BridgeLiveTransport = {
      async status() {
        return { available: true, reason: "connected" };
      },
      onEvent(listener) {
        emitRef.current = listener;
        return () => { emitRef.current = null; };
      },
    };
    const hub = new BridgeLiveHub(transport);
    hub.ensureStartedIfEnabled(storage);
    await Promise.resolve();

    hub.readerFor("a_one", "s_one");
    hub.readerFor("a_two", "s_two");

    let oneHits = 0;
    let twoHits = 0;
    const offOne = hub.subscribeSession("a_one", "s_one", () => { oneHits += 1; });
    const offTwo = hub.subscribeSession("a_two", "s_two", () => { twoHits += 1; });
    const revOneBefore = hub.sessionRevision("a_one", "s_one");
    const revTwoBefore = hub.sessionRevision("a_two", "s_two");

    emitRef.current?.({
      type: "event",
      event: "live.piece",
      data: {
        event: "live.piece",
        bootId: "boot-1",
        liveSeq: 1,
        bridgeSeq: 1,
        agentId: "a_one",
        sessionId: "s_one",
        step: 100,
        data: { pieceKind: "text", turnId: "t_1", payload: { text: "Only for session one" } },
      },
    });

    expect(oneHits).toBe(1);
    expect(twoHits).toBe(0);
    expect(hub.sessionRevision("a_one", "s_one")).toBeGreaterThan(revOneBefore);
    expect(hub.sessionRevision("a_two", "s_two")).toBe(revTwoBefore);
    offOne();
    offTwo();
    hub.stop();
  });

  it("parity gate: same recorded headless turn read the present way and over the bridge gives the same rows in the same order", async () => {
    const gateway = "https://node.test";
    const lane = { agentId: "a_scout", sessionId: "s_scout", gatewayUrl: gateway };
    const member = { ...lane, name: "scout", agent: "claude", role: null, presence: "online", currentWork: null };
    const binding = { gateway, agentId: lane.agentId, sessionId: lane.sessionId };

    const hookEvent = (revision: number, kind: string, doc: Record<string, unknown>, when: number) => ({
      id: `nexus-hook:v1:h${revision}`,
      occurrenceId: `nexus-hook:v1:h${revision}`,
      role: "evidence",
      messageId: null,
      tool: null,
      text: "",
      when,
      source: "pact" as const,
      evidence: {
        binding,
        recordingId: "rec-parity",
        nativeVersion: { fileIdentity: "file", branchId: "main", revision },
        kind,
        label: "agent hook observation",
        entry: {
          branch_id: "main",
          revision,
          ordinal: 0,
          created_at_ms: when,
          record: {
            schema: "nexus.recording.hook.v1",
            kind: "nexus.recording.hook.v1",
            record_id: `hook_${revision}`,
            content_refs: [],
            external_refs: [],
            index_keys: [],
            created_at_ms: when,
            payload: {
              version: 1,
              binding,
              generation: "gen-1",
              event: {
                protocol: "nexus.agent-hook/v1",
                invocationId: `inv_${revision}`,
                binding: { agentId: lane.agentId, runtimeId: lane.sessionId, sessionId: lane.sessionId },
                document: doc,
              },
            },
          },
        },
      },
    });

    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        return { gatewayUrl: gateway, localOperatorName: "operator", localOperatorProject: "default", connected: true, configured: true, writeAuthenticated: true, recordingMode: "gateway" };
      }
      if (verb === "members") return { members: [member] };
      if (verb === "threads") return { threads: [] };
      if (verb === "session_transcript_cached") return null;
      if (verb === "session_transcript") {
        return {
          mode: "replace",
          events: [
            hookEvent(1, "user_input", { kind: "user_input", data: { text: "Check README", messageId: "m_1" } }, 10_000),
            hookEvent(2, "thinking", { kind: "thinking", data: { itemId: "i_think", text: "Reading file first" } }, 10_100),
            hookEvent(3, "text", { kind: "text", data: { itemId: "i_ans", text: "README looks clean." } }, 10_200),
          ],
          hasMore: false,
          sourceRevision: "rev-1",
          historyFromRecording: true,
        };
      }
      if (verb === "observe_tail") return { events: [], live: true };
      if (verb === "queue_snapshot") return { sessionId: lane.sessionId, commands: [] };
      return {};
    });

    const ctx = {
      backend: { invoke },
      storage: { get: (_: string, v: unknown) => v },
      events: { on: () => () => {} },
      fail: () => {},
    } as unknown as PluginContext;

    const ui = new NexusUi(ctx);
    instances.push(ui);
    await ui.store.refresh();
    await ui.bootstrapSession("scout", lane.sessionId, true, lane);
    const presentRows = ui.sessionConversationRows("scout", "operator", lane);

    const bridgeReader = new BridgeChatReader(lane.agentId, lane.sessionId);
    bridgeReader.ingestReplay([
      {
        walKey: "s_scout:t_1",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 1,
            bridgeSeq: 1,
            agentId: lane.agentId,
            sessionId: lane.sessionId,
            step: 100,
            occurredAt: 10_000,
            data: { pieceKind: "user_input", turnId: "t_1", messageId: "m_1", payload: { text: "Check README" } },
          },
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 2,
            bridgeSeq: 2,
            agentId: lane.agentId,
            sessionId: lane.sessionId,
            step: 101,
            occurredAt: 10_100,
            data: { pieceKind: "thinking", turnId: "t_1", payload: { text: "Reading file first" } },
          },
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 3,
            bridgeSeq: 3,
            agentId: lane.agentId,
            sessionId: lane.sessionId,
            step: 102,
            occurredAt: 10_200,
            data: { pieceKind: "text", turnId: "t_1", payload: { text: "README looks clean." } },
          },
        ],
      },
    ]);
    const bridgeRows = bridgeReader.rows({ author: "scout", me: "operator" });

    const normalize = (rows: readonly NexusConversationRow[]) =>
      rows.map((r) => ({
        mine: r.mine,
        channel: r.channel ?? null,
        body: r.body.trim(),
      }));

    expect(normalize(bridgeRows)).toEqual(normalize(presentRows));
  });

  it("gates headed chats on their own per-agent switch, stays inert until Nexus emits headed frames, and preserves thinking+text sharing a step", async () => {
    const storage = memoryStorage();
    expect(isBridgeHeadedChatEnabled("a_headed", storage)).toBe(false);
    expect(
      shouldReadHeadedChatOverBridge({ agentId: "a_headed", isHeaded: true, bridgeAvailable: true, storage }),
    ).toBe(false);

    // Enabling headless does NOT enable headed.
    setBridgeChatEnabled("a_headed", true, storage);
    expect(
      shouldReadHeadedChatOverBridge({ agentId: "a_headed", isHeaded: true, bridgeAvailable: true, storage }),
    ).toBe(false);

    // Enabling headed activates headed only when bridge is available and headed frames arrive.
    setBridgeHeadedChatEnabled("a_headed", true, storage);
    expect(
      shouldReadHeadedChatOverBridge({ agentId: "a_headed", isHeaded: true, bridgeAvailable: true, storage }),
    ).toBe(true);
    expect(
      shouldReadHeadedChatOverBridge({ agentId: "a_headed", isHeaded: false, bridgeAvailable: true, storage }),
    ).toBe(false);

    type EmitFn = Parameters<BridgeLiveTransport["onEvent"]>[0];
    const emitRef: { current: EmitFn | null } = { current: null };
    const hub = new BridgeLiveHub({
      async status() {
        return { available: true, reason: "connected" };
      },
      onEvent(listener) {
        emitRef.current = listener;
        return () => { emitRef.current = null; };
      },
    });
    hub.ensureStartedIfEnabled(storage);
    await Promise.resolve();

    // No headed frames emitted yet -> returns null so Lens stays on the present headed path.
    expect(hub.rowsForSession("a_headed", "s_headed", "headed", storage)).toBeNull();

    // Once Nexus publishes headed frames (including turnId: null and thinking + text sharing one step), both render cleanly.
    emitRef.current?.({
      type: "event",
      event: "live.piece",
      data: {
        event: "live.piece",
        bootId: "boot-1",
        liveSeq: 1,
        bridgeSeq: 1,
        agentId: "a_headed",
        sessionId: "s_headed",
        step: 500,
        data: { pieceKind: "thinking", turnId: null, stepId: "st_500", payload: { text: "Checking state" } },
      },
    });
    emitRef.current?.({
      type: "event",
      event: "live.piece",
      data: {
        event: "live.piece",
        bootId: "boot-1",
        liveSeq: 2,
        bridgeSeq: 2,
        agentId: "a_headed",
        sessionId: "s_headed",
        step: 500,
        data: { pieceKind: "text", turnId: null, stepId: "st_500", payload: { text: "State looks good." } },
      },
    });

    const headedRows = hub.rowsForSession("a_headed", "s_headed", "headed", storage, { author: "headed", me: "operator" });
    expect(headedRows).toHaveLength(2);
    expect(headedRows?.map((r) => ({ channel: r.channel ?? null, body: r.body }))).toEqual([
      { channel: "reasoning", body: "Checking state" },
      { channel: null, body: "State looks good." },
    ]);
    hub.stop();
  });

  it("captures tool output and normalized status from a completed tool_call piece as Nexus sends it", () => {
    const reader = new BridgeChatReader("a_worker", "s_worker");

    // Exact Nexus CoreEventFrame wire shape for an opening tool_call followed by a completed tool_call.
    reader.ingest({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 10,
      bridgeSeq: 10,
      filterEpoch: 1,
      agentId: "a_worker",
      sessionId: "s_worker",
      helperId: null,
      parentTurnId: null,
      step: 12,
      messageId: null,
      clientMessageId: null,
      streamEventId: 10,
      occurredAt: 1700000001000,
      data: {
        pieceKind: "tool_call",
        program: "claude",
        turnId: "turn-1",
        stepId: null,
        payload: {
          id: "toolu_bash_1",
          tool: "Bash",
          title: "Bash",
          status: "in_progress",
          input: { command: "echo tool-out:token_abc" },
        },
      },
    });
    expect(reader.rows({ author: "worker", me: "operator" })[0]?.tool).toEqual({
      id: "toolu_bash_1",
      name: "Bash",
      status: "running",
      args: '{"command":"echo tool-out:token_abc"}',
      result: "",
    });

    reader.ingest({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 11,
      bridgeSeq: 11,
      filterEpoch: 1,
      agentId: "a_worker",
      sessionId: "s_worker",
      helperId: null,
      parentTurnId: null,
      step: 12,
      messageId: null,
      clientMessageId: null,
      streamEventId: 11,
      occurredAt: 1700000002000,
      data: {
        pieceKind: "tool_call",
        program: "claude",
        turnId: "turn-1",
        stepId: null,
        payload: {
          id: "toolu_bash_1",
          status: "completed",
          content: "tool-out:token_abc",
        },
      },
    });

    // Also handle a single-frame completed tool_call carrying ACP content blocks and an errored tool_call.
    reader.ingest({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 12,
      bridgeSeq: 12,
      agentId: "a_worker",
      sessionId: "s_worker",
      step: 13,
      occurredAt: 1700000003000,
      data: {
        pieceKind: "tool_call",
        program: "claude",
        turnId: "turn-1",
        payload: {
          toolCallId: "toolu_read_2",
          title: "Read",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "file-body-ok" } }],
        },
      },
    });
    reader.ingest({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 13,
      bridgeSeq: 13,
      agentId: "a_worker",
      sessionId: "s_worker",
      step: 14,
      occurredAt: 1700000004000,
      data: {
        pieceKind: "tool_call",
        program: "claude",
        turnId: "turn-1",
        payload: {
          id: "toolu_fail_3",
          tool: "Bash",
          status: "failed",
          rawOutput: { text: "exit code 1" },
        },
      },
    });

    const rows = reader.rows({ author: "worker", me: "operator" });
    expect(rows).toHaveLength(3);
    expect(rows[0]?.tool).toEqual({
      id: "toolu_bash_1",
      name: "Bash",
      status: "done",
      args: '{"command":"echo tool-out:token_abc"}',
      result: "tool-out:token_abc",
    });
    expect(rows[1]?.tool).toEqual({
      id: "toolu_read_2",
      name: "Read",
      status: "done",
      args: "",
      result: "file-body-ok",
    });
    expect(rows[2]?.tool).toEqual({
      id: "toolu_fail_3",
      name: "Bash",
      status: "error",
      args: "",
      result: "exit code 1",
    });
  });

  it("marks a completed tool_call with empty output as done and refuses a late in_progress downgrade", () => {
    const reader = new BridgeChatReader("a_worker", "s_worker");

    reader.ingest({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 20,
      bridgeSeq: 20,
      agentId: "a_worker",
      sessionId: "s_worker",
      step: 20,
      occurredAt: 1700000005000,
      data: {
        pieceKind: "tool_call",
        program: "claude",
        turnId: "turn-2",
        payload: {
          id: "toolu_empty_1",
          tool: "Bash",
          status: "completed",
          content: "",
        },
      },
    });
    expect(reader.rows({ author: "worker", me: "operator" })[0]?.tool).toEqual({
      id: "toolu_empty_1",
      name: "Bash",
      status: "done",
      args: "",
      result: "",
    });

    // Late in_progress frame for the same callId must not revert a finished step back to running.
    reader.ingest({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 21,
      bridgeSeq: 21,
      agentId: "a_worker",
      sessionId: "s_worker",
      step: 20,
      occurredAt: 1700000006000,
      data: {
        pieceKind: "tool_call",
        program: "claude",
        turnId: "turn-2",
        payload: {
          id: "toolu_empty_1",
          tool: "Bash",
          status: "in_progress",
          input: { command: "true" },
        },
      },
    });

    // Also verify a failed step refuses a late in_progress or done overwrite.
    reader.ingest({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 22,
      bridgeSeq: 22,
      agentId: "a_worker",
      sessionId: "s_worker",
      step: 21,
      occurredAt: 1700000007000,
      data: {
        pieceKind: "tool_call",
        program: "claude",
        turnId: "turn-2",
        payload: {
          id: "toolu_err_2",
          tool: "Bash",
          status: "failed",
          output: "",
        },
      },
    });
    reader.ingest({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 23,
      bridgeSeq: 23,
      agentId: "a_worker",
      sessionId: "s_worker",
      step: 21,
      occurredAt: 1700000008000,
      data: {
        pieceKind: "tool_call",
        program: "claude",
        turnId: "turn-2",
        payload: {
          id: "toolu_err_2",
          tool: "Bash",
          status: "in_progress",
        },
      },
    });

    const rows = reader.rows({ author: "worker", me: "operator" });
    expect(rows).toHaveLength(2);
    expect(rows[0]?.tool).toEqual({
      id: "toolu_empty_1",
      name: "Bash",
      status: "done",
      args: '{"command":"true"}',
      result: "",
    });
    expect(rows[1]?.tool).toEqual({
      id: "toolu_err_2",
      name: "Bash",
      status: "error",
      args: "",
      result: "",
    });
  });

  it("preserves finished turns across a subsequent subscribed replay with empty WAL and ingests snapshot openTurns frames", async () => {
    const storage = memoryStorage();
    setBridgeChatEnabled("a_worker", true, storage);
    type EmitFn = Parameters<BridgeLiveTransport["onEvent"]>[0];
    const emitRef: { current: EmitFn | null } = { current: null };
    const hub = new BridgeLiveHub({
      async status() {
        return { available: true, reason: "connected" };
      },
      onEvent(listener) {
        emitRef.current = listener;
        return () => { emitRef.current = null; };
      },
    });
    hub.ensureStartedIfEnabled(storage);
    await Promise.resolve();

    emitRef.current?.({
      type: "subscribed",
      daemonBootId: "boot_same",
      replay: [],
    });

    // Turn 1 streams and finishes (turn_end + turn_recorded cuts off live.wal).
    for (const frame of [
      {
        event: "live.piece",
        bootId: "boot_same",
        liveSeq: 1,
        bridgeSeq: 1,
        agentId: "a_worker",
        sessionId: "s_worker",
        step: 100,
        messageId: "m_user_1",
        clientMessageId: "cm_1",
        occurredAt: 1700000010000,
        data: { pieceKind: "user_input", program: "claude", turnId: "t_1", payload: { text: "Run check" } },
      },
      {
        event: "live.piece",
        bootId: "boot_same",
        liveSeq: 2,
        bridgeSeq: 2,
        agentId: "a_worker",
        sessionId: "s_worker",
        step: 101,
        occurredAt: 1700000011000,
        data: { pieceKind: "text", program: "claude", turnId: "t_1", payload: { text: "answer:done_1" } },
      },
      {
        event: "live.piece",
        bootId: "boot_same",
        liveSeq: 3,
        bridgeSeq: 3,
        agentId: "a_worker",
        sessionId: "s_worker",
        step: 101,
        occurredAt: 1700000012000,
        data: { pieceKind: "turn_end", program: "claude", turnId: "t_1", payload: {} },
      },
      {
        event: "live.piece",
        bootId: "boot_same",
        liveSeq: 4,
        bridgeSeq: 4,
        agentId: "a_worker",
        sessionId: "s_worker",
        step: 101,
        occurredAt: 1700000013000,
        data: { pieceKind: "turn_recorded", program: "claude", turnId: "t_1", payload: {} },
      },
    ]) {
      emitRef.current?.({ type: "event", event: "live.piece", data: frame });
    }

    const beforeReconnect = hub.rowsForSession("a_worker", "s_worker", "headless", storage, {
      author: "worker",
      me: "operator",
    });
    expect(beforeReconnect?.map((r) => r.body)).toEqual(["Run check", "answer:done_1"]);
    expect(beforeReconnect?.[0]?.messageId).toBe("m_user_1");
    expect(beforeReconnect?.[0]?.clientMessageId).toBe("cm_1");

    // Subsequent subscribed on the same daemonBootId arrives with empty replay (Turn 1 already cut off from WAL)
    // and an open Turn 2 frame inside snapshot.openTurns.
    emitRef.current?.({
      type: "subscribed",
      daemonBootId: "boot_same",
      replay: [],
      snapshot: {
        event: "live.snapshot",
        bootId: "boot_same",
        data: {
          openTurns: [
            {
              agentId: "a_worker",
              sessionId: "s_worker",
              turnId: "t_2",
              step: 200,
              ended: false,
              frames: [
                {
                  event: "live.piece",
                  bootId: "boot_same",
                  liveSeq: 5,
                  bridgeSeq: 5,
                  agentId: "a_worker",
                  sessionId: "s_worker",
                  step: 200,
                  occurredAt: 1700000020000,
                  data: { pieceKind: "text", program: "claude", turnId: "t_2", payload: { text: "turn 2 live" } },
                },
              ],
            },
          ],
        },
      },
    });

    const afterReconnect = hub.rowsForSession("a_worker", "s_worker", "headless", storage, {
      author: "worker",
      me: "operator",
    });
    expect(afterReconnect?.map((r) => r.body)).toEqual(["Run check", "answer:done_1", "turn 2 live"]);
    hub.stop();
  });

  it("tracks live turn activity and never fabricates activeTurnId from stepId when turnId is absent", () => {
    const reader = new BridgeChatReader("a_1", "s_1");
    expect(reader.isTurnActive()).toBe(false);
    expect(reader.activeTurnId()).toBeNull();

    // Piece without turnId (only stepId) activates the turn but leaves activeTurnId null.
    expect(
      reader.ingest({
        event: "live.piece",
        bootId: "b1",
        liveSeq: 1,
        bridgeSeq: 1,
        agentId: "a_1",
        sessionId: "s_1",
        step: 10,
        data: { pieceKind: "text", stepId: "st_10", payload: { text: "working..." } },
      }),
    ).toBe(true);
    expect(reader.isTurnActive()).toBe(true);
    expect(reader.activeTurnId()).toBeNull();

    // Explicit turnId from Nexus is exposed by activeTurnId().
    reader.ingest({
      event: "live.piece",
      bootId: "b1",
      liveSeq: 2,
      bridgeSeq: 2,
      agentId: "a_1",
      sessionId: "s_1",
      step: 11,
      data: { pieceKind: "text", turnId: "turn_real_1", stepId: "st_11", payload: { text: "more" } },
    });
    expect(reader.activeTurnId()).toBe("turn_real_1");

    // live.turn_recorded NEVER ends the turn or clears activeTurnId; only its own turn_end does.
    expect(
      reader.ingest({
        event: "live.turn_recorded",
        bootId: "b1",
        liveSeq: 3,
        bridgeSeq: 3,
        agentId: "a_1",
        sessionId: "s_1",
        data: { turnId: "turn_real_1", complete: true, dropped: false },
      }),
    ).toBe(false);
    expect(reader.isTurnActive()).toBe(true);
    expect(reader.activeTurnId()).toBe("turn_real_1");

    // turn_end for a DIFFERENT turnId does not end turn_real_1.
    expect(
      reader.ingest({
        event: "live.piece",
        bootId: "b1",
        liveSeq: 4,
        bridgeSeq: 4,
        agentId: "a_1",
        sessionId: "s_1",
        step: 12,
        data: { pieceKind: "turn_end", turnId: "turn_other_99", payload: { status: "completed" } },
      }),
    ).toBe(false);
    expect(reader.isTurnActive()).toBe(true);
    expect(reader.activeTurnId()).toBe("turn_real_1");

    // turn_real_1's own turn_end ends the turn and clears activeTurnId.
    expect(
      reader.ingest({
        event: "live.piece",
        bootId: "b1",
        liveSeq: 5,
        bridgeSeq: 5,
        agentId: "a_1",
        sessionId: "s_1",
        step: 12,
        data: { pieceKind: "turn_end", turnId: "turn_real_1", payload: { status: "completed" } },
      }),
    ).toBe(true);
    expect(reader.isTurnActive()).toBe(false);
    expect(reader.activeTurnId()).toBeNull();
  });

  it("emits a Stopped. row on interrupted turn_end and preserves saved stopped rows in place", () => {
    const reader = new BridgeChatReader("a_1", "s_1");
    reader.ingest({
      event: "live.piece",
      bootId: "b1",
      liveSeq: 1,
      bridgeSeq: 1,
      agentId: "a_1",
      sessionId: "s_1",
      step: 10,
      data: { pieceKind: "user_input", stepId: "st_10", payload: { text: "hold this", clientMessageId: "c1" } },
    });
    reader.ingest({
      event: "live.piece",
      bootId: "b1",
      liveSeq: 2,
      bridgeSeq: 2,
      agentId: "a_1",
      sessionId: "s_1",
      step: 11,
      data: { pieceKind: "text", stepId: "st_11", payload: { text: "working" } },
    });
    expect(
      reader.ingest({
        event: "live.piece",
        bootId: "b1",
        liveSeq: 3,
        bridgeSeq: 3,
        agentId: "a_1",
        sessionId: "s_1",
        step: 0,
        data: { pieceKind: "turn_end", payload: { status: "interrupted", reason: "interrupted" } },
      }),
    ).toBe(true);

    const liveRows = reader.rows({ author: "claude", me: "operator" });
    expect(liveRows.map((r) => r.body)).toEqual(["hold this", "working", "Stopped."]);
    expect(liveRows[2]?.systemLine).toBe(true);
    expect(liveRows[2]?.turnFailed).toBe(true);

    // Joining with a saved stopped row at the same step keeps one Stopped. row in place (never duplicates or sinks).
    const savedRows: NexusConversationRow[] = [
      {
        key: "bridge:step:main:st_10",
        rowSource: "pact" as const,
        order: { kind: "step" as const, step: 10 },
        channel: null,
        author: "operator",
        authorKind: "human" as const,
        sessionId: "s_1",
        bridgeAgentId: "a_1",
        bridgeStepId: "st_10",
        bridgeFinished: true,
        mine: true,
        when: 100,
        body: "hold this",
        clientMessageId: "c1",
      },
      {
        key: "bridge:step:main:st_11",
        rowSource: "pact" as const,
        order: { kind: "step" as const, step: 11 },
        channel: null,
        author: "claude",
        authorKind: "agent" as const,
        sessionId: "s_1",
        bridgeAgentId: "a_1",
        bridgeStepId: "st_11",
        bridgeFinished: true,
        mine: false,
        when: 150,
        body: "working",
      },
      {
        key: "bridge:turn-stopped:t1",
        rowSource: "pact" as const,
        order: { kind: "step" as const, step: 11, liveSeq: Number.MAX_SAFE_INTEGER },
        channel: null,
        author: "claude",
        authorKind: "agent" as const,
        sessionId: "s_1",
        bridgeAgentId: "a_1",
        bridgeFinished: true,
        mine: false,
        when: 200,
        body: "Stopped.",
        systemLine: true,
        turnFailed: true,
      },
    ];
    const joined = joinHistoryWithBridgeRows(savedRows, liveRows);
    expect(joined.filter((r) => r.body === "Stopped.")).toHaveLength(1);
    expect(joined.map((r) => r.body)).toEqual(["hold this", "working", "Stopped."]);
  });

  it("drops whitespace-only live text pieces, reclassifies stopped tools without boilerplate, and collapses adjacent Stopped. rows across step drift", () => {
    const reader = new BridgeChatReader("a_1", "s_1");
    reader.ingest({
      event: "live.piece",
      bootId: "b1",
      liveSeq: 1,
      bridgeSeq: 1,
      agentId: "a_1",
      sessionId: "s_1",
      step: 20,
      data: { pieceKind: "text", stepId: "st_20_empty", payload: { text: "  \n\n " } },
    });
    reader.ingest({
      event: "live.piece",
      bootId: "b1",
      liveSeq: 2,
      bridgeSeq: 2,
      agentId: "a_1",
      sessionId: "s_1",
      step: 21,
      data: {
        pieceKind: "tool_use",
        stepId: "st_21",
        payload: { toolCallId: "toolu_hold", name: "Bash", input: { command: "sleep 35" } },
      },
    });
    reader.ingest({
      event: "live.piece",
      bootId: "b1",
      liveSeq: 3,
      bridgeSeq: 3,
      agentId: "a_1",
      sessionId: "s_1",
      step: 22,
      data: {
        pieceKind: "tool_result",
        stepId: "st_22",
        payload: {
          toolCallId: "toolu_hold",
          is_error: true,
          output:
            "The user doesn't want to proceed with this tool use. The tool use was rejected. Correction to the text above: this call was stopped while running, not refused before it ran.",
        },
      },
    });
    reader.ingest({
      event: "live.piece",
      bootId: "b1",
      liveSeq: 4,
      bridgeSeq: 4,
      agentId: "a_1",
      sessionId: "s_1",
      step: 0,
      data: { pieceKind: "turn_end", payload: { status: "interrupted", reason: "interrupted" } },
    });
    // Duplicate live turn_end at same turn must not emit a second Stopped. row.
    reader.ingest({
      event: "live.piece",
      bootId: "b1",
      liveSeq: 5,
      bridgeSeq: 5,
      agentId: "a_1",
      sessionId: "s_1",
      step: 0,
      data: { pieceKind: "turn_end", payload: { status: "interrupted", reason: "interrupted" } },
    });

    const liveRows = reader.rows({ author: "claude", me: "operator" });
    expect(liveRows.filter((r) => !r.tool && !r.systemLine && !r.body.trim())).toHaveLength(0);
    expect(liveRows.filter((r) => r.body === "Stopped.")).toHaveLength(1);
    const liveTool = liveRows.find((r) => r.tool?.id === "toolu_hold");
    expect(liveTool?.tool?.status).toBe("stopped");
    expect(liveTool?.tool?.result).toBe("");

    // Even if saved history places Stopped. on a different step number, join keeps strictly 1 Stopped. row.
    const savedRows: NexusConversationRow[] = [
      {
        key: "bridge:tool:main:toolu_hold",
        rowSource: "pact" as const,
        order: { kind: "step" as const, step: 21 },
        channel: null,
        author: "claude",
        authorKind: "agent" as const,
        sessionId: "s_1",
        bridgeAgentId: "a_1",
        bridgeFinished: true,
        mine: false,
        when: 100,
        body: "",
        tool: {
          id: "toolu_hold",
          name: "Bash",
          status: "stopped",
          args: "{\"command\":\"sleep 35\"}",
          result: "",
        },
      },
      {
        key: "bridge:turn-stopped:t_hold",
        rowSource: "pact" as const,
        order: { kind: "step" as const, step: 24, liveSeq: Number.MAX_SAFE_INTEGER },
        channel: null,
        author: "claude",
        authorKind: "agent" as const,
        sessionId: "s_1",
        bridgeAgentId: "a_1",
        bridgeFinished: true,
        mine: false,
        when: 200,
        body: "Stopped.",
        systemLine: true,
        turnFailed: true,
      },
    ];
    const joined = joinHistoryWithBridgeRows(savedRows, liveRows);
    expect(joined.filter((r) => r.body === "Stopped.")).toHaveLength(1);
    expect(joined.find((r) => r.tool?.id === "toolu_hold")?.tool?.status).toBe("stopped");
    expect(joined.find((r) => r.tool?.id === "toolu_hold")?.tool?.result).toBe("");
  });

  it("deduplicates repeated Stopped. markers even when liveRows is empty or turnFailed differs", () => {
    const legacyStopped: NexusConversationRow = {
      key: "legacy:stopped:1",
      rowSource: "live",
      channel: null,
      author: "claude",
      authorKind: "agent",
      sessionId: "s_1",
      mine: false,
      when: 200,
      body: "Stopped.",
      systemLine: true,
    };
    const bridgeStopped: NexusConversationRow = {
      key: "bridge:turn-stopped:turn_1",
      rowSource: "pact",
      channel: null,
      author: "claude",
      authorKind: "agent",
      sessionId: "s_1",
      bridgeAgentId: "a_1",
      bridgeFinished: true,
      mine: false,
      when: 205,
      body: "Stopped.",
      systemLine: true,
      turnFailed: true,
    };

    expect(
      joinHistoryWithBridgeRows([legacyStopped, bridgeStopped], []).filter(
        (r) => r.body === "Stopped.",
      ),
    ).toHaveLength(1);
    expect(
      joinHistoryWithBridgeRows([legacyStopped], [bridgeStopped]).filter(
        (r) => r.body === "Stopped.",
      ),
    ).toHaveLength(1);
  });

  it("keeps distinct turn stops at the same step when joining saved and live rows", () => {
    const savedStopA: NexusConversationRow = {
      key: "bridge:turn-stopped:tA",
      rowSource: "pact",
      order: { kind: "step", step: 1, liveSeq: Number.MAX_SAFE_INTEGER },
      channel: null,
      author: "claude",
      authorKind: "agent",
      sessionId: "s_1",
      bridgeAgentId: "a_1",
      bridgeTurnId: "tA",
      bridgeFinished: true,
      mine: false,
      when: 100,
      body: "Stopped.",
      systemLine: true,
      turnFailed: true,
    };
    const liveStopA: NexusConversationRow = {
      ...savedStopA,
      key: "live:turn-stopped:tA",
      rowSource: "live",
      bridgeFinished: false,
    };
    const liveStopB: NexusConversationRow = {
      ...savedStopA,
      key: "live:turn-stopped:tB",
      rowSource: "live",
      bridgeTurnId: "tB",
      bridgeFinished: false,
      when: 200,
    };

    const joined = joinHistoryWithBridgeRows([savedStopA], [liveStopA, liveStopB]);
    const stops = joined.filter((r) => r.body === "Stopped.");
    expect(stops).toHaveLength(2);
    expect(stops.map((r) => r.bridgeTurnId)).toEqual(["tA", "tB"]);
    expect(stops.map((r) => r.key)).toEqual(["bridge:turn-stopped:tA", "live:turn-stopped:tB"]);

    const conflicting = joinHistoryWithBridgeRows([savedStopA], [liveStopB]);
    const conflictingStops = conflicting.filter((r) => r.body === "Stopped.");
    expect(conflictingStops).toHaveLength(2);
    expect(conflictingStops.map((r) => r.bridgeTurnId)).toEqual(["tA", "tB"]);

    const untaggedSavedStop: NexusConversationRow = {
      ...savedStopA,
      key: "bridge:turn-stopped:untagged",
      bridgeTurnId: undefined,
      when: 50,
    };
    const ambiguous = joinHistoryWithBridgeRows([untaggedSavedStop], [liveStopA, liveStopB]);
    const ambiguousStops = ambiguous.filter((r) => r.body === "Stopped.");
    expect(ambiguousStops.filter((r) => r.bridgeTurnId === "tA")).toHaveLength(1);
    expect(ambiguousStops.filter((r) => r.bridgeTurnId === "tB")).toHaveLength(1);
    expect(ambiguousStops).toHaveLength(3);
  });

  it("isolates tool calls sharing a callId or fallback step id across turns", () => {
    const reader = new BridgeChatReader("a_scout", "s_scout");
    // Reused explicit callId across two turns.
    reader.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 1,
      bridgeSeq: 1,
      agentId: "a_scout",
      sessionId: "s_scout",
      step: 1,
      data: {
        pieceKind: "tool_use",
        turnId: "t_1",
        payload: { toolCallId: "shared_call", name: "read_file", input: { path: "a.ts" } },
      },
    });
    reader.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 2,
      bridgeSeq: 2,
      agentId: "a_scout",
      sessionId: "s_scout",
      step: 2,
      data: {
        pieceKind: "tool_use",
        turnId: "t_2",
        payload: { toolCallId: "shared_call", name: "edit_file", input: { path: "b.ts" } },
      },
    });
    reader.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 3,
      bridgeSeq: 3,
      agentId: "a_scout",
      sessionId: "s_scout",
      step: 2,
      data: {
        pieceKind: "tool_result",
        turnId: "t_2",
        payload: { toolCallId: "shared_call", output: "edited b" },
      },
    });
    // Missing toolCallId on the same step number across two turns (both fall back to "step-5").
    reader.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 4,
      bridgeSeq: 4,
      agentId: "a_scout",
      sessionId: "s_scout",
      step: 5,
      data: {
        pieceKind: "tool_use",
        turnId: "t_3",
        payload: { name: "grep", input: { pattern: "foo" } },
      },
    });
    reader.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 5,
      bridgeSeq: 5,
      agentId: "a_scout",
      sessionId: "s_scout",
      step: 5,
      data: {
        pieceKind: "tool_use",
        turnId: "t_4",
        payload: { name: "glob", input: { pattern: "*.ts" } },
      },
    });

    const toolRows = reader.rows().filter((r) => Boolean(r.tool));
    expect(toolRows).toHaveLength(4);
    expect(new Set(toolRows.map((r) => r.key)).size).toBe(4);
    expect(
      toolRows.map((r) => ({
        key: r.key,
        turnId: r.bridgeTurnId,
        id: r.tool?.id,
        name: r.tool?.name,
        result: r.tool?.result,
      })),
    ).toEqual([
      { key: "bridge:tool:main:t_1:shared_call", turnId: "t_1", id: "shared_call", name: "read_file", result: "" },
      { key: "bridge:tool:main:t_2:shared_call", turnId: "t_2", id: "shared_call", name: "edit_file", result: "edited b" },
      { key: "bridge:tool:main:t_3:step-5", turnId: "t_3", id: "step-5", name: "grep", result: "" },
      { key: "bridge:tool:main:t_4:step-5", turnId: "t_4", id: "step-5", name: "glob", result: "" },
    ]);
  });

  it("keeps text_0, text_1, and text_2 separate when partIndex is null across multiple tools on one step", () => {
    const reader = new BridgeChatReader("a_scout", "s_scout");
    const frames = [
      { seq: 1, data: { pieceKind: "text", turnId: "t_1", stepId: "st_1", payload: { text: "zero" } } },
      { seq: 2, data: { pieceKind: "tool_use", turnId: "t_1", stepId: "st_1", payload: { toolCallId: "c1", name: "read_file" } } },
      { seq: 3, data: { pieceKind: "tool_result", turnId: "t_1", stepId: "st_1", payload: { toolCallId: "c1", output: "r1" } } },
      { seq: 4, data: { pieceKind: "text", turnId: "t_1", stepId: "st_1", payload: { text: "one" } } },
      { seq: 5, data: { pieceKind: "tool_use", turnId: "t_1", stepId: "st_1", payload: { toolCallId: "c2", name: "write_file" } } },
      { seq: 6, data: { pieceKind: "text", turnId: "t_1", stepId: "st_1", payload: { text: "two" } } },
      // Late tool_result for already-seen c2 must not split text_2.
      { seq: 7, data: { pieceKind: "tool_result", turnId: "t_1", stepId: "st_1", payload: { toolCallId: "c2", output: "r2" } } },
      { seq: 8, data: { pieceKind: "text", turnId: "t_1", stepId: "st_1", payload: { text: "-more" } } },
    ];
    for (const f of frames) {
      reader.ingest({
        event: "live.piece",
        bootId: "boot-1",
        liveSeq: f.seq,
        bridgeSeq: f.seq,
        agentId: "a_scout",
        sessionId: "s_scout",
        step: 1,
        data: f.data,
      });
    }

    const textRows = reader.rows().filter((r) => !r.tool);
    expect(textRows.map((r) => ({ partIndex: r.bridgePartIndex, body: r.body }))).toEqual([
      { partIndex: 0, body: "zero" },
      { partIndex: 1, body: "one" },
      { partIndex: 2, body: "two-more" },
    ]);
  });

  it("does not prune an untagged live step against an unrelated tagged saved row sharing a fallback callId", () => {
    const reader = new BridgeChatReader("a_scout", "s_scout");
    // Untagged live tool with no toolCallId (fallback id "step-1").
    reader.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 1,
      bridgeSeq: 1,
      agentId: "a_scout",
      sessionId: "s_scout",
      step: 1,
      data: {
        pieceKind: "tool_use",
        payload: { name: "run_command", input: { cmd: "ls" } },
      },
    });
    // Tagged live tool in t_saved also sharing fallback id "step-1".
    reader.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 2,
      bridgeSeq: 2,
      agentId: "a_scout",
      sessionId: "s_scout",
      step: 1,
      data: {
        pieceKind: "tool_use",
        turnId: "t_saved",
        payload: { name: "read_file", input: { path: "old.ts" } },
      },
    });

    const taggedSavedRow: NexusConversationRow = {
      key: "bridge:tool:main:t_saved:step-1",
      rowSource: "pact",
      order: { kind: "step", step: 1, liveSeq: 2 },
      channel: null,
      author: "a_scout",
      authorKind: "agent",
      sessionId: "s_scout",
      bridgeAgentId: "a_scout",
      bridgeTurnId: "t_saved",
      bridgeTurnComplete: true,
      bridgeFinished: true,
      mine: false,
      when: 100,
      body: "",
      tool: { id: "step-1", name: "read_file", status: "done", args: "", result: "ok" },
    };

    // Only t_saved's entry is pruned; the untagged live entry stays intact and still accepts results.
    expect(reader.pruneFinishedSteps([taggedSavedRow])).toBe(1);
    reader.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 3,
      bridgeSeq: 3,
      agentId: "a_scout",
      sessionId: "s_scout",
      step: 1,
      data: {
        pieceKind: "tool_result",
        payload: { output: "file.txt" },
      },
    });
    const remaining = reader.rows().filter((r) => Boolean(r.tool));
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.tool?.name).toBe("run_command");
    expect(remaining[0]?.tool?.result).toBe("file.txt");

    // A legacy untagged saved row with the same fallback callId still prunes the untagged live step.
    const legacyUntaggedSavedRow: NexusConversationRow = {
      ...taggedSavedRow,
      bridgeTurnId: undefined,
      tool: { id: "step-1", name: "run_command", status: "done", args: "", result: "file.txt" },
    };
    expect(reader.pruneFinishedSteps([legacyUntaggedSavedRow])).toBe(1);
    expect(reader.rows().filter((r) => Boolean(r.tool))).toHaveLength(0);
  });

  it("handles cold and reconnect aggregate running-turn frames without ABA duplication, dropped user_input, or lost truncated flag", () => {
    const reader = new BridgeChatReader("a_agg", "s_agg");

    // Cold start with aggregate user_input + aggregate truncated assistant text (distinct liveSeqs).
    reader.ingestReplay([
      {
        walKey: "k_agg",
        truncated: true,
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 1,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: { pieceKind: "user_input", turnId: "t_agg", aggregate: true, payload: { text: "Prompt" } },
          },
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 2,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: { pieceKind: "text", turnId: "t_agg", aggregate: true, truncated: true, payload: { text: "A" } },
          },
        ],
      },
    ]);
    const coldRows = reader.rows();
    expect(coldRows.map((r) => r.body)).toEqual(["Prompt", "A"]);

    // Verify truncated is preserved on the rendered turn segment.
    const coldTurn = reader.turnTable.getTurn("t_agg");
    expect(coldTurn?.segments.some((s) => s.kind === "piece" && s.truncated === true)).toBe(true);

    // Reconnect scenario on a fresh reader: numbered "A" arrives, then aggregate "A" arrives,
    // then numbered "B" arrives -> MUST yield "AB", never "ABA" or "BA".
    const reader2 = new BridgeChatReader("a_agg", "s_agg");
    reader2.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 10,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: { pieceKind: "text", turnId: "t_rec", pieceSeq: 1, payload: { text: "A" } },
    });
    reader2.ingestReplay([
      {
        walKey: "k_rec",
        truncated: true,
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 10,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: { pieceKind: "text", turnId: "t_rec", aggregate: true, truncated: true, payload: { text: "A" } },
          },
        ],
      },
    ]);
    reader2.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 11,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: { pieceKind: "text", turnId: "t_rec", pieceSeq: 2, payload: { text: "B" } },
    });
    expect(reader2.rows().map((r) => r.body)).toEqual(["AB"]);
    expect(
      reader2.turnTable.getTurn("t_rec")?.segments.some((s) => s.kind === "piece" && s.truncated === true),
    ).toBe(true);

    // Truncated aggregate "B" must NOT delete fuller live text "AB".
    const reader3 = new BridgeChatReader("a_agg", "s_agg");
    reader3.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 20,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: { pieceKind: "text", turnId: "t_trunc", pieceSeq: 1, payload: { text: "AB" } },
    });
    reader3.ingestReplay([
      {
        walKey: "k_trunc",
        truncated: true,
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 20,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: { pieceKind: "text", turnId: "t_trunc", aggregate: true, truncated: true, payload: { text: "B" } },
          },
        ],
      },
    ]);
    expect(reader3.rows().map((r) => r.body)).toEqual(["AB"]);

    // Incomplete sequenced PACT "A" must NOT delete aggregate "AB"; authoritative complete "ABC" replaces it.
    const reader4 = new BridgeChatReader("a_agg", "s_agg");
    reader4.ingestReplay([
      {
        walKey: "k_pact",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 30,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: { pieceKind: "text", turnId: "t_pact", aggregate: true, payload: { text: "AB" } },
          },
        ],
      },
    ]);
    reader4.addHistoryTurn({
      turnId: "t_pact",
      status: "incomplete",
      complete: false,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: null,
      messages: [
        {
          id: "m_p1",
          ordinal: 0,
          role: "assistant",
          author: "scout",
          createdAt: 1000,
          finalizedAt: null,
          blocks: [
            {
              blockId: "b_p1",
              type: "text",
              stepNumber: 1,
              stepId: "st_1",
              pieceSeq: 1,
              helperId: null,
              callId: null,
              finished: false,
              truncated: false,
              text: "A",
              name: null,
              input: "",
              output: "",
              status: null,
              createdAt: 1000,
            },
          ],
        },
      ],
    });
    expect(reader4.rows().map((r) => r.body)).toEqual(["AB"]);

    reader4.addHistoryTurn({
      turnId: "t_pact",
      status: "finalized",
      complete: true,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: 1001,
      messages: [
        {
          id: "m_p1",
          ordinal: 0,
          role: "assistant",
          author: "scout",
          createdAt: 1000,
          finalizedAt: 1001,
          blocks: [
            {
              blockId: "b_p1",
              type: "text",
              stepNumber: 1,
              stepId: "st_1",
              pieceSeq: 1,
              helperId: null,
              callId: null,
              finished: true,
              truncated: false,
              text: "ABC",
              name: null,
              input: "",
              output: "",
              status: null,
              createdAt: 1000,
            },
          ],
        },
      ],
    });
    expect(reader4.rows().map((r) => r.body)).toEqual(["ABC"]);

    // 1. Authoritative complete pieceParts (A+BC) must delete aggregate "AB" and render "ABC".
    const readerParts = new BridgeChatReader("a_agg", "s_agg");
    readerParts.ingestReplay([
      {
        walKey: "k_parts",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 40,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_parts",
              aggregate: true,
              coveredThroughPieceSeq: 1,
              payload: { text: "AB" },
            },
          },
        ],
      },
    ]);
    readerParts.addHistoryTurn({
      turnId: "t_parts",
      status: "finalized",
      complete: true,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: 1001,
      messages: [
        {
          id: "m_parts",
          ordinal: 0,
          role: "assistant",
          author: "scout",
          createdAt: 1000,
          finalizedAt: 1001,
          blocks: [
            {
              blockId: "b_parts",
              type: "text",
              stepNumber: 1,
              stepId: "st_1",
              pieceSeqs: [1, 2],
              pieceParts: [
                { pieceSeq: 1, text: "A" },
                { pieceSeq: 2, text: "BC" },
              ],
              helperId: null,
              callId: null,
              finished: true,
              truncated: false,
              text: "ABC",
              name: null,
              input: "",
              output: "",
              status: null,
              createdAt: 1000,
            },
          ],
        },
      ],
    });
    expect(readerParts.rows().map((r) => r.body)).toEqual(["ABC"]);

    // 2. Cold aggregate "A" with bridge-supplied coveredThroughPieceSeq: 1 and NO prior numbered "A",
    //    then live "B" (pieceSeq: 2) -> "AB" with no false missing piece 1 and bridgeTruncated preserved.
    const readerCold = new BridgeChatReader("a_agg", "s_agg");
    readerCold.ingestReplay([
      {
        walKey: "k_cold",
        truncated: true,
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 50,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_cold",
              aggregate: true,
              coveredThroughPieceSeq: 1,
              truncated: true,
              payload: { text: "A" },
            },
          },
        ],
      },
    ]);
    readerCold.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 51,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: { pieceKind: "text", turnId: "t_cold", pieceSeq: 2, payload: { text: "B" } },
    });
    const coldAggRows = readerCold.rows();
    expect(coldAggRows.map((r) => r.body)).toEqual(["AB"]);
    expect(coldAggRows[0]?.bridgeTruncated).toBe(true);

    // 3. Cold aggregate "A" covering only through pieceSeq: 1 followed by live "C" (pieceSeq: 3)
    //    must still surface the real gap at pieceSeq: 2.
    const readerColdGap = new BridgeChatReader("a_agg", "s_agg");
    readerColdGap.ingestReplay([
      {
        walKey: "k_cold_gap",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 60,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_cold_gap",
              aggregate: true,
              coveredThroughPieceSeq: 1,
              payload: { text: "A" },
            },
          },
        ],
      },
    ]);
    readerColdGap.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 61,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: { pieceKind: "text", turnId: "t_cold_gap", pieceSeq: 3, payload: { text: "C" } },
    });
    expect(readerColdGap.rows().map((r) => r.body)).toEqual([
      "A",
      "Some steps are missing. Lens is loading them.",
      "C",
    ]);

    // 4. A real gap after the first live sequenced piece (pieceSeq: 4 skipping 3) must still surface.
    readerCold.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 52,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: { pieceKind: "text", turnId: "t_cold", pieceSeq: 4, payload: { text: "D" } },
    });
    expect(readerCold.rows().map((r) => r.body)).toEqual([
      "AB",
      "Some steps are missing. Lens is loading them.",
      "D",
    ]);

    // 5. Cross-kind contiguous turn-wide coverage past 64 pieces (thinking 1, text 2..=66)
    //    must NOT falsely report Missing piece 66 when live piece 67 arrives.
    const readerWide = new BridgeChatReader("a_agg", "s_agg");
    readerWide.ingestReplay([
      {
        walKey: "k_wide",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 70,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "thinking",
              turnId: "t_wide",
              aggregate: true,
              coveredThroughPieceSeq: 66,
              payload: { text: "T" },
            },
          },
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 71,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_wide",
              aggregate: true,
              coveredThroughPieceSeq: 66,
              payload: { text: "X" },
            },
          },
        ],
      },
    ]);
    readerWide.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 72,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: { pieceKind: "text", turnId: "t_wide", pieceSeq: 67, payload: { text: "Y" } },
    });
    expect(readerWide.rows().map((r) => r.body)).toEqual(["T", "XY"]);

    // 6. Disjoint coveredPieceRanges suppresses covered gap while preserving real hole.
    const readerRanges = new BridgeChatReader("a_agg", "s_agg");
    readerRanges.ingestReplay([
      {
        walKey: "k_rng",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 80,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_rng",
              aggregate: true,
              coveredThroughPieceSeq: 1,
              coveredPieceRanges: [[2, 2]],
              payload: { text: "A" },
            },
          },
        ],
      },
    ]);
    readerRanges.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 81,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: { pieceKind: "text", turnId: "t_rng", pieceSeq: 4, payload: { text: "D" } },
    });
    expect(readerRanges.rows().map((r) => r.body)).toEqual([
      "A",
      "Some steps are missing. Lens is loading them.",
      "D",
    ]);

    // 7. Live C seq 3 before aggregate A through 1 must keep C and report only missing 2.
    const readerLiveFirst = new BridgeChatReader("a_agg", "s_agg");
    readerLiveFirst.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 90,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: { pieceKind: "text", turnId: "t_lf", pieceSeq: 3, payload: { text: "C" } },
    });
    readerLiveFirst.ingestReplay([
      {
        walKey: "k_lf",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 88,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_lf",
              aggregate: true,
              coveredThroughPieceSeq: 1,
              payload: { text: "A" },
            },
          },
        ],
      },
    ]);
    expect(readerLiveFirst.rows().map((r) => r.body)).toEqual([
      "A",
      "Some steps are missing. Lens is loading them.",
      "C",
    ]);

    // 8. Aggregate A through 1 before live A seq 1 must dedup overlap (no AA) and keep tools.
    const readerAggFirst = new BridgeChatReader("a_agg", "s_agg");
    readerAggFirst.ingestReplay([
      {
        walKey: "k_af",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 91,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_af",
              aggregate: true,
              coveredThroughPieceSeq: 1,
              payload: { text: "A" },
            },
          },
        ],
      },
    ]);
    readerAggFirst.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 92,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: { pieceKind: "text", turnId: "t_af", pieceSeq: 1, payload: { text: "A" } },
    });
    readerAggFirst.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 93,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: {
        pieceKind: "tool_call",
        turnId: "t_af",
        pieceSeq: 1,
        payload: { toolCallId: "tc1", name: "read", input: { p: "a" } },
      },
    });
    const aggFirstRows = readerAggFirst.rows();
    expect(aggFirstRows.filter((r) => !r.tool).map((r) => r.body)).toEqual(["A"]);
    expect(aggFirstRows.find((r) => r.tool)?.tool?.id).toBe("tc1");

    // 9. Coverage carried on a non-aggregate pending piece (e.g. question seq 1, pending C seq 3)
    //    suppresses covered seq 1 and reports only missing 2.
    const readerNoAgg = new BridgeChatReader("a_agg", "s_agg");
    readerNoAgg.ingestReplay([
      {
        walKey: "k_na",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 95,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_na",
              pieceSeq: 3,
              coveredThroughPieceSeq: 1,
              payload: { text: "C" },
            },
          },
        ],
      },
    ]);
    expect(readerNoAgg.rows().map((r) => r.body)).toEqual([
      "Some steps are missing. Lens is loading them.",
      "C",
    ]);

    // 10. Regressing aggregate snapshot (AB through 2, then older A through 1, then live B2 + C3)
    //     must be rejected so text stays AB and live B2 dedups while C3 appends -> ABC, no holes.
    const readerRegress = new BridgeChatReader("a_agg", "s_agg");
    readerRegress.ingestReplay([
      {
        walKey: "k_reg1",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 100,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_reg",
              aggregate: true,
              coveredThroughPieceSeq: 2,
              payload: { text: "AB" },
            },
          },
        ],
      },
      {
        walKey: "k_reg2",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 99,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_reg",
              aggregate: true,
              coveredThroughPieceSeq: 1,
              payload: { text: "A" },
            },
          },
        ],
      },
    ]);
    readerRegress.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 101,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: { pieceKind: "text", turnId: "t_reg", pieceSeq: 2, payload: { text: "B" } },
    });
    readerRegress.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 102,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: { pieceKind: "text", turnId: "t_reg", pieceSeq: 3, payload: { text: "C" } },
    });
    expect(readerRegress.rows().map((r) => r.body)).toEqual(["ABC"]);

    // 11. Aggregate with explicit pieceSeqs: [1] dedups subsequent live A seq 1 (no AA).
    const readerSeqs = new BridgeChatReader("a_agg", "s_agg");
    readerSeqs.ingestReplay([
      {
        walKey: "k_seqs",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 110,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_seqs",
              aggregate: true,
              pieceSeqs: [1],
              payload: { text: "A" },
            },
          },
        ],
      },
    ]);
    readerSeqs.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 111,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: { pieceKind: "text", turnId: "t_seqs", pieceSeq: 1, payload: { text: "A" } },
    });
    expect(readerSeqs.rows().map((r) => r.body)).toEqual(["A"]);

    // 12. Question-only snapshot carrying coveredThroughPieceSeq: 1 then live B seq 2 -> B, no hole.
    const readerQuestionOnly = new BridgeChatReader("a_agg", "s_agg");
    readerQuestionOnly.ingestReplay([
      {
        walKey: "k_qo",
        frames: [
          {
            event: "live.question",
            bootId: "boot-1",
            liveSeq: 120,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              questionId: "q1",
              turnId: "t_qo",
              pieceSeq: 1,
              coveredThroughPieceSeq: 1,
            },
          },
        ],
      },
    ]);
    readerQuestionOnly.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 121,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: { pieceKind: "text", turnId: "t_qo", pieceSeq: 2, payload: { text: "B" } },
    });
    expect(readerQuestionOnly.rows().map((r) => r.body)).toEqual(["B"]);

    // 13. Cross-representation regression: AB through 2 then older A with pieceSeqs:[1]
    //     must be rejected so live B2 + C3 yields ABC with no holes.
    const readerCrossRegress = new BridgeChatReader("a_agg", "s_agg");
    readerCrossRegress.ingestReplay([
      {
        walKey: "k_xreg1",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 130,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_xreg",
              aggregate: true,
              coveredThroughPieceSeq: 2,
              payload: { text: "AB" },
            },
          },
        ],
      },
      {
        walKey: "k_xreg2",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 129,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_xreg",
              aggregate: true,
              pieceSeqs: [1],
              payload: { text: "A" },
            },
          },
        ],
      },
    ]);
    readerCrossRegress.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 131,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: { pieceKind: "text", turnId: "t_xreg", pieceSeq: 2, payload: { text: "B" } },
    });
    readerCrossRegress.ingest({
      event: "live.piece",
      bootId: "boot-1",
      liveSeq: 132,
      agentId: "a_agg",
      sessionId: "s_agg",
      data: { pieceKind: "text", turnId: "t_xreg", pieceSeq: 3, payload: { text: "C" } },
    });
    expect(readerCrossRegress.rows().map((r) => r.body)).toEqual(["ABC"]);

    // 14. Advancing coverage across representations: AB through 2 -> ABC through 1 + pieceSeqs:[2,3]
    //     must be accepted (union [1,3] contains [1,2]).
    const readerCrossAdvance = new BridgeChatReader("a_agg", "s_agg");
    readerCrossAdvance.ingestReplay([
      {
        walKey: "k_xadv1",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 140,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_xadv",
              aggregate: true,
              coveredThroughPieceSeq: 2,
              payload: { text: "AB" },
            },
          },
        ],
      },
      {
        walKey: "k_xadv2",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 141,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_xadv",
              aggregate: true,
              coveredThroughPieceSeq: 1,
              pieceSeqs: [2, 3],
              payload: { text: "ABC" },
            },
          },
        ],
      },
    ]);
    expect(readerCrossAdvance.rows().map((r) => r.body)).toEqual(["ABC"]);

    // 15. Large union (>256) advancing vs regressing across ranges + singleton pieceSeqs.
    const readerLargeUnion = new BridgeChatReader("a_agg", "s_agg");
    readerLargeUnion.ingestReplay([
      {
        walKey: "k_lu1",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 150,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_lu",
              aggregate: true,
              coveredThroughPieceSeq: 257,
              payload: { text: "OLD" },
            },
          },
        ],
      },
      {
        walKey: "k_lu2",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 149,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_lu",
              aggregate: true,
              coveredPieceRanges: [[1, 130], [132, 258]],
              payload: { text: "MISSING131" },
            },
          },
        ],
      },
    ]);
    expect(readerLargeUnion.rows().map((r) => r.body)).toEqual(["OLD"]);
    readerLargeUnion.ingestReplay([
      {
        walKey: "k_lu3",
        frames: [
          {
            event: "live.piece",
            bootId: "boot-1",
            liveSeq: 151,
            agentId: "a_agg",
            sessionId: "s_agg",
            data: {
              pieceKind: "text",
              turnId: "t_lu",
              aggregate: true,
              coveredPieceRanges: [[1, 130], [132, 258]],
              pieceSeqs: [131],
              payload: { text: "NEW" },
            },
          },
        ],
      },
    ]);
    expect(readerLargeUnion.rows().map((r) => r.body)).toEqual(["NEW"]);
  });
});
