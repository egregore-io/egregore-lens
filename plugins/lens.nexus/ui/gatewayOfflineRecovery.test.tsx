// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { makeConversation } from "./components/Conversation";
import { makeRailSection } from "./components/RailSection";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const gateway = "http://127.0.0.1:7101";
const lane = { agentId: "a_one", sessionId: "s_one" };
const sessions: NexusUi[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  sessions.splice(0).forEach(ui => ui.dispose());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function workbench() {
  const server = {
    offline: false, queueStalled: false, viewer: "first viewer", extraRow: false,
    resolverFailure: false, movedDuringRoster: false,
    rosterGate: null as ReturnType<typeof deferred> | null,
  };
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    if (verb === "status") {
      if (server.offline) {
        // All probes for the one configured source failed. No operator,
        // connected URL or write authority is reported by the backend.
        return { configured: false, connected: false, writeAuthenticated: false,
          offlineGatewayUrl: gateway, error: "no healthy nexus gateway — candidates tried" };
      }
      return { configured: true, connected: true, gatewayUrl: gateway, recordingMode: "gateway",
        writeAuthenticated: true, localOperatorName: server.viewer, localOperatorProject: "default" };
    }
    if (verb === "thread_history_cached") return { entries: [] };
    if (verb === "session_transcript_cached") return null;
    if (server.resolverFailure && verb === "queue_snapshot") throw new Error(
      "no healthy nexus gateway — candidates tried: discovery: " + gateway + " (failed health)");
    if (server.offline || (server.queueStalled && verb === "queue_snapshot")) throw new Error(`nexus gateway unreachable at ${gateway}: timeout`);
    if (verb === "members" || verb === "channel_roster") {
      if (server.movedDuringRoster) {
        if (args.expectedGatewayUrl === gateway) throw new Error("Gateway changed; discard read");
        return { members: [{ ...lane, name: "foreign agent" }] };
      }
      if (server.rosterGate) await server.rosterGate.promise;
      return { members: [{ name: "Ada", ...lane, kind: "local.agent", agent: "codex", presence: "online" }] };
    }
    if (verb === "threads") return { threads: [{ name: "ops", members: ["Ada"] }] };
    if (verb === "queue_snapshot") return { target: "Ada", sessionId: lane.sessionId, commands: [] };
    const messages = server.extraRow ? ["original", "joined"] : ["original"];
    if (verb === "thread_history") {
      const entries = messages.map((id, index) => ({ messageId: id, from: "Ada", when: index + 1,
        body: `${server.viewer} channel ${id}` }));
      // The resumed answer overlaps the last held message, as a replay can.
      return { gatewayUrl: gateway, mode: args.anchor ? "append" : "replace", entries };
    }
    if (verb === "observe_tail") {
      return { events: messages.map((id, index) => ({ id, role: "agent", when: index + 1,
        text: `${server.viewer} lane ${id}` })), turnActive: false, live: true };
    }
    if (verb === "session_transcript") {
      return { events: [], head: { root_id: "file", revision: 1 }, cursors: {}, has_before: false, has_after: false };
    }
    if (verb === "submission_recovery") return { sessionId: lane.sessionId, entries: [], dismissed: [] };
    return {};
  });
  const ui = new NexusUi({
    backend: { invoke }, events: { on: () => () => {} },
    storage: { get: (_: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(), chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext);
  sessions.push(ui);
  await ui.store.refresh();
  const Conversation = makeConversation(ui);
  const Rail = makeRailSection(ui);
  const view = render(<>
    <nav aria-label="Nexus fixture"><Rail /></nav>
    <section aria-label="channel fixture">
      <Conversation active params={{ mode: "thread", target: "ops", gatewayUrl: gateway }} updateParams={() => {}} />
    </section>
    <section aria-label="agent fixture">
      <Conversation active params={{ mode: "session", target: "Ada", gatewayUrl: gateway, ...lane }} updateParams={() => {}} />
    </section>
  </>);
  const surfaces = [
    { dom: within(view.getByRole("region", { name: "channel fixture" })), label: "channel" },
    { dom: within(view.getByRole("region", { name: "agent fixture" })), label: "lane" },
  ];
  await act(async () => { await vi.advanceTimersByTimeAsync(25); });
  for (const { dom, label } of surfaces) {
    expect(dom.getAllByText(`first viewer ${label} original`)).toHaveLength(1);
  }
  async function goOffline() {
    server.offline = true;
    await act(async () => { await ui.store.refresh(); });
  }
  const rail = within(view.getByRole("navigation", { name: "Nexus fixture" }));
  return { ui, server, surfaces, rail, goOffline, invoke };
}

it.each(["status", "queue_snapshot"])(
  "retains the rail and transcripts after a %s outage and resumes without a user refresh", async verb => {
    const { ui, server, surfaces, rail, goOffline } = await workbench();
    if (verb === "status") {
      await goOffline();
    } else {
      // The queue can time out while /health and both roster reads still answer.
      server.queueStalled = true;
      await act(async () => {
        await expect(ui.refreshQueueProjection("Ada", { ...lane, gatewayUrl: gateway })).rejects.toThrow(/unreachable/);
        await vi.advanceTimersByTimeAsync(5_000);
      });
    }
    expect(rail.getByRole("button", { name: /ops/i })).toBeTruthy();
    expect(rail.getByRole("button", { name: /Ada/i })).toBeTruthy();
    for (const { dom, label } of surfaces) {
      expect(dom.getAllByText(`first viewer ${label} original`)).toHaveLength(1);
      expect(dom.queryAllByText(/offline/i).length).toBeGreaterThan(0);
      expect(dom.queryByRole("textbox")).toBeNull();
    }
    server.offline = false;
    server.queueStalled = false;
    server.extraRow = true;
    // Advance the background retry schedule. No click, remount or explicit refresh.
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    for (const { dom, label } of surfaces) {
      expect(dom.getAllByText(`first viewer ${label} original`)).toHaveLength(1);
      expect(dom.getAllByText(`first viewer ${label} joined`)).toHaveLength(1);
      expect(dom.queryAllByText(/offline/i)).toHaveLength(0);
    }
  },
);

it("retires the offline viewer's rows before a different viewer's roster arrives at the same URL", async () => {
  const { ui, server, surfaces, goOffline } = await workbench();
  await goOffline();
  server.viewer = "second viewer";
  server.offline = false;
  server.rosterGate = deferred();
  let refresh!: Promise<void>;
  try {
    await act(async () => { refresh = ui.store.refresh(); await Promise.resolve(); });
    for (const { dom, label } of surfaces) {
      expect(dom.queryByText(`first viewer ${label} original`)).toBeNull();
    }
  } finally {
    server.rosterGate.resolve();
    await act(async () => { await refresh; await vi.advanceTimersByTimeAsync(2200); });
  }
  for (const { dom, label } of surfaces) {
    expect(dom.queryByText(`first viewer ${label} original`)).toBeNull();
    expect(dom.getAllByText(`second viewer ${label} original`)).toHaveLength(1);
  }
});

it("keeps the verified panes when the queue retry cannot resolve a healthy Gateway", async () => {
  const { ui, server, surfaces } = await workbench();
  server.queueStalled = true;
  await act(async () => {
    await expect(ui.refreshQueueProjection("Ada", { ...lane, gatewayUrl: gateway })).rejects.toThrow(/unreachable/);
    server.resolverFailure = true;
    await ui.store.refresh();
  });
  expect(ui.store.getSnapshot().gatewayOffline).toBe(true);
  for (const { dom, label } of surfaces) expect(dom.getAllByText(`first viewer ${label} original`)).toHaveLength(1);
  server.resolverFailure = server.queueStalled = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
  expect(ui.store.getSnapshot().status?.connected).toBe(true);
});

it("refuses a foreign roster during recovery", async () => {
  const { ui, server, goOffline } = await workbench();
  await goOffline();
  server.offline = false;
  server.movedDuringRoster = true;
  await act(async () => { await ui.store.refresh(); });
  expect(ui.store.getSnapshot().members.map(m => m.name)).not.toContain("foreign agent");
  expect(ui.store.getSnapshot().status?.connected).toBe(false);
});

it.each([false, true])("restores unsent drafts only with matching viewer (viewer changed = %s)", async changed => {
  const { server, surfaces, goOffline, invoke } = await workbench();
  for (const { dom, label } of surfaces)
    fireEvent.change(dom.getByRole("textbox"), { target: { value: label + " unsent draft" } });
  await goOffline();
  server.offline = false;
  if (changed) server.viewer = "second viewer";
  await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
  for (const { dom, label } of surfaces)
    expect(dom.getByRole("textbox")).toHaveProperty("value", changed ? "" : label + " unsent draft");
  expect(invoke.mock.calls.some(([verb]) => ["post", "session_prompt", "session_steer"].includes(verb))).toBe(false);
});
