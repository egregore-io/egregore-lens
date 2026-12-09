// @vitest-environment jsdom
/**
 * T-1170 B2: the renderer's asks ledger. First load and resume come from the
 * asks table (asks_list), live changes from lens.nexus/asks; a record is kept
 * only when its seq is newer (plan section 7). Settled asks survive a reload.
 */
import { describe, expect, it, vi } from "vitest";
import { ASKS_LANE, AsksLedger, type AskRecord } from "./asksLane";
import { HookRequestStore } from "./hookRequests";
import { renderHook } from "@testing-library/react";
import { usePermissionControls } from "./permissionControls";
import type { PluginContext } from "./plugin-api";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const GW = "http://test";
const lane = { gatewayUrl: GW, agentId: "a_one", sessionId: "s_one" };

function record(requestId: string, lastSeq: number, over: Partial<AskRecord> = {}): AskRecord {
  return {
    askKey: `${GW}|a_one|s_one|${requestId}`,
    requestId,
    gatewayUrl: GW,
    agentId: "a_one",
    sessionId: "s_one",
    runtimeId: "rt_one",
    harness: "claude",
    method: "session/request_permission",
    kind: "permission",
    toolCallId: "tool",
    toolKind: "execute",
    state: "open",
    createdAtMs: 10,
    lastSeq,
    ...over,
  };
}

function lanesFake() {
  let onEvent: (event: { seq: number; type: string; key?: string; payload: unknown }) => void = () => {};
  let onGap: (reason: string) => void = () => {};
  const close = vi.fn();
  const lanes = {
    subscribe: vi.fn(async (name: string, handler: typeof onEvent, options?: { onGap?: (r: string) => void }) => {
      expect(name).toBe(ASKS_LANE);
      onEvent = handler;
      onGap = options!.onGap!;
      return { channelId: "c1", ack: { ok: true }, close };
    }),
  };
  return {
    lanes,
    close,
    event: (type: string, rec: AskRecord) =>
      onEvent({ seq: rec.lastSeq, type, key: rec.askKey, payload: { ...rec, lastSeq: undefined } }),
    gap: (reason: string) => onGap(reason),
  };
}

describe("AsksLedger", () => {
  it("loads from the table, applies newer lane events and ignores older ones", async () => {
    const fake = lanesFake();
    const invoke = vi.fn().mockResolvedValue({ headSeq: 2, records: [record("q1", 2)], tombstones: [], fullReload: false });
    const ledger = new AsksLedger({ backend: { invoke }, lanes: fake.lanes } as never);
    await ledger.start();
    expect(invoke).toHaveBeenCalledWith("asks_list", { afterSeq: 0 });
    expect(ledger.records().map((r) => [r.requestId, r.state])).toEqual([["q1", "open"]]);
    fake.event("ask.settled", record("q1", 3, { state: "settled", resolvedBy: "tui", settledAtMs: 50 }));
    fake.event("ask.opened", record("q1", 1));                    // stale: older seq never wins
    expect(ledger.records()[0]).toMatchObject({ state: "settled", resolvedBy: "tui", lastSeq: 3 });
    ledger.dispose();
    expect(fake.close).toHaveBeenCalled();
  });

  it("resumes after a gap from its head seq: new records in, tombstoned records out", async () => {
    const fake = lanesFake();
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ headSeq: 2, records: [record("q1", 1), record("q2", 2)], tombstones: [], fullReload: false })
      .mockResolvedValueOnce({
        headSeq: 5,
        records: [record("q3", 5)],
        tombstones: [{ key: `${GW}|a_one|s_one|q1`, lastSeq: 4, deletedAt: 9 }],
        fullReload: false,
      });
    const ledger = new AsksLedger({ backend: { invoke }, lanes: fake.lanes } as never);
    await ledger.start();
    fake.gap("evicted");
    await flush();
    expect(invoke).toHaveBeenLastCalledWith("asks_list", { afterSeq: 2 });
    expect(ledger.records().map((r) => r.requestId).sort()).toEqual(["q2", "q3"]);
  });

  it("a cursor past the tombstone horizon reloads everything", async () => {
    const fake = lanesFake();
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ headSeq: 2, records: [record("q1", 1)], tombstones: [], fullReload: false })
      .mockResolvedValueOnce({ headSeq: 9, records: [], tombstones: [], fullReload: true })
      .mockResolvedValueOnce({ headSeq: 9, records: [record("q9", 9)], tombstones: [], fullReload: false });
    const ledger = new AsksLedger({ backend: { invoke }, lanes: fake.lanes } as never);
    await ledger.start();
    fake.gap("expired");
    await flush();
    await flush();
    expect(invoke).toHaveBeenLastCalledWith("asks_list", { afterSeq: 0 });
    expect(ledger.records().map((r) => r.requestId)).toEqual(["q9"]);
  });

  it("lists a lane's most recent settled asks, newest last, at most 8", async () => {
    const fake = lanesFake();
    const settled = Array.from({ length: 10 }, (_, i) =>
      record(`s${i}`, i + 1, { state: "settled", resolvedBy: "lens", settledAtMs: 100 + i }));
    const others = [record("open", 20), record("x", 21, { sessionId: "s_two", state: "settled", settledAtMs: 999 })];
    const invoke = vi.fn().mockResolvedValue({ headSeq: 21, records: [...settled, ...others], tombstones: [], fullReload: false });
    const ledger = new AsksLedger({ backend: { invoke }, lanes: fake.lanes } as never);
    await ledger.start();
    expect(ledger.settledFor(lane).map((r) => r.requestId)).toEqual(["s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9"]);
  });
});

describe("HookRequestStore with the asks ledger", () => {
  function storeFixture(records: AskRecord[]) {
    const fake = lanesFake();
    let event: (e: unknown) => void = () => {};
    let ready!: () => void;
    const off = Object.assign(vi.fn(), { ready: new Promise<void>((yes) => { ready = yes; }) });
    const invoke = vi.fn(async (verb: string, _args?: unknown) =>
      verb === "asks_list" ? { headSeq: 9, records, tombstones: [], fullReload: false } : { ok: true });
    const ctx = {
      events: { on: vi.fn((_s, h) => { event = h; return off; }) },
      backend: { invoke },
      lanes: fake.lanes,
      fail: vi.fn(),
    } as unknown as PluginContext;
    const ledger = new AsksLedger(ctx);
    const store = new HookRequestStore(ctx, undefined, ledger);
    return { store, ledger, invoke, ready: () => ready(), emit: (e: unknown) => event(e) };
  }

  it("a reloaded lane shows its recently settled asks from the table, scrubbed, with who answered", async () => {
    const f = storeFixture([
      record("old", 3, { state: "settled", resolvedBy: "lens", settledAtMs: 40, selectedOptionId: "once", approvalRuleId: "rule_7" }),
    ]);
    await f.ledger.start();
    const off = f.store.watchLane(lane);
    f.store.reconcile({
      sourceEpoch: 1, rosterEpoch: 1,
      status: { configured: true, connected: true, gatewayUrl: GW, writeAuthenticated: true },
      members: [], threads: [], runtimes: [], avatars: new Map(), conversationRevisions: {}, errors: {}, loading: false,
    } as never);
    f.ready();
    await vi.waitFor(() =>
      expect(f.invoke.mock.calls.some(([verb]) => verb === "hook_requests_watch")).toBe(true));
    const watch = f.invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")![1] as unknown as Record<string, unknown>;
    f.emit({ ...watch, kind: "frame", frame: { t: "acp.requests.snapshot", agentId: "a_one", sessionId: "s_one",
      runtimeId: "rt_one", streamIncarnation: "inc", seq: 0, items: [] } });
    const rows = f.store.forLane(lane);
    expect(rows.map((r) => [r.requestId, r.state, r.resolvedBy, r.approvalRuleId])).toEqual([
      ["old", "settled", "lens", "rule_7"],
    ]);
    const row = rows[0] as { options?: unknown[]; toolCall?: { title?: string } };
    expect(row.options).toEqual([]);
    expect(row.toolCall?.title).toBe("Tool approval");
    // Found in the real-app run: a restored row must not flash the brief
    // "Answered in Lens" notice again on every reload. It keeps the rule
    // attribution, which a reload used to lose.
    const controls = renderHook(() => usePermissionControls(f.store, lane, "Agent", true, vi.fn()));
    expect(controls.result.current?.settledNotice ?? null).toBeNull();
    expect(controls.result.current?.ruleSettlements).toEqual([{ requestId: "old", ruleId: "rule_7" }]);
    controls.unmount();
    off();
    f.store.dispose();
  });
});

describe("the 64-watch cap is reported, never silent", () => {
  it("reports the lanes left unwatched, once per change", async () => {
    let ready!: () => void;
    const off = Object.assign(vi.fn(), { ready: new Promise<void>((yes) => { ready = yes; }) });
    const invoke = vi.fn().mockResolvedValue({ ok: true });
    const ctx = {
      events: { on: vi.fn(() => off) },
      backend: { invoke },
      fail: vi.fn(),
    } as unknown as PluginContext;
    const store = new HookRequestStore(ctx);
    const offs = Array.from({ length: 65 }, (_, i) =>
      store.watchLane({ gatewayUrl: GW, agentId: `a_${i}`, sessionId: `s_${i}` }));
    store.reconcile({
      sourceEpoch: 1, rosterEpoch: 1,
      status: { configured: true, connected: true, gatewayUrl: GW, writeAuthenticated: true },
      members: [], threads: [], runtimes: [], avatars: new Map(), conversationRevisions: {}, errors: {}, loading: false,
    } as never);
    ready();
    await vi.waitFor(() =>
      expect(invoke.mock.calls.filter(([verb]) => verb === "hook_requests_capacity")).toHaveLength(1));
    const [, report] = invoke.mock.calls.find(([verb]) => verb === "hook_requests_capacity")!;
    expect(report).toEqual({ gatewayUrl: GW, watched: 64, capped: [{ agentId: "a_64", sessionId: "s_64" }] });
    store.reconcile({
      sourceEpoch: 1, rosterEpoch: 1,
      status: { configured: true, connected: true, gatewayUrl: GW, writeAuthenticated: true },
      members: [], threads: [], runtimes: [], avatars: new Map(), conversationRevisions: {}, errors: {}, loading: false,
    } as never);
    await flush();
    expect(invoke.mock.calls.filter(([verb]) => verb === "hook_requests_capacity")).toHaveLength(1);
    offs[64]();                                    // back under the cap: reported once more, empty
    await vi.waitFor(() =>
      expect(invoke.mock.calls.filter(([verb]) => verb === "hook_requests_capacity")).toHaveLength(2));
    expect(invoke.mock.calls.filter(([verb]) => verb === "hook_requests_capacity")[1][1]).toEqual(
      { gatewayUrl: GW, watched: 64, capped: [] });
    for (const o of offs) o();
    store.dispose();
  });
});

describe("a reload releases the backend hook watches", () => {
  it("unwatches every running watch when the page goes away, so stale watches never eat the 64-watch cap", async () => {
    let ready!: () => void;
    const off = Object.assign(vi.fn(), { ready: new Promise<void>((yes) => { ready = yes; }) });
    const invoke = vi.fn().mockResolvedValue({ ok: true });
    const ctx = { events: { on: vi.fn(() => off) }, backend: { invoke }, fail: vi.fn() } as unknown as PluginContext;
    const store = new HookRequestStore(ctx);
    store.watchLane({ gatewayUrl: GW, agentId: "a_1", sessionId: "s_1" });
    store.reconcile({
      sourceEpoch: 1, rosterEpoch: 1,
      status: { configured: true, connected: true, gatewayUrl: GW, writeAuthenticated: true },
      members: [], threads: [], runtimes: [], avatars: new Map(), conversationRevisions: {}, errors: {}, loading: false,
    } as never);
    ready();
    await vi.waitFor(() => expect(invoke.mock.calls.some(([verb]) => verb === "hook_requests_watch")).toBe(true));
    await flush();
    const watchId = (invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")![1] as { watchId: string }).watchId;
    window.dispatchEvent(new Event("pagehide"));
    await flush();
    expect(invoke.mock.calls.filter(([verb]) => verb === "hook_requests_unwatch").map(([, a]) => a)).toEqual([{ watchId }]);
  });
});

describe("a fresh window reports its capacity once", () => {
  it("sends an empty report when it starts under the cap, so a stale 'capped' value is replaced", async () => {
    let ready!: () => void;
    const off = Object.assign(vi.fn(), { ready: new Promise<void>((yes) => { ready = yes; }) });
    const invoke = vi.fn().mockResolvedValue({ ok: true });
    const ctx = { events: { on: vi.fn(() => off) }, backend: { invoke }, fail: vi.fn() } as unknown as PluginContext;
    const store = new HookRequestStore(ctx);
    const release = store.watchLane({ gatewayUrl: GW, agentId: "a_1", sessionId: "s_1" });
    store.reconcile({
      sourceEpoch: 1, rosterEpoch: 1,
      status: { configured: true, connected: true, gatewayUrl: GW, writeAuthenticated: true },
      members: [], threads: [], runtimes: [], avatars: new Map(), conversationRevisions: {}, errors: {}, loading: false,
    } as never);
    ready();
    await vi.waitFor(() =>
      expect(invoke.mock.calls.filter(([verb]) => verb === "hook_requests_capacity").map(([, a]) => a)).toEqual([
        { gatewayUrl: GW, watched: 1, capped: [] },
      ]));
    release();
    store.dispose();
  });
});
