// @vitest-environment jsdom
/** A failed or unsupported exact-session `/models` read is never retried on a
 * timer or on runtime telemetry ticks; only `session.model`, a roster change
 * for that session's runtime, or an explicit picker open read it again. */
import "@/testing/composerItems";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { makeConversation } from "./components/Conversation";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import telemetry from "../tests/fixtures/runtime.telemetry.json";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const gateway = "http://127.0.0.1:4100";
const authority = { agentId: "a_s_2222222200025865b5f9a91c2944b4f4", sessionId: "s_01234567000362983e6b3eff47989095", gatewayUrl: gateway };
const target = "planner";
const params = { ...authority, target, mode: "session" };
const status = { gatewayUrl: gateway, localOperatorName: "former", localOperatorProject: "default", connected: true, configured: true, writeAuthenticated: true, recordingMode: "gateway" };
const acpCatalog = {
  version: 1,
  binding: { agentId: authority.agentId, sessionId: authority.sessionId, runtimeId: "rt-1" },
  revision: 1, backend: "acp", availability: "available", reason: null, reportedActive: null,
  configOptions: [], selectors: [], configured: [], methods: [],
};
const instances: NexusUi[] = [];
beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }));
afterEach(() => { cleanup(); instances.splice(0).forEach(ui => ui.dispose()); vi.unstubAllGlobals(); vi.useRealTimers(); });

type Answer = (verb: string, args: Record<string, unknown>) => unknown;
function setup(answer: Answer, runtimeRow: () => Record<string, unknown> = () => ({})) {
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    const value = answer(verb, args);
    if (value !== undefined) return value;
    if (verb === "status") return status;
    if (verb === "members") return { members: [{ ...authority, name: target, agent: "claude", presence: "online" }] };
    if (verb === "runtimes") return { runtimes: [{ agentId: authority.agentId, runtimeId: authority.sessionId, harness: "claude", presence: "online", active: true, transport: "pty", ...runtimeRow() }] };
    if (verb === "threads") return { threads: [] };
    if (verb === "observe_tail") return { events: [], live: true, turnActive: false };
    if (verb === "queue_snapshot") return { sessionId: authority.sessionId, commands: [] };
    if (verb === "submission_recovery") return { sessionId: authority.sessionId, sourceGeneration: "g", entries: [], dismissed: [] };
    return {};
  });
  const listeners = new Map<string, (payload: unknown) => void>();
  const ui = new NexusUi({
    backend: { invoke },
    events: {
      on: (stream: string, listener: (payload: unknown) => void) => {
        listeners.set(stream, listener);
        const off = () => { listeners.delete(stream); };
        return stream === "runtime-snapshot" ? Object.assign(off, { ready: Promise.resolve() }) : off;
      },
    },
    storage: { get: (_: string, v: unknown) => v },
    fail: vi.fn(), chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext);
  instances.push(ui);
  return { invoke, ui, emit: (stream: string, payload: unknown) => listeners.get(stream)?.(payload) };
}

const modelCalls = (invoke: ReturnType<typeof setup>["invoke"]) =>
  invoke.mock.calls.filter(([verb]) => verb === "models").length;

/** Runtime telemetry frames for a headed Claude PTY: the report revision bumps on every tick. */
function runtimeTicker(emit: ReturnType<typeof setup>["emit"], invoke: ReturnType<typeof setup>["invoke"]) {
  let sequence = 0;
  return () => {
    const start = invoke.mock.calls.find(([verb]) => verb === "runtime_watch");
    if (!start) return;
    const watchId = (start[1] as { watchId: string }).watchId;
    if (sequence === 0) emit("runtime-snapshot", { gatewayUrl: gateway, agentId: authority.agentId, watchId, kind: "connecting", connectionGeneration: 1, subscriptionId: "sub" });
    sequence += 1;
    emit("runtime-snapshot", {
      gatewayUrl: gateway, agentId: authority.agentId, watchId, kind: "frame", connectionGeneration: 1, subscriptionId: "sub",
      frame: { t: "runtime.snapshot", subscriptionId: "sub", agentId: authority.agentId, sequence, runtimes: [{
        ...structuredClone(telemetry), agentId: authority.agentId, runtimeId: authority.sessionId, harness: "claude",
        modelReport: { ...structuredClone(telemetry.modelReport), backend: "claude/headed", reportRevision: sequence },
      }] },
    });
  };
}

it("one failing /models read, then no repeats over five minutes of runtime telemetry ticks", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  const { ui, invoke, emit } = setup(verb => {
    if (verb === "models") throw new Error("Gateway 502: no ACP model catalog for this session");
  });
  await act(async () => { await ui.store.refresh(); });
  const Conversation = makeConversation(ui);
  render(<Conversation params={params} active updateParams={() => {}} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  const tick = runtimeTicker(emit, invoke);
  for (let elapsed = 0; elapsed < 5 * 60_000; elapsed += 6_500) {
    await act(async () => { tick(); await vi.advanceTimersByTimeAsync(6_500); });
  }
  expect(invoke.mock.calls.filter(([verb]) => verb === "runtime_watch").length).toBeGreaterThan(0);
  expect(modelCalls(invoke)).toBe(1);
});

it("a headed session with no catalog is read at most once, shows Model not reported, and the picker can still ask", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  const { ui, invoke, emit } = setup(verb => {
    if (verb === "models") {
      return { ...acpCatalog, backend: "headed", availability: "unsupported", reason: "headed_config_unsupported" };
    }
  });
  await act(async () => { await ui.store.refresh(); });
  const Conversation = makeConversation(ui);
  const view = render(<Conversation params={params} active updateParams={() => {}} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  const tick = runtimeTicker(emit, invoke);
  for (let elapsed = 0; elapsed < 3 * 60_000; elapsed += 6_500) {
    await act(async () => { tick(); await vi.advanceTimersByTimeAsync(6_500); });
  }
  expect(modelCalls(invoke)).toBe(1);
  expect(view.container.textContent).toContain("Model not reported");
  // Reopening the chat does not ask again either.
  view.unmount();
  render(<Conversation params={params} active updateParams={() => {}} />);
  await act(async () => { tick(); await vi.advanceTimersByTimeAsync(6_500); });
  expect(modelCalls(invoke)).toBe(1);
  // An explicit picker open is a user request: it reads once.
  await act(async () => { await ui.refreshSessionModelCatalog(target, authority); });
  expect(modelCalls(invoke)).toBe(2);
});

it("a failed session reads again on a session.model push or a roster change to its runtime, once each", async () => {
  let fail = true;
  let incarnation = "inc-1";
  const { ui, invoke, emit } = setup(verb => {
    if (verb === "models") {
      if (fail) throw new Error("Gateway 502");
      return acpCatalog;
    }
  }, () => ({ incarnation: { id: incarnation, startedAt: 1 } }));
  await ui.store.refresh();
  const automatic = () => ui.refreshSessionModelCatalog(target, authority, { reuseWarm: true, automatic: true }).catch(() => undefined);
  await automatic();
  await automatic();
  expect(modelCalls(invoke)).toBe(1);

  // A heartbeat-only roster refresh (same runtime identity) changes nothing.
  await ui.store.refresh();
  await automatic();
  expect(modelCalls(invoke)).toBe(1);

  // roster.changed: the runtime restarted (new incarnation). One read, then quiet.
  fail = false;
  incarnation = "inc-2";
  await ui.store.refresh();
  await automatic();
  await automatic();
  expect(modelCalls(invoke)).toBe(2);
  expect(ui.sessionModelSnapshot(target, authority).acpCatalog?.runtimeId).toBe("rt-1");

  // session.model pushes the catalog itself: no read needed, and the warm entry is settled.
  emit("session-stream", {
    session: target, gateway, agentId: authority.agentId, runtimeSessionId: authority.sessionId,
    op: "session_model", runtimeId: "rt-1",
    catalog: { ...acpCatalog, t: "session.model", revision: 2, agentId: authority.agentId, sessionId: authority.sessionId, runtimeId: "rt-1" },
  });
  await vi.waitFor(() => expect(ui.sessionModelSnapshot(target, authority).acpCatalog?.revision).toBe(2));
  await automatic();
  expect(modelCalls(invoke)).toBe(2);
});

it("a session.model push clears a remembered failure", async () => {
  const { ui, invoke, emit } = setup(verb => {
    if (verb === "models") throw new Error("Gateway 502");
  });
  await ui.store.refresh();
  const automatic = () => ui.refreshSessionModelCatalog(target, authority, { reuseWarm: true, automatic: true }).catch(() => undefined);
  await automatic();
  expect(modelCalls(invoke)).toBe(1);
  emit("session-stream", {
    session: target, gateway, agentId: authority.agentId, runtimeSessionId: authority.sessionId,
    op: "session_model", runtimeId: "rt-1",
    catalog: { ...acpCatalog, t: "session.model", agentId: authority.agentId, sessionId: authority.sessionId, runtimeId: "rt-1" },
  });
  await vi.waitFor(() => expect(ui.sessionModelSnapshot(target, authority).acpCatalog?.runtimeId).toBe("rt-1"));
  expect(ui.sessionModelSnapshot(target, authority).catalogError).toBeUndefined();
  await automatic();
  expect(modelCalls(invoke)).toBe(1);
});

it("an ACP session with a catalog still loads it on open", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  const { ui, invoke, emit } = setup(verb => (verb === "models" ? acpCatalog : undefined));
  await act(async () => { await ui.store.refresh(); });
  const Conversation = makeConversation(ui);
  render(<Conversation params={params} active updateParams={() => {}} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  expect(modelCalls(invoke)).toBe(1);
  expect(ui.sessionModelSnapshot(target, authority).acpCatalog?.runtimeId).toBe("rt-1");
  // Its first model evidence arriving re-reads once (existing behaviour); usage ticks after that reuse the warm catalog.
  const tick = runtimeTicker(emit, invoke);
  await act(async () => { tick(); await vi.advanceTimersByTimeAsync(6_500); });
  const afterEvidence = modelCalls(invoke);
  expect(afterEvidence).toBeLessThanOrEqual(2);
  for (let elapsed = 0; elapsed < 60_000; elapsed += 6_500) {
    await act(async () => { tick(); await vi.advanceTimersByTimeAsync(6_500); });
  }
  expect(modelCalls(invoke)).toBe(afterEvidence);
});

it("concurrent reads for one session share one request, picker open included", async () => {
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const { ui, invoke } = setup(verb => {
    if (verb === "models") return gate.then(() => acpCatalog);
  });
  await ui.store.refresh();
  const reads = [
    ui.refreshSessionModelCatalog(target, authority, { reuseWarm: true, automatic: true }),
    ui.refreshSessionModelCatalog(target, authority, { reuseWarm: true }),
    ui.refreshSessionModelCatalog(target, authority),
  ];
  release();
  const settled = await Promise.all(reads);
  expect(modelCalls(invoke)).toBe(1);
  expect(settled.every(snapshot => snapshot.acpCatalog?.runtimeId === "rt-1")).toBe(true);
});

it("a remembered failure survives ten minutes of roster churn; only a push for it, a picker open or a replaced runtime reads again", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  // Ordinary churn seen around manager's re-reads: fleet.event + roster.changed for her
  // agent every ~30 s, with busy/idle presence, transport, incarnation revision,
  // capabilities and another live runtime of the same agent coming and going.
  let step = 0;
  let startedAt = 1_797_840_000_000;
  const churnRow = () => ({
    presence: step % 2 ? "busy" : "online",
    startedAt,
    incarnationRevision: 100 + step,
    capabilities: step % 3 ? ["prompt", "interrupt"] : ["prompt"],
    ...(step % 2 ? {} : { transport: undefined }),
  });
  const { ui, invoke, emit } = setup((verb) => {
    if (verb === "models") throw new Error("nexus gateway 502: acp_state_unavailable");
    if (verb === "runtimes") {
      const own = { agentId: authority.agentId, runtimeId: authority.sessionId, harness: "claude", active: true, transport: "pty", ...churnRow() };
      const sibling = { agentId: authority.agentId, runtimeId: "s_sibling", harness: "claude", presence: "online", active: true, startedAt: 5 };
      return { runtimes: step % 2 ? [sibling, own] : [own] };
    }
    if (verb === "members") return { members: [{ ...authority, name: target, agent: "claude", presence: step % 2 ? "busy" : "online" }] };
  });
  await act(async () => { await ui.store.refresh(); });
  const Conversation = makeConversation(ui);
  render(<Conversation params={params} active updateParams={() => {}} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  const tick = runtimeTicker(emit, invoke);
  const churn = async (minutes: number) => {
    for (let elapsed = 0; elapsed < minutes * 60_000; elapsed += 6_500) {
      await act(async () => {
        if (elapsed % 32_500 === 0) {
          step += 1;
          ui.store.applyBusEvent({ kind: "agent_lifecycle", lifecycle: "status", sessionId: authority.sessionId, data: { presence: step % 2 ? "busy" : "online" }, turnActive: step % 2 === 1, currentWork: step % 2 ? "Running tool" : null });
          ui.store.refreshFromRosterEvent({ keys: ["fleet-roster", "runtimes"] });
          await ui.store.refresh();
        }
        tick();
        await vi.advanceTimersByTimeAsync(6_500);
      });
    }
  };
  const pushFor = (session: string, agentId: string, sessionId: string) => emit("session-stream", {
    session, gateway, agentId, runtimeSessionId: sessionId, op: "session_model", runtimeId: sessionId,
    catalog: { ...acpCatalog, t: "session.model", backend: "headed", availability: "unsupported", reason: "headed_config_unsupported",
      binding: { agentId, sessionId, runtimeId: sessionId }, agentId, sessionId, runtimeId: sessionId },
  });

  await churn(10);
  expect(step).toBeGreaterThanOrEqual(18);
  expect(modelCalls(invoke)).toBe(1);

  // A session.model push for this session: exactly one more read.
  await act(async () => { pushFor(target, authority.agentId, authority.sessionId); await vi.advanceTimersByTimeAsync(50); });
  await churn(2);
  expect(modelCalls(invoke)).toBe(2);

  // A push for another session: none.
  await act(async () => { pushFor("prober", "a_s_other", "s_other"); await vi.advanceTimersByTimeAsync(50); });
  await churn(2);
  expect(modelCalls(invoke)).toBe(2);

  // The operator opens the model picker: exactly one more.
  await act(async () => { await ui.refreshSessionModelCatalog(target, authority).catch(() => undefined); });
  await churn(2);
  expect(modelCalls(invoke)).toBe(3);

  // The runtime is really replaced (restart: new start time): one read, then quiet.
  startedAt += 60_000;
  await churn(2);
  expect(modelCalls(invoke)).toBe(4);
});
