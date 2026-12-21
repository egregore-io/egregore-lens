// @vitest-environment jsdom
//
// story 2 r2: Operator's live build (134eb14b3) hit "Python bridge is busy
// (pending invoke capacity 96 exceeded)" 45 s after start. RCA: each chat tab
// that is shown starts about ten Nexus bridge invokes (two runtime_watch, one
// from the lane header and one from the conversation, then commands, models,
// session_skills, session_transcript_cached, queue_snapshot, observe_tail,
// agent_runtimes, and observe_park/observe_stop when it is left). With many
// chat tabs restored and shown one after another while the Gateway is slow,
// these pile up at the bridge (35 s timeout) past its 96 slots.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/runtime/transports/nativeBackend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime/transports/nativeBackend")>()),
  invokeBackend: vi.fn(),
}));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

import { invokeBackend } from "@/runtime/transports/nativeBackend";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { createPluginBackendInvoke, PLUGIN_BACKEND_MAX_CLEANUP, PLUGIN_BACKEND_MAX_IN_FLIGHT } from "@/plugin/runtime/backendInvoke";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { makeConversation } from "./components/Conversation";
import { makeFramedConversation } from "./laneHeader";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

const gateway = "http://127.0.0.1:7777";
// Operator's mix: twelve agents restored as chat tabs.
const names = ["coordinator", "Drafter", "Implementer", "mentor", "checker", "maintainer", "porter", "Archivist", "inspector", "Monitor", "Designer", "Watcher"];
const lanes = names.map((name, index) => ({ name, agentId: `a_${index}`, sessionId: `s_${index}` }));
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.mocked(invokeBackend).mockReset();
  vi.unstubAllGlobals();
});

/** The real plugin backend seam over a bridge that counts what is in flight;
 *  the Gateway answers the roster and nothing else (a slow Gateway). */
async function harness({ gatewayAnswers = false }: { gatewayAnswers?: boolean } = {}) {
  const sent: Array<{ verb: string; args: Record<string, unknown> }> = [];
  let inFlight = 0;
  let peak = 0;
  vi.mocked(invokeBackend).mockImplementation((async (wire: string, args: Record<string, unknown> = {}) => {
    const verb = wire.replace(/^nexus\./, "");
    sent.push({ verb, args });
    if (verb === "status") return { configured: true, connected: true, gatewayUrl: gateway, writeAuthenticated: true, recordingMode: "gateway" };
    if (verb === "members") return { members: lanes.map((lane) => ({ name: lane.name, agentId: lane.agentId, sessionId: lane.sessionId, agent: "claude", presence: "online" })) };
    if (verb === "runtimes") return { runtimes: [] };
    if (verb === "threads") return { threads: [] };
    if (gatewayAnswers) return {};
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    return new Promise(() => {});
  }) as never);
  const ctx = {
    backend: createPluginBackendInvoke({ manifest: { id: "lens.nexus", name: "Nexus", version: "0", contributes: {}, capabilities: [] }, fail: () => {} }),
    events: { on: () => Object.assign(() => {}, { ready: Promise.resolve() }) },
    nav: { openSurface: vi.fn() },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();
  const Framed = makeFramedConversation(ui, makeConversation(ui));
  const tab = (index: number) => {
    const lane = lanes[index]!;
    return (
      <SurfaceFrame key={`tab-${index}`} frameKey={`tab-${index}`} placement="main" title={lane.name} policy={() => ({ placement: "main", title: lane.name, handlers: {} })}>
        <Framed active params={{ mode: "session", target: lane.name, agentId: lane.agentId, sessionId: lane.sessionId, gatewayUrl: gateway }} updateParams={() => {}} />
      </SurfaceFrame>
    );
  };
  return { sent, tab, get inFlight() { return inFlight; }, get peak() { return peak; } };
}

const watchesFor = (sent: Array<{ verb: string; args: Record<string, unknown> }>, agentId: string, verb = "runtime_watch") =>
  sent.filter((call) => call.verb === verb && (verb !== "runtime_watch" || call.args.agentId === agentId)).length;

describe("Nexus chat tabs share the bridge", () => {
  it("one runtime watch per agent lane, shared by its conversation and lane header; leaving and coming back neither unwatches nor rewatches", async () => {
    const h = await harness({ gatewayAnswers: true });
    const view = render(h.tab(0));
    await act(async () => {});
    expect(watchesFor(h.sent, "a_0")).toBe(1);
    view.rerender(h.tab(1));
    await act(async () => {});
    view.rerender(h.tab(0));
    await act(async () => {});
    expect(watchesFor(h.sent, "a_0")).toBe(1);
    expect(watchesFor(h.sent, "a_1")).toBe(1);
    expect(h.sent.filter((call) => call.verb === "runtime_unwatch")).toHaveLength(0);
  });

  it("restoring twelve chat tabs and showing each in turn keeps Nexus invokes at the bridge well under its 96", async () => {
    const h = await harness();
    const view = render(h.tab(0));
    await act(async () => {});
    for (let index = 1; index < lanes.length; index += 1) {
      view.rerender(h.tab(index));
      await act(async () => {});
    }
    // Every tab was shown once, against a Gateway that answers nothing.
    // r2.1/r2.2 (Sender): reads share a lane of 24 and cleanup (the parks
    // and stops each switch sends) a lane of 16; only controls such as the
    // hook capacity report go out at once. The plugin's reads and cleanup
    // together hold at most 40 of the bridge's 96 (was 138 before r2), so
    // Stop always has room.
    const controls = h.sent.filter((call) => call.verb === "hook_requests_capacity").length;
    expect(h.peak - controls).toBeLessThanOrEqual(PLUGIN_BACKEND_MAX_IN_FLIGHT + PLUGIN_BACKEND_MAX_CLEANUP);
  });
});
