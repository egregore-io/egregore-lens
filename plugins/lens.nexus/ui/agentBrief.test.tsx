// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen as rtlScreen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NexusUi } from "./runtime";
import { AgentBrief, dispatchAgentBriefLifecycle } from "./agentBrief";
import { resetNexusStatusCacheForTest } from "./nexusStatusCache";
import type { PluginContext } from "./plugin-api";
import type { NexusRuntime } from "./model";
import telemetryFixture from "../tests/fixtures/runtime.telemetry.json";
import acpCatalogFixture from "../tests/fixtures/session-model-catalog-acp.json";
import { makeConversation } from "./components/Conversation";
import { retireIdleRuntimeWatchesForTests } from "./runtimeWatchHub";
import type { SurfaceRenderProps } from "./plugin-api";

// agent-brief design: one brief, no second SessionBrief. Queries read the brief page;
// dialogs (Compact) are portaled and read through rtlScreen.
const screen = new Proxy(rtlScreen, {
  get(target, prop, receiver) {
    const root = typeof document === "undefined" ? null : document.querySelector<HTMLElement>('[data-testid="nexus-agent-brief"]');
    if (root && typeof prop === "string" && /^(get|query|find)(All)?By(?!TestId)/.test(prop)) {
      return (within(root) as unknown as Record<string, unknown>)[prop];
    }
    return Reflect.get(target, prop, receiver);
  },
});

/** Opens one of the brief's tabs: Overview, Artifacts, Usage, Session, Skills and tools, Access. */
function tab(name: string) {
  const nav = rtlScreen.getByTestId("nexus-agent-brief-tabs");
  fireEvent.click(within(nav).getByRole("button", { name: new RegExp(`^${name}`) }));
}
function pill(): HTMLElement {
  return rtlScreen.getByTestId("nexus-agent-brief-status-pill");
}
/** The value beside a key-value label, inside an optional section. */
function kvValue(label: string, section?: string): string | null {
  const root = section ? rtlScreen.getByTestId(section) : document.body;
  const row = [...root.querySelectorAll(".nx-ap-kv")].find((el) => el.querySelector(":scope > span")?.textContent === label);
  return row?.querySelector(":scope > strong")?.textContent ?? null;
}
/** Usage → Compact context → confirm. */
async function compactNow() {
  tab("Usage");
  fireEvent.click(await rtlScreen.findByRole("button", { name: "Compact context" }));
  fireEvent.click(within(rtlScreen.getByRole("dialog")).getByRole("button", { name: "Compact" }));
}

afterEach(() => {
  cleanup();
  resetNexusStatusCacheForTest();
  window.localStorage.clear();
});

describe("AgentBrief", () => {
  it("mounts without local PACT events and exposes unavailable artifact queries", async () => {
    const { ui, invoke } = await fakeUi({ artifactResponses: [new Error("Artifact groups unavailable: Gateway resource is not defined")] });
    const subscribe = ui.ctx.events.on.bind(ui.ctx.events);
    const on = vi.spyOn(ui.ctx.events, "on").mockImplementation((stream, handler) => {
      if ((stream as string) === "pact") throw new Error("events:pact capability is not declared");
      return subscribe(stream, handler);
    });
    render(<AgentBrief ui={ui} name="integrator" />);
    await waitFor(() => expect(ui.ctx.fail).toHaveBeenCalledWith(
      "nexus.session_artifacts(integrator)", expect.objectContaining({ message: expect.stringContaining("Artifact groups unavailable") }),
    ));
    expect(invoke).toHaveBeenCalledWith("session_artifacts", { name: "integrator", limit: 200 }, { read: true });
    expect(on.mock.calls.some(([stream]) => (stream as string) === "pact")).toBe(false);
    ui.dispose();
  });
  // story 2: one conversation wherever it sits (the "side" role retired).
  it("keeps the embedded brief on its captured Gateway", async () => {
    const { ui } = await fakeUi();
    Object.assign(ui.ctx, { chatPlane: { buildConversation: vi.fn(() => ({})) } });
    const View = makeConversation(ui);
    const props: SurfaceRenderProps = { active: false, updateParams: vi.fn(), params: { mode: "session", target: "integrator", view: "brief", agentId: "a_integrator", sessionId: "s_integrator", gatewayUrl: "http://nexus" } };
    const view = render(<View {...props} />);
    expect(pill().textContent).toBe("Quiet");
    const snapshot = ui.store.getSnapshot();
    const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue({ ...snapshot, status: { ...snapshot.status!, gatewayUrl: "http://other" } });
    view.rerender(<View {...props} />);
    expect(rtlScreen.queryByTestId("nexus-agent-brief-status-pill")?.textContent).not.toBe("Quiet");
    view.unmount(); spy.mockRestore(); ui.dispose();
  });
  it.each(["gateway", "member"] as const)("blocks exact lifecycle after captured %s changes", async (change) => {
    const { ui, invoke } = await fakeUi();
    render(<AgentBrief ui={ui} name="integrator" />);
    tab("Session");
    const snapshot = ui.store.getSnapshot();
    const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue(change === "gateway"
      ? { ...snapshot, status: { ...snapshot.status!, gatewayUrl: "http://other" } }
      : { ...snapshot, members: [{ ...snapshot.members[0]!, agentId: "a_other", sessionId: "s_other" }] });
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    fireEvent.click(screen.getByRole("button", { name: "Evict" }));
    await act(async () => {});
    expect(invoke.mock.calls.filter(([verb]) => verb === "kill_agent" || verb === "evict_agent")).toEqual([]);
    spy.mockRestore();

    // Pinned brief omits agent-wide Kill/Evict buttons and refuses handler dispatch.
    cleanup();
    const authority = { agentId: "a_integrator", sessionId: "s_integrator" };
    render(<AgentBrief ui={ui} name="integrator" authority={authority} gatewayUrl="http://nexus" />);
    tab("Session");
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Evict" })).toBeNull();
    expect(screen.getByTestId("nexus-agent-brief-pinned").textContent).toContain("Agent-wide Stop and Evict are unavailable here");
    await dispatchAgentBriefLifecycle({
      ui,
      name: "integrator",
      verb: "kill_agent",
      authority,
      member: snapshot.members[0] ?? null,
      capturedGateway: "http://nexus",
      gatewayUrl: "http://nexus",
    });
    await dispatchAgentBriefLifecycle({
      ui,
      name: "integrator",
      verb: "evict_agent",
      authority,
      member: snapshot.members[0] ?? null,
      capturedGateway: "http://nexus",
      gatewayUrl: "http://nexus",
    });
    expect(invoke.mock.calls.filter(([verb]) => verb === "kill_agent" || verb === "evict_agent")).toEqual([]);
    ui.dispose();
  });
  it("does not read or reuse name-only artifacts for an exact brief", async () => {
    const { ui, invoke } = await fakeUi({ sessionArtifacts: { total: 1, groups: [{ id: "latest", label: "LATEST", turn: null, artifacts: [
      { id: "wrong", name: "other-agent.md", path: "/tmp/other-agent.md", kind: "md", turn: null, created_at_ms: 1 },
    ] }] } });
    const legacy = render(<AgentBrief ui={ui} name="integrator" />);
    expect(await screen.findByText("other-agent.md")).toBeTruthy();
    legacy.unmount(); invoke.mockClear();
    render(<AgentBrief ui={ui} name="integrator" authority={{ agentId: "a_integrator", sessionId: "s_integrator" }} gatewayUrl="http://nexus" />);
    await act(async () => {});
    expect(screen.queryByText("other-agent.md")).toBeNull();
    expect(invoke.mock.calls.filter(([verb]) => verb === "session_artifacts")).toEqual([]);
    ui.dispose();
  });
  it("reads live artifacts from only the exact lane and clears them across gateways", async () => {
    const { ui } = await fakeUi();
    const authority = { agentId: "a_integrator", sessionId: "s_integrator" };
    const lane = ui.sessionLaneKey("integrator", authority);
    ui.sessionStream.apply({ session: lane, op: "upsert", row: { id: "input", role: "operator", text: "write", when: 1 } });
    ui.sessionStream.apply({ session: lane, op: "upsert", row: { id: "tool", role: "agent", text: "", when: 2,
      tool: { id: "tool", name: "write_file", args: '{"path":"/tmp/exact.md"}', result: "", status: "done" } } });
    const view = render(<AgentBrief ui={ui} name="integrator" authority={authority} gatewayUrl="http://nexus" />);
    expect(await screen.findByText("exact.md")).toBeTruthy();
    view.rerender(<AgentBrief ui={ui} name="integrator" authority={authority} gatewayUrl="http://other" />);
    expect(screen.queryByText("exact.md")).toBeNull();
    ui.dispose();
  });
  it("keeps an exact runtime across rename and old-name reuse", async () => {
    const { ui, invoke } = await fakeUi({ runtime: { agentId: "a_integrator", runtimeId: "s_integrator", harness: "opencode", model: "glm-5.2" } });
    const snapshot = ui.store.getSnapshot();
    const old = snapshot.members[0];
    const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue({ ...snapshot, members: [
      { ...old, name: "kestrel", agent: "opencode" },
      { ...old, name: "integrator", agentId: "a_other", sessionId: "s_other", presence: "offline" },
    ] });
    const view = render(<AgentBrief ui={ui} name="integrator" authority={{ agentId: "a_integrator", sessionId: "s_integrator" }} gatewayUrl="http://nexus" />);
    expect(await screen.findByRole("heading", { name: "kestrel" })).toBeTruthy();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("agent_runtimes", { agentId: "a_integrator" }, { read: true }));
    // The model sits in Session settings (agent-brief design), never in the hero.
    expect(within(screen.getByTestId("nexus-agent-brief-hero")).queryByText("glm-5.2")).toBeNull();
    expect(pill().textContent).toBe("Quiet");
    view.unmount(); spy.mockRestore(); ui.dispose();
  });
  it("does not rebind an exact brief to a different Gateway", async () => {
    const { ui, invoke } = await fakeUi({ runtimeStream: true });
    const view = render(<AgentBrief ui={ui} name="integrator" authority={{ agentId: "a_integrator", sessionId: "s_integrator" }} gatewayUrl="http://other" />);
    await act(async () => {});
    expect(invoke.mock.calls.some(([verb]) => verb === "runtime_watch" || verb === "agent_runtimes")).toBe(false);
    view.unmount(); ui.dispose();
  });
  it.each(["disconnected", "unavailable", "empty", "gateway"] as const)("qualifies cached busy hero after %s instead of claiming live presence", async (transition) => {
    const { ui, invoke, emit } = await fakeUi({ runtimeStream: true, presence: "busy" });
    const rendered = render(<AgentBrief ui={ui} name="integrator" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
    const call = invoke.mock.calls.find(([verb]) => verb === "runtime_watch")!;
    const watchId = (call as unknown as [string, { watchId: string }])[1].watchId;
    const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_integrator", connectionGeneration: 1, subscriptionId: "hero" };
    const frame = { t: "runtime.snapshot", subscriptionId: "hero", agentId: "a_integrator", sequence: 1,
      runtimes: [{ ...structuredClone(telemetryFixture), agentId: "a_integrator", runtimeId: "s_integrator", presence: "busy" }] };
    act(() => {
      emit("runtime-snapshot", { ...common, kind: "connecting" });
      emit("runtime-snapshot", { ...common, kind: "frame", frame });
    });
    await waitFor(() => expect(pill().textContent).toBe("Working"));
    let restore: (() => void) | undefined;
    if (transition === "gateway") {
      const snapshot = ui.store.getSnapshot();
      const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue({ ...snapshot, status: { ...snapshot.status!, connected: false } });
      restore = () => spy.mockRestore();
      rendered.rerender(<AgentBrief ui={ui} name="integrator" />);
    } else act(() => {
      if (transition === "disconnected") emit("runtime-snapshot", { ...common, kind: "disconnected" });
      else emit("runtime-snapshot", { ...common, kind: "frame", frame: transition === "empty"
        ? { ...frame, sequence: 2, runtimes: [] }
        : { t: "runtime.unavailable", subscriptionId: "hero", agentId: "a_integrator", sequence: 2, reason: "unavailable" } });
    });
    try {
      const label = transition === "empty" ? "runtime absent" : transition === "unavailable" ? "connection unavailable" : "disconnected";
      // Connection is its own fact: the pill names it and keeps the last roster report as its title.
      expect(pill().textContent).toBe(label.charAt(0).toUpperCase() + label.slice(1));
      expect(pill().getAttribute("title")).toBe(`${label} · last reported busy`);
      expect(pill().dataset.state).toBe("disconnected");
      expect(screen.getByTestId("nexus-agent-brief-stale")).toBeTruthy();
      expect(ui.store.getSnapshot().members.find(member => member.name === "integrator")?.presence).toBe("busy");
    } finally { restore?.(); rendered.unmount(); ui.dispose(); }
  });
  it.each(["needs_setup", "not_responding"])("renders a ready %s runtime distinctly from offline and preserves terminal access", async presence => {
    const { ui, invoke, emit, terminalOpen } = await fakeUi({
      runtimeStream: true,
      presence,
      runtime: { transport: "pty", capabilities: ["prompt", "observe", "attach"] },
    });
    const rendered = render(<AgentBrief ui={ui} name="integrator" />);
    try {
      await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
      const call = invoke.mock.calls.find(([verb]) => verb === "runtime_watch")!;
      const watchId = (call as unknown as [string, { watchId: string }])[1].watchId;
      const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_integrator", connectionGeneration: 1, subscriptionId: "hero" };
      const frame = { t: "runtime.snapshot", subscriptionId: "hero", agentId: "a_integrator", sequence: 1,
        runtimes: [{ ...structuredClone(telemetryFixture), agentId: "a_integrator", runtimeId: "s_integrator", presence,
          transport: "pty", capabilities: ["prompt", "observe", "attach"] }] };
      act(() => {
        emit("runtime-snapshot", { ...common, kind: "connecting" });
        emit("runtime-snapshot", { ...common, kind: "frame", frame });
      });
      expect(ui.store.getSnapshot().members.find(member => member.name === "integrator")?.presence).toBe(presence);
      expect(pill().dataset.state).toBe("warning");
      expect(pill().textContent).toBe(presence === "needs_setup" ? "Sign-in required" : "Not responding");
      tab("Session");
      expect(kvValue("Supervision", "nexus-agent-brief-status")).toBe(presence === "needs_setup" ? "Sign-in required" : "Not responding");
      fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
      expect(terminalOpen).toHaveBeenCalledTimes(1);
    } finally { rendered.unmount(); ui.dispose(); }
  });
  it("seats the live runtime watch, invalidates availability and honors authoritative absence", async () => {
    const { ui, invoke, emit } = await fakeUi({ runtimeStream: true });
    const rendered = render(<AgentBrief ui={ui} name="integrator" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.objectContaining({ agentId: "a_integrator", gatewayUrl: "http://nexus" }), { read: true }));
    const call = invoke.mock.calls.find(([verb]) => verb === "runtime_watch")!;
    const watchId = (call as unknown as [string, { watchId: string }])[1].watchId;
    expect(pill().textContent).toBe("Awaiting runtime snapshot");
    expect(screen.getByTestId("nexus-agent-brief-stale")).toBeTruthy();
    const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_integrator", connectionGeneration: 1, subscriptionId: "first" };
    const row = structuredClone(telemetryFixture);
    row.agentId = "a_integrator"; row.runtimeId = "s_integrator";
    row.modelReport.telemetry.usage.observation.totalTokens = 7;
    act(() => {
      emit("runtime-snapshot", { ...common, kind: "connecting" });
      emit("runtime-snapshot", { ...common, kind: "frame", frame: {
        t: "runtime.snapshot", subscriptionId: "first", agentId: "a_integrator", sequence: 1, runtimes: [row],
      } });
    });
    expect(await screen.findByTitle(/7 tokens · session cumulative/)).toBeTruthy();
    expect(document.querySelectorAll('[data-freshness="connected"]')).toHaveLength(2);
    expect(screen.queryByTestId("nexus-agent-brief-stale")).toBeNull();
    act(() => emit("runtime-snapshot", { ...common, kind: "frame", frame: {
      t: "runtime.unavailable", subscriptionId: "first", agentId: "a_integrator", sequence: 2, reason: "unavailable",
    } }));
    // Stale readings are named together once, not shown as live numbers.
    expect(pill().textContent).toBe("Connection unavailable");
    expect(screen.getByTestId("nexus-agent-brief-stale").textContent).toMatch(/Readings are out of date/);
    expect(screen.queryByTitle(/7 tokens · session cumulative/)).toBeNull();
    act(() => emit("runtime-snapshot", { ...common, kind: "frame", frame: {
      t: "runtime.snapshot", subscriptionId: "first", agentId: "a_integrator", sequence: 3, runtimes: [],
    } }));
    expect(screen.queryByTitle(/7 tokens · session cumulative/)).toBeNull();
    expect(pill().textContent).toBe("Runtime absent");
    rendered.unmount();
    // story 2 r2: the lane's shared watch lingers briefly for the next
    // consumer, then stops and unwatches.
    expect(invoke).not.toHaveBeenCalledWith("runtime_unwatch", { watchId }, { cleanup: expect.anything() });
    retireIdleRuntimeWatchesForTests(ui.ctx);
    expect(invoke).toHaveBeenCalledWith("runtime_unwatch", { watchId }, { cleanup: expect.anything() });
    ui.dispose();
  });
  it("labels a stopped canonical runtime historical even while the roster is still online", async () => {
    const { ui, invoke, emit } = await fakeUi({ runtimeStream: true });
    const rendered = render(<AgentBrief ui={ui} name="integrator" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
    const call = invoke.mock.calls.find(([verb]) => verb === "runtime_watch")!;
    const watchId = (call as unknown as [string, { watchId: string }])[1].watchId;
    const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_integrator", connectionGeneration: 1, subscriptionId: "stopped" };
    const row = { ...structuredClone(telemetryFixture), agentId: "a_integrator", runtimeId: "s_integrator", active: false, stoppedAt: 2 };
    act(() => {
      emit("runtime-snapshot", { ...common, kind: "connecting" });
      emit("runtime-snapshot", { ...common, kind: "frame", frame: {
        t: "runtime.snapshot", subscriptionId: "stopped", agentId: "a_integrator", sequence: 1, runtimes: [row],
      } });
    });
    await waitFor(() => expect(pill().textContent).toBe("Stopped"));
    expect(screen.getByTestId("nexus-agent-brief-stale").textContent).toMatch(/last updated at/);
    expect(screen.queryByTitle(/120 tokens · session cumulative/)).toBeNull();
    tab("Session");
    // A stopped runtime is not an idle turn: supervision and the turn are separate rows.
    expect(kvValue("Supervision", "nexus-agent-brief-status")).toBe("Stopped");
    expect(kvValue("Live turn", "nexus-agent-brief-status")).toBe("Not running");
    rendered.unmount(); ui.dispose();
  });
  it("fences late runtime reads when the displayed gateway changes", async () => {
    const { ui, invoke } = await fakeUi();
    const original = invoke.getMockImplementation()!;
    let resolveOld!: (value: { runtimes: unknown[] }) => void;
    invoke.mockImplementation((verb: string) => verb === "agent_runtimes"
      ? new Promise((resolve) => { resolveOld = resolve; }) : original(verb));
    const rendered = render(<AgentBrief ui={ui} name="integrator" />);
    await waitFor(() => expect(resolveOld).toBeTypeOf("function"));
    const next = structuredClone(telemetryFixture);
    next.agentId = "a_integrator"; next.runtimeId = "s_integrator";
    next.modelReport.telemetry.usage.observation.totalTokens = 7;
    invoke.mockImplementation((verb: string) => verb === "agent_runtimes"
      ? Promise.resolve({ runtimes: [next] }) : original(verb));
    const snapshot = ui.store.getSnapshot();
    const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue({ ...snapshot,
      status: { ...snapshot.status!, gatewayUrl: "http://new" } });
    rendered.rerender(<AgentBrief ui={ui} name="integrator" />);
    expect(await screen.findByTitle(/7 tokens · session cumulative/)).toBeTruthy();
    const old = { ...telemetryFixture, agentId: "a_integrator", runtimeId: "s_integrator" };
    await act(async () => resolveOld({ runtimes: [old] }));
    expect(screen.queryByTitle(/120 tokens · session cumulative/)).toBeNull();
    expect(screen.getByTitle(/7 tokens · session cumulative/)).toBeTruthy();
    spy.mockRestore(); ui.dispose();
  });

  it("displays exact-bound canonical telemetry as a snapshot in the real brief", async () => {
    const runtime = { ...telemetryFixture, agentId: "a_integrator", runtimeId: "s_integrator" };
    const { ui } = await fakeUi({ runtime });
    render(<AgentBrief ui={ui} name="integrator" />);
    expect(await screen.findByTitle(/75% remaining · native/)).toBeTruthy();
    expect(screen.getByTitle(/120 tokens · session cumulative/)).toBeTruthy();
    expect(document.querySelectorAll('[data-freshness="snapshot"]')).toHaveLength(2);
    expect(screen.getByRole("meter", { name: "Context used · native" }).getAttribute("aria-valuenow")).toBe("25");
    tab("Usage");
    expect(screen.getByRole("button", { name: "Compact context" })).toBeTruthy();
    ui.dispose();
  });

  it.each(["agent", "runtime"])("does not display another %s's telemetry", async (changed) => {
    const runtime = { ...telemetryFixture, agentId: "a_integrator", runtimeId: "s_integrator" };
    if (changed === "agent") runtime.agentId = "foreign";
    else runtime.runtimeId = "foreign";
    const { ui, invoke } = await fakeUi({ runtime });
    render(<AgentBrief ui={ui} name="integrator" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("agent_runtimes", { agentId: "integrator" }, { read: true }));
    expect(screen.queryByTitle(/75% remaining · native/)).toBeNull();
    ui.dispose();
  });

  it("marks an inactive observer's telemetry historical instead of live", async () => {
    const runtime = structuredClone(telemetryFixture);
    runtime.agentId = "a_integrator";
    runtime.runtimeId = "s_integrator";
    runtime.modelReport.observerActive = false;
    const { ui } = await fakeUi({ runtime });
    render(<AgentBrief ui={ui} name="integrator" />);
    expect(await screen.findByTestId("nexus-agent-brief-stale")).toBeTruthy();
    expect(screen.queryByTitle(/75% remaining · native/)).toBeNull();
    // The session itself is still live: only its readings are old.
    expect(pill().textContent).toBe("Quiet");
    ui.dispose();
  });

  it.each(["gateway", "session"])(
    "rejects Compact completion after its captured %s changes",
    async (changed) => {
      const { ui, invoke } = await fakeUi();
      render(<AgentBrief ui={ui} name="integrator" />);
      await screen.findByTestId("nexus-agent-brief");
      let resolve!: () => void;
      const base = invoke.getMockImplementation()!;
      invoke.mockImplementation((verb: string, args?: unknown, opts?: unknown) =>
        verb === "compact"
          ? new Promise<{ ok: boolean }>((done) => {
              resolve = () => done({ ok: true });
            })
          : base(verb, args, opts),
      );
      await compactNow();
      await waitFor(() => expect(resolve).toBeTypeOf("function"));
      const captured = ui.store.getSnapshot();
      const current =
        changed === "gateway"
          ? {
              ...captured,
              status: { ...captured.status!, gatewayUrl: "http://new" },
            }
          : {
              ...captured,
              members: captured.members.map((member) => ({
                ...member,
                sessionId: "s_new",
              })),
            };
      const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue(current);
      resolve();
      await waitFor(() => expect(ui.ctx.fail).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole("button", { name: "Compact sent" })).toBeNull();
      expect(
        (screen.getByRole("button", { name: "Compact context" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "compact"),
      ).toHaveLength(1);
      spy.mockRestore();
      ui.dispose();
    },
  );

  it.each(["missing", "duplicate", "stale session", "stale gateway"])(
    "rejects Compact when displayed authority becomes %s",
    async (scenario) => {
      const { ui, invoke } = await fakeUi();
      render(<AgentBrief ui={ui} name="integrator" />);
      tab("Usage");
      fireEvent.click(await screen.findByRole("button", { name: "Compact context" }));
      const button = within(rtlScreen.getByRole("dialog")).getByRole("button", { name: "Compact" });
      const snapshot = ui.store.getSnapshot();
      const current = {
        ...snapshot,
        members:
          scenario === "missing"
            ? []
            : scenario === "duplicate"
              ? [...snapshot.members, ...snapshot.members]
              : scenario === "stale session"
                ? snapshot.members.map((member) => ({
                    ...member,
                    sessionId: "s_new",
                  }))
                : snapshot.members,
        status:
          scenario === "stale gateway"
            ? { ...snapshot.status!, gatewayUrl: "http://new" }
            : snapshot.status,
      };
      const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue(current);
      invoke.mockClear();
      fireEvent.click(button);
      await waitFor(() => expect(ui.ctx.fail).toHaveBeenCalledTimes(1));
      expect(invoke.mock.calls.filter(([verb]) => verb === "compact")).toEqual(
        [],
      );
      spy.mockRestore();
      ui.dispose();
    },
  );

  it("fills the v7 brief from nexus agent data without roles, channels or a second summary", async () => {
    const { ui, invoke, nav } = await fakeUi();

    render(<AgentBrief ui={ui} name="integrator" />);

    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "integrator" })).toBeTruthy();
    // The roster's reported work is the live label.
    expect(within(screen.getByTestId("nexus-agent-brief-live")).getByText(/deploying/)).toBeTruthy();
    // A-166: project/folder live in the composer footer, not the Brief.
    expect(screen.queryByText("metadata-project")).toBeNull();
    expect(document.querySelector(".nx-ap-avatar .nx-identicon")).toBeTruthy();
    // No project roles in Nexus, and the summary is drawn once.
    expect(screen.queryByText("verifier")).toBeNull();
    expect(screen.queryByText(/Role/)).toBeNull();
    expect(document.querySelectorAll(".lens-session-brief, .lens-brief-body")).toHaveLength(0);
    expect(document.querySelectorAll("h1")).toHaveLength(1);

    tab("Session");
    fireEvent.click(screen.getByRole("button", { name: /Claude harness/ }));
    expect(nav.openSurface).toHaveBeenCalledWith(
      "nexus",
      { view: "harness-status", harness: "claude" },
      { title: "Claude harness" },
    );
    expect(kvValue("Capabilities", "nexus-agent-brief-runtime")).toBe("shell, fs.read");
    expect(screen.queryByText("#core-leads")).toBeNull();
    expect(screen.queryByText("a_integrator")).toBeNull();

    await compactNow();
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("compact", {
        name: "integrator",
        agentId: "a_integrator",
        sessionId: "s_integrator",
        expectedGatewayUrl: "http://nexus",
        clientCommandId: expect.stringMatching(/^compact_/),
      }),
    );

    tab("Session");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    fireEvent.click(screen.getByRole("button", { name: "Evict" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("kill_agent", { name: "a_integrator" }),
    );
    expect(invoke).toHaveBeenCalledWith("evict_agent", { name: "integrator" });
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("polls nexus members and runtimes after a lifecycle action", async () => {
    const { ui, invoke, setKilled } = await fakeUi();

    render(<AgentBrief ui={ui} name="integrator" />);

    await waitFor(() => expect(pill().textContent).toBe("Quiet"));
    tab("Session");
    await waitFor(() => expect(kvValue("Runtimes", "nexus-agent-brief-runtime")).toBe("1"));

    setKilled();
    const membersBefore = invoke.mock.calls.filter(
      ([verb]) => verb === "members",
    ).length;
    const runtimesBefore = invoke.mock.calls.filter(
      ([verb]) => verb === "agent_runtimes",
    ).length;
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("kill_agent", { name: "a_integrator" }),
    );
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "members").length,
      ).toBeGreaterThan(membersBefore),
    );
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "agent_runtimes").length,
      ).toBeGreaterThan(runtimesBefore),
    );
    await waitFor(() => expect(pill().textContent).toBe("Offline"));
    expect(kvValue("Runtimes", "nexus-agent-brief-runtime")).toBe("0");
  });

  it("renders Open terminal only for attach-capable runtimes", async () => {
    const { ui } = await fakeUi({
      runtime: {
        transport: "pty",
        capabilities: ["prompt", "observe", "attach"],
      },
    });

    render(<AgentBrief ui={ui} name="integrator" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    tab("Session");
    expect(screen.getByRole("button", { name: "Open terminal" })).toBeTruthy();

    cleanup();

    const { ui: acpUi } = await fakeUi({
      runtime: {
        transport: "acp",
        capabilities: ["prompt", "observe"],
      },
    });

    render(<AgentBrief ui={acpUi} name="integrator" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    tab("Session");
    expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
  });

  it("renders no Open terminal where Lens cannot open an agent's terminal on this computer", async () => {
    const { ui } = await fakeUi({ runtime: { transport: "pty", capabilities: ["prompt", "observe", "attach"] } });
    const { getSnapshot } = ui.store;
    ui.store.getSnapshot = () => ({ ...getSnapshot(), status: { ...getSnapshot().status!, localAgentTerminals: false } });
    render(<AgentBrief ui={ui} name="integrator" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    tab("Session");
    expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
  });

  it("renders busy as a live running lane instead of offline", async () => {
    const { ui } = await fakeUi({ presence: "busy" });

    render(<AgentBrief ui={ui} name="integrator" />);

    await waitFor(() => expect(pill().textContent).toBe("Working"));
    expect(pill().dataset.state).toBe("working");
    tab("Session");
    expect(kvValue("Live turn", "nexus-agent-brief-status")).toBe("Working");
    expect(kvValue("Supervision", "nexus-agent-brief-status")).toBe("Running");
  });

  it("drilldown shows the agent's recorded PACT artifacts via the plugin command", async () => {
    const { ui, invoke } = await fakeUi({
      sessionArtifacts: {
        session_id: "integrator",
        total: 1,
        groups: [
          {
            id: "latest",
            label: "LATEST",
            turn: null,
            artifacts: [
              {
                id: "a1",
                name: "proof.md",
                path: "/tmp/proof.md",
                kind: "md",
                turn: null,
                created_at_ms: 1_700_000_000_000,
              },
            ],
          },
        ],
      },
    });
    render(<AgentBrief ui={ui} name="integrator" />);
    expect(await screen.findByText("proof.md")).toBeTruthy();
    tab("Artifacts");
    const latest = screen.getByText("Latest turn").closest("section") as HTMLElement;
    expect(within(latest).getByText("proof.md")).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText(/Filter artifacts/), {
      target: { value: "proof" },
    });
    expect(screen.getByText("proof.md")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText(/Filter artifacts/), {
      target: { value: "zzz" },
    });
    expect(await screen.findByText("No matching artifacts.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByText("proof.md")).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith("session_artifacts", { name: "integrator", limit: 200 }, { read: true });
  });

  it("drilldown stays honestly empty when the recording has no artifacts", async () => {
    const { ui } = await fakeUi();
    render(<AgentBrief ui={ui} name="integrator" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    expect(screen.queryByText("proof.md")).toBeNull();
  });

  it("retries a torn head-only projection instead of caching false empty history", async () => {
    const row = (id: string) => ({
      id,
      name: `${id}.md`,
      path: `/work/${id}.md`,
      kind: "md",
      turn: null,
      created_at_ms: 1_700_000_000_000,
    });
    const { ui, invoke } = await fakeUi({
      artifactResponses: [
        {
          session_id: "integrator",
          total: 3,
          groups: [
            {
              id: "latest",
              label: "LATEST",
              turn: null,
              artifacts: [row("head")],
            },
          ],
        },
        {
          session_id: "integrator",
          total: 3,
          groups: [
            {
              id: "latest",
              label: "LATEST",
              turn: null,
              artifacts: [row("head")],
            },
            {
              id: "earlier",
              label: "PRINCIPALIER",
              turn: null,
              artifacts: [row("older-a"), row("older-b")],
            },
          ],
        },
      ],
    });

    render(<AgentBrief ui={ui} name="integrator" />);

    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "session_artifacts"),
      ).toHaveLength(2),
    );
    expect(await screen.findByText("older-a.md")).toBeTruthy();
    expect(screen.getByText("older-b.md")).toBeTruthy();
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_artifacts"),
    ).toHaveLength(2);
  });

  it("retains the last artifact projection on read failure without local PACT refresh", async () => {
    const artifact = (name: string) => ({
      session_id: "integrator",
      total: 1,
      groups: [
        {
          id: "latest",
          label: "LATEST",
          turn: null,
          artifacts: [
            {
              id: name,
              name,
              path: `/tmp/${name}`,
              kind: "md",
              turn: null,
              created_at_ms: 1_700_000_000_000,
            },
          ],
        },
      ],
    });
    const { ui, invoke, emit } = await fakeUi({
      artifactResponses: [
        artifact("cached.md"),
        new Error("transient reader failure"),
        artifact("updated.md"),
      ],
    });

    const first = render(<AgentBrief ui={ui} name="integrator" />);
    expect(await screen.findByText("cached.md")).toBeTruthy();
    first.unmount();

    render(<AgentBrief ui={ui} name="integrator" />);
    expect(screen.getByText("cached.md")).toBeTruthy();
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "session_artifacts"),
      ).toHaveLength(2),
    );
    expect(screen.getByText("cached.md")).toBeTruthy();

    emit("pact", { session: "integrator" });
    await act(async () => {});
    expect(screen.queryByText("updated.md")).toBeNull();
    expect(screen.getByText("cached.md")).toBeTruthy();
    expect(invoke.mock.calls.filter(([verb]) => verb === "session_artifacts")).toHaveLength(2);
  });

  it("opens attach-capable runtimes through the terminal plane", async () => {
    const { ui, terminalOpen } = await fakeUi({
      runtime: {
        transport: "pty",
        capabilities: ["prompt", "observe", "attach"],
      },
    });

    render(<AgentBrief ui={ui} name="integrator" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    tab("Session");
    fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));

    expect(terminalOpen).toHaveBeenCalledWith(
      {
        endpoint: {
          providerId: "lens.plugins.nexus.terminal",
          endpointId: 'session:["http://nexus","a_integrator","s_integrator"]',
          title: "integrator",
          writable: true,
          resizePty: true,
        },
      },
      { title: "integrator — shared terminal", placement: "split" },
    );
  });

  it("does not expose in-flight or failed model switches in Brief", async () => {
    const { ui, invoke, emit } = await fakeUi({ runtimeStream: true });
    const authority = { agentId: "a_integrator", sessionId: "s_integrator" };
    render(<AgentBrief ui={ui} name="integrator" authority={authority} gatewayUrl="http://nexus" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
    const watchId = (invoke.mock.calls.find(([verb]) => verb === "runtime_watch")! as unknown as [string, { watchId: string }])[1].watchId;
    const row = structuredClone(telemetryFixture);
    row.agentId = "a_integrator";
    row.runtimeId = "s_integrator";
    Object.assign(row.modelReport, {
      responseReported: {
        status: "observed",
        capability: "supported",
        observation: { modelId: "m/a", source: "acp", observedAt: 45 },
      },
    });
    const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_integrator", connectionGeneration: 1, subscriptionId: "model-watch" };
    act(() => {
      emit("runtime-snapshot", { ...common, kind: "connecting" });
      emit("runtime-snapshot", {
        ...common,
        kind: "frame",
        frame: { t: "runtime.snapshot", subscriptionId: "model-watch", agentId: "a_integrator", sequence: 1, runtimes: [row] },
      });
    });

    const binding = { gateway: "http://nexus", agentId: "a_integrator", sessionId: "s_integrator" };
    const acpPayload = structuredClone(acpCatalogFixture);
    acpPayload.binding = { agentId: "a_integrator", runtimeId: "s_integrator", sessionId: "s_integrator" };
    act(() => {
      ui.sessionModels.replaceCatalog(binding, acpPayload);
    });

    // A-163: model and effort live in the composer, not the Brief hero.
    expect(screen.queryByText("A · response · Low")).toBeNull();

    const choice = ui.sessionModels.getSnapshot(binding).acpCatalog!.choices[1]!;
    let reqId = 0;
    act(() => {
      reqId = ui.sessionModels.beginNativeSwitch(binding, choice)!.id;
    });
    expect(screen.queryByText(/Switching to B|Model switch|Switches after|Waiting for agent status/i)).toBeNull();
    tab("Session");
    expect(screen.queryByText(/Model switch|Switching to B/)).toBeNull();

    act(() => {
      ui.sessionModels.settleNativeSwitch(binding, reqId, "rejected");
    });

    // The reported effort, never the rejected request, shows in Configuration.
    expect(kvValue("Reasoning effort", "nexus-agent-brief-configuration")).toBe("Low");
    expect(within(screen.getByTestId("nexus-agent-brief-hero")).queryByText("Low")).toBeNull();
    expect(screen.queryByText(/Switch rejected|Model switch/i)).toBeNull();
    expect(ui.sessionModels.getSnapshot(binding).nativeSwitch?.status).toBe("rejected");
    ui.dispose();
  });

  it("projects live compaction, waiting count, queue count, and waiting requests and fails closed on disconnect", async () => {
    const { ui, invoke, emit } = await fakeUi({ runtimeStream: true, hookStream: true });
    const authority = { agentId: "a_integrator", sessionId: "s_integrator" };
    const laneKey = ui.sessionLaneKey("integrator", authority);
    render(<AgentBrief ui={ui} name="integrator" authority={authority} gatewayUrl="http://nexus" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
    const watchId = (invoke.mock.calls.find(([verb]) => verb === "runtime_watch")! as unknown as [string, { watchId: string }])[1].watchId;
    const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_integrator", connectionGeneration: 1, subscriptionId: "live-watch" };
    const row = structuredClone(telemetryFixture);
    row.agentId = "a_integrator";
    row.runtimeId = "s_integrator";

    act(() => {
      emit("runtime-snapshot", { ...common, kind: "connecting" });
      emit("runtime-snapshot", {
        ...common,
        kind: "frame",
        frame: { t: "runtime.snapshot", subscriptionId: "live-watch", agentId: "a_integrator", sequence: 1, runtimes: [row] },
      });
    });
    expect(await screen.findByRole("meter", { name: "Context used · native" })).toBeTruthy();

    await waitFor(() => expect(invoke).toHaveBeenCalledWith("hook_requests_watch", expect.anything(), { read: true }));
    const hookWatchId = (invoke.mock.calls as unknown as [string, { watchId?: string }][]).find(
      ([verb]) => verb === "hook_requests_watch",
    )?.[1]?.watchId;

    act(() => {
      ui.sessionStream.bindRuntimeSession(laneKey, "s_integrator");
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "queue_snapshot",
        queueRevision: 1,
        queueSequence: 1,
        commands: [
          { commandId: "q-1", clientMessageId: "c-1", sessionId: "s_integrator", text: "hello", state: "queued", createdAt: 10, revision: 1, sequence: 1 },
        ],
      });
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "cmp-1", phase: "started", source: "claude", trigger: "auto" },
      });
      emit("hook-requests", {
        gatewayUrl: "http://nexus",
        agentId: "a_integrator",
        sessionId: "s_integrator",
        watchId: hookWatchId,
        kind: "frame",
        frame: {
          t: "acp.requests.snapshot",
          agentId: "a_integrator",
          sessionId: "s_integrator",
          runtimeId: "s_integrator",
          streamIncarnation: "inc-1",
          seq: 0,
          items: [
            {
              requestId: "req-1",
              harness: "claude",
              agentId: "a_integrator",
              sessionId: "s_integrator",
              runtimeId: "s_integrator",
              createdAtMs: 1000,
              method: "session/request_permission",
              params: {
                sessionId: "s_integrator",
                toolCall: { toolCallId: "tc-1", title: "Run shell" },
                options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
              },
            },
          ],
        },
      });
    });

    expect(await screen.findByText("Compacting context · auto · 1 message waiting")).toBeTruthy();

    tab("Session");
    expect(kvValue("Queue", "nexus-agent-brief-status")).toBe("1 held");
    expect(kvValue("Compaction", "nexus-agent-brief-status")).toBe("Compacting context · auto");
    expect(kvValue("Waiting on you", "nexus-agent-brief-status")).toBe("1 pending request");

    // End compaction -> waiting request takes priority in Drill down live activity
    act(() => {
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "completed",
        compaction: { operationId: "cmp-1", phase: "ended", source: "claude", trigger: "auto" },
      });
    });
    tab("Overview");
    expect(await screen.findByText("1 request waiting on you")).toBeTruthy();

    // Disconnect clears live context meter & live lane activity fail-closed
    act(() => {
      emit("runtime-snapshot", { ...common, kind: "disconnected" });
    });
    expect(screen.queryByRole("meter", { name: "Context used · native" })).toBeNull();
    expect(screen.queryByText("1 request waiting on you")).toBeNull();
    expect(pill().textContent).toBe("Disconnected");
    tab("Session");
    expect(kvValue("Connection", "nexus-agent-brief-status")).toBe("Disconnected");
    expect(kvValue("Live turn", "nexus-agent-brief-status")).toBe("Unknown while disconnected");
    ui.dispose();
  });

  it.each(["stopped", "readyAbsent", "awaitingSnapshot", "offline", "unavailable", "disconnected"] as const)(
    "vetoes cached live facts on %s and keeps the old compaction hidden until a fresh start",
    async (scenario) => {
      const { ui, invoke, emit } = await fakeUi({ runtimeStream: true, hookStream: true });
      const authority = { agentId: "a_integrator", sessionId: "s_integrator" };
      const laneKey = ui.sessionLaneKey("integrator", authority);
      const rendered = render(
        <AgentBrief ui={ui} name="integrator" authority={authority} gatewayUrl="http://nexus" />,
      );
      await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
      const watchId = (invoke.mock.calls.find(([verb]) => verb === "runtime_watch")! as unknown as [
        string,
        { watchId: string },
      ])[1].watchId;
      await waitFor(() =>
        expect(invoke).toHaveBeenCalledWith("hook_requests_watch", expect.anything(), { read: true }),
      );
      const hookWatchId = (invoke.mock.calls as unknown as [string, { watchId?: string }][]).find(
        ([verb]) => verb === "hook_requests_watch",
      )?.[1]?.watchId;

      const common = {
        watchId,
        gatewayUrl: "http://nexus",
        agentId: "a_integrator",
        connectionGeneration: 1,
        subscriptionId: "r1-watch",
      };
      const liveRow = structuredClone(telemetryFixture);
      liveRow.agentId = "a_integrator";
      liveRow.runtimeId = "s_integrator";

      // Seed live lane with active compaction, active turn, queued command, and pending hook request
      act(() => {
        emit("runtime-snapshot", { ...common, kind: "connecting" });
        emit("runtime-snapshot", {
          ...common,
          kind: "frame",
          frame: {
            t: "runtime.snapshot",
            subscriptionId: "r1-watch",
            agentId: "a_integrator",
            sequence: 1,
            runtimes: [liveRow],
          },
        });
        ui.sessionStream.bindRuntimeSession(laneKey, "s_integrator");
        ui.sessionStream.apply({
          session: laneKey,
          runtimeSessionId: "s_integrator",
          op: "queue_snapshot",
          queueRevision: 1,
          queueSequence: 1,
          commands: [
            {
              commandId: "q-1",
              clientMessageId: "c-1",
              sessionId: "s_integrator",
              text: "hello",
              state: "queued",
              createdAt: 10,
              revision: 1,
              sequence: 1,
            },
          ],
        });
        ui.sessionStream.apply({
          session: laneKey,
          runtimeSessionId: "s_integrator",
          op: "compaction_state",
          state: "active",
          compaction: {
            operationId: "cmp-1",
            phase: "started",
            source: "claude",
            trigger: "auto",
          },
        });
        ui.sessionStream.apply({
          session: laneKey,
          runtimeSessionId: "s_integrator",
          op: "turn_active",
          turnActive: true,
        });
        emit("hook-requests", {
          gatewayUrl: "http://nexus",
          agentId: "a_integrator",
          sessionId: "s_integrator",
          watchId: hookWatchId,
          kind: "frame",
          frame: {
            t: "acp.requests.snapshot",
            agentId: "a_integrator",
            sessionId: "s_integrator",
            runtimeId: "s_integrator",
            streamIncarnation: "inc-1",
            seq: 0,
            items: [
              {
                requestId: "req-1",
                harness: "claude",
                agentId: "a_integrator",
                sessionId: "s_integrator",
                runtimeId: "s_integrator",
                createdAtMs: 1000,
                method: "session/request_permission",
                params: {
                  sessionId: "s_integrator",
                  toolCall: { toolCallId: "tc-1", title: "Run shell" },
                  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
                },
              },
            ],
          },
        });
      });

      expect(await screen.findByText("Compacting context · auto · 1 message waiting")).toBeTruthy();
      expect(pill().dataset.state).toBe("working");

      let restoreStore: (() => void) | undefined;
      if (scenario === "offline") {
        const snap = ui.store.getSnapshot();
        const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue({
          ...snap,
          members: snap.members.map((m) => ({ ...m, presence: "offline" })),
        });
        restoreStore = () => spy.mockRestore();
        rendered.rerender(
          <AgentBrief ui={ui} name="integrator" authority={authority} gatewayUrl="http://nexus" />,
        );
      } else {
        act(() => {
          if (scenario === "stopped") {
            emit("runtime-snapshot", {
              ...common,
              kind: "frame",
              frame: {
                t: "runtime.snapshot",
                subscriptionId: "r1-watch",
                agentId: "a_integrator",
                sequence: 2,
                runtimes: [{ ...liveRow, active: false, presence: "offline", stoppedAt: 2 }],
              },
            });
          } else if (scenario === "readyAbsent") {
            emit("runtime-snapshot", {
              ...common,
              kind: "frame",
              frame: {
                t: "runtime.snapshot",
                subscriptionId: "r1-watch",
                agentId: "a_integrator",
                sequence: 2,
                runtimes: [],
              },
            });
          } else if (scenario === "unavailable") {
            emit("runtime-snapshot", {
              ...common,
              kind: "frame",
              frame: {
                t: "runtime.unavailable",
                subscriptionId: "r1-watch",
                agentId: "a_integrator",
                sequence: 2,
                reason: "unavailable",
              },
            });
          } else {
            emit("runtime-snapshot", { ...common, kind: "disconnected" });
            if (scenario === "awaitingSnapshot") {
              emit("runtime-snapshot", {
                ...common,
                connectionGeneration: 2,
                subscriptionId: "r1-watch-2",
                kind: "connecting",
              });
            }
          }
        });
      }

      try {
        expect(pill().dataset.state).not.toBe("working");
        expect(screen.queryByText("Compacting context · auto · 1 message waiting")).toBeNull();
        expect(screen.queryByRole("meter", { name: "Context used · native" })).toBeNull();

        tab("Session");
        expect(screen.queryByText("Compacting context · auto")).toBeNull();
        expect(screen.queryByText("1 held")).toBeNull();
        expect(screen.queryByText("1 queued")).toBeNull();
        expect(screen.queryByText("1 pending request")).toBeNull();
        expect(kvValue("Live turn", "nexus-agent-brief-status")).not.toBe("Working");

        // Recover the live watch without injecting any replacement compaction.
        if (restoreStore) {
          restoreStore();
          restoreStore = undefined;
          rendered.rerender(
            <AgentBrief ui={ui} name="integrator" authority={authority} gatewayUrl="http://nexus" />,
          );
        } else {
          const recoveredWatch = scenario === "awaitingSnapshot" || scenario === "disconnected"
            ? { ...common, connectionGeneration: 2, subscriptionId: "r1-watch-2" }
            : common;
          act(() => {
            if (scenario === "disconnected") {
              emit("runtime-snapshot", { ...recoveredWatch, kind: "connecting" });
            }
            emit("runtime-snapshot", {
              ...recoveredWatch,
              kind: "frame",
              frame: {
                t: "runtime.snapshot",
                subscriptionId: recoveredWatch.subscriptionId,
                agentId: "a_integrator",
                sequence: 3,
                runtimes: [{
                  ...liveRow,
                  modelReport: { ...liveRow.modelReport, reportRevision: liveRow.modelReport.reportRevision + 1 },
                }],
              },
            });
          });
        }

        expect(screen.queryByText("Compacting context · auto")).toBeNull();
        expect(screen.queryByText("1 held")).toBeNull();
        expect(screen.getByText("1 queued")).toBeTruthy();
        expect(screen.getByText("1 pending request")).toBeTruthy();

        act(() => {
          ui.sessionStream.apply({
            session: laneKey,
            runtimeSessionId: "s_integrator",
            op: "compaction_state",
            state: "active",
            compaction: {
              operationId: "cmp-recovered",
              phase: "started",
              source: "claude",
              trigger: "manual",
            },
          });
        });
        expect(await screen.findByText("Compacting context · manual")).toBeTruthy();
        expect(screen.getByText("1 held")).toBeTruthy();
        expect(pill().dataset.state).toBe("working");
      } finally {
        restoreStore?.();
        rendered.unmount();
        ui.dispose();
      }
    },
  );

  it("projects remote brief live presence and lastSeen from fleetRuntime without hitting local runtime endpoints", async () => {
    const now = Date.now();
    const { ui, invoke } = await fakeUi({ runtimeStream: true });
    const snapshot = ui.store.getSnapshot();
    const remoteMember = {
      agentId: "a_announcer",
      identity: "nexus-identity-announcer",
      name: "Announcer@other-computer",
      sessionId: "s_announcer",
      agent: "claude",
      role: "builder",
      presence: "offline",
      currentWork: null,
      remote: true,
      node: "other-computer",
      remoteName: "Announcer",
    };
    const remoteFleetRuntime: NexusRuntime = {
      agentId: "a_announcer",
      runtimeId: "s_announcer",
      active: true,
      presence: "online",
      harness: "claude",
      transport: "pty",
      capabilities: ["prompt", "observe", "attach"],
      cwd: "C:\\work\\lens",
      startedAt: now - 120_000,
      lastHeartbeat: now - 30_000,
      remote: true,
      node: "other-computer",
    };
    const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue({
      ...snapshot,
      members: [remoteMember],
      runtimes: [remoteFleetRuntime],
    });
    invoke.mockClear();
    const rendered = render(
      <AgentBrief
        ui={ui}
        name="Announcer@other-computer"
        authority={{ agentId: "a_announcer", sessionId: "s_announcer", node: "other-computer" }}
        gatewayUrl="http://nexus"
      />,
    );
    try {
      await act(async () => {});
      expect(
        invoke.mock.calls.some(([verb]) => verb === "runtime_watch" || verb === "agent_runtimes"),
      ).toBe(false);
      expect(pill().textContent).toBe("Quiet");
      expect(pill().dataset.state).toBe("idle");

      tab("Session");
      expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
      expect(kvValue("Interface", "nexus-agent-brief-runtime")).toBe("Headed · other-computer");
      expect(kvValue("Working folder", "nexus-agent-brief-runtime")).toBe("C:\\work\\lens");
      expect(kvValue("Heartbeat", "nexus-agent-brief-runtime")).not.toBeNull();
      expect(kvValue("Supervision", "nexus-agent-brief-status")).toBe("Running");
    } finally {
      spy.mockRestore();
      rendered.unmount();
      ui.dispose();
    }
  });

  it("fences Brief Compact when Composer hits uncertain, keeps Brief button fenced on uncertain and across reconnect, until correlated terminal", async () => {
    const { ui, invoke } = await fakeUi({ hookStream: true });
    let compactCalls = 0;
    let allocatedCid = "";
    const baseInvoke = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (verb: string, args?: unknown) => {
      if (verb === "compact") {
        compactCalls += 1;
        allocatedCid = String((args as { clientCommandId?: string })?.clientCommandId ?? "");
        return { ok: true, status: "pending", clientCommandId: allocatedCid, timeoutMs: 125000 };
      }
      if (verb === "compact_status") {
        return {
          ok: false,
          status: "uncertain",
          clientCommandId: String((args as { clientCommandId?: string })?.clientCommandId ?? ""),
          error: "command intent timed out after 120000ms",
        };
      }
      return baseInvoke(verb as never);
    });

    const rendered = render(<AgentBrief ui={ui} name="integrator" />);
    try {
      tab("Usage");
      const compactBtn = await screen.findByRole("button", { name: "Compact context" });
      expect((compactBtn as HTMLButtonElement).disabled).toBe(false);

      // 1. Composer goes uncertain -> Brief button immediately fences (never allows fresh ID!).
      const authority = { agentId: "a_integrator", sessionId: "s_integrator", gatewayUrl: "http://nexus" };
      const outcome = await ui.runComposerCompact("integrator", authority, {}, "full", {
        text: "/compact",
        draftKey: 1,
        draftRevision: 1,
      });
      expect(outcome?.kind).toBe("uncertain");
      const unconfirmedBtn = await screen.findByRole("button", { name: "Compact unconfirmed" });
      expect((unconfirmedBtn as HTMLButtonElement).disabled).toBe(true);
      expect(unconfirmedBtn.getAttribute("data-compact-state")).toBe("uncertain");
      fireEvent.click(unconfirmedBtn);
      expect(compactCalls).toBe(1);

      // 2. Correlated terminal releases the fence on Brief; Brief's own uncertain compact also stays fenced!
      const laneKey = ui.sessionLaneKey("integrator", authority);
      act(() => {
        ui.sessionStream.apply({
          session: laneKey,
          runtimeSessionId: "s_integrator",
          op: "queue_snapshot",
          seq: 0,
          revision: 0,
          commands: [],
        });
        ui.sessionStream.apply({
          session: laneKey,
          runtimeSessionId: "s_integrator",
          op: "command_receipt",
          sessionId: "s_integrator",
          commandId: "cmd_brief_release",
          clientId: allocatedCid,
          commandKind: "harness.compact",
          callerId: "s_human",
          callerKind: "human",
          callerName: "Operator",
          callerSessionId: "s_human",
          state: "completed",
          revision: 2,
          seq: 2,
        });
      });
      const restoredBtn = await screen.findByRole("button", { name: "Compact context" });
      expect((restoredBtn as HTMLButtonElement).disabled).toBe(false);

      // 3. Click Brief's own Compact button -> hits uncertain -> stays disabled (never returns to idle!)
      //    and fences Composer too!
      fireEvent.click(restoredBtn);
      fireEvent.click(within(rtlScreen.getByRole("dialog")).getByRole("button", { name: "Compact" }));
      const briefUnconfirmed = await screen.findByRole("button", { name: "Compact unconfirmed" });
      expect((briefUnconfirmed as HTMLButtonElement).disabled).toBe(true);
      expect(compactCalls).toBe(2);
      expect(
        ui.runComposerCompact("integrator", authority, {}, "full", {
          text: "/compact",
          draftKey: 1,
          draftRevision: 2,
        }),
      ).toBeNull();
    } finally {
      rendered.unmount();
      ui.dispose();
    }
  });

  describe("agent-brief-v7", () => {
    it("restores real recent DM previews: the last two, oldest first", async () => {
      const dm = { entries: [
        { messageId: "m1", from: "integrator", when: 1_000, body: "First" },
        { messageId: "m2", from: "principal", when: 2_000, body: "Second" },
        { messageId: "m4", from: "integrator", when: 4_000, body: "Newest" },
        { messageId: "m3", from: "principal", when: 3_000, body: "Third" },
        { messageId: "m3", from: "principal", when: 3_000, body: "Third" },
      ] };
      const { ui, invoke } = await fakeUi({ dm });
      render(<AgentBrief ui={ui} name="integrator" />);
      const panel = await screen.findByTestId("nexus-agent-brief-dm");
      await waitFor(() => expect(within(panel).getByText("Newest")).toBeTruthy());
      expect(invoke).toHaveBeenCalledWith("dm_history", { name: "integrator", limit: 6, expectedGatewayUrl: "http://nexus" }, { read: true });
      const bodies = [...panel.querySelectorAll(".nx-ab-msg p")].map((p) => p.textContent);
      expect(bodies).toEqual(["Third", "Newest"]);
      // The placeholder is gone.
      expect(screen.queryByText(/Message previews are not available yet/)).toBeNull();
      ui.dispose();
    });

    it("draws a comment on the Action Board as one quiet line, never its text or its JSON", async () => {
      const relay = JSON.stringify({ type: "message-thread", source: "action-board", payload: {
        id: "D-118/TH-617", type: "decision", seq: 2, content: "Ship **Postgres**",
        history: "python3 -I /opt/lens_thread.py --home /data/lens history D-118/TH-617" } });
      const dm = { entries: [
        { messageId: "m1", from: "Principal One", when: 1_000, body: relay },
        { messageId: "m2", from: "integrator", when: 2_000, body: '{"type":"message-thread","source":"other"}' },
      ] };
      const { ui } = await fakeUi({ dm });
      render(<AgentBrief ui={ui} name="integrator" />);
      const panel = await screen.findByTestId("nexus-agent-brief-dm");
      // The board passed it on: only the ordinary message has its sender's face.
      await waitFor(() => expect(panel.querySelectorAll(".nx-ab-msgav")).toHaveLength(1));
      expect((await within(panel).findByTestId("commented-line")).textContent).toBe("Principal One commented on D-118");
      expect(panel.textContent).not.toMatch(/Postgres|payload|python3|lens_thread|history/);
      // Another source's JSON stays as written.
      expect([...panel.querySelectorAll(".nx-ab-msg > div > p:not(.nx-commented)")].map((p) => p.textContent))
        .toEqual(['{"type":"message-thread","source":"other"}']);
      ui.dispose();
    });

    it("retargeting the brief A → B drops A's tab, filters and DM previews", async () => {
      const dm = { entries: [{ messageId: "m1", from: "integrator", when: 1_000, body: "Integrator only" }] };
      const { ui } = await fakeUi({ dm, sessionArtifacts: { session_id: "integrator", total: 1, groups: [{ id: "latest", label: "LATEST", turn: null,
        artifacts: [{ id: "a1", name: "proof.md", path: "/tmp/proof.md", kind: "md", turn: null, created_at_ms: 1 }] }] } });
      const view = render(<AgentBrief ui={ui} name="integrator" />);
      expect(await screen.findByText("Integrator only")).toBeTruthy();
      tab("Artifacts");
      fireEvent.change(screen.getByPlaceholderText(/Filter artifacts/), { target: { value: "zzz" } });
      expect(screen.getByTestId("nexus-agent-brief").getAttribute("data-tab")).toBe("artifacts");
      view.rerender(<AgentBrief ui={ui} name="caretaker" />);
      const brief = screen.getByTestId("nexus-agent-brief");
      expect(brief.getAttribute("data-tab")).toBe("overview");
      expect(screen.getByRole("heading", { name: "caretaker" })).toBeTruthy();
      expect(screen.queryByText("Integrator only")).toBeNull();
      tab("Artifacts");
      expect((screen.getByPlaceholderText(/Filter artifacts/) as HTMLInputElement).value).toBe("");
      ui.dispose();
    });

    it("keeps a sparse session compact with honest empty states", async () => {
      const { ui } = await fakeUi({ dm: { entries: [] } });
      render(<AgentBrief ui={ui} name="integrator" />);
      expect(await screen.findByText("No direct messages with integrator yet.")).toBeTruthy();
      expect(screen.getByText("No artifacts in this session yet.")).toBeTruthy();
      // One summary only: identity and status appear once.
      expect(screen.getAllByRole("heading", { name: "integrator" })).toHaveLength(1);
      expect(screen.getAllByTestId("nexus-agent-brief-status-pill")).toHaveLength(1);
      expect(screen.queryByText("Session details")).toBeNull();
      ui.dispose();
    });

    it("says when DM previews cannot be read instead of inventing them", async () => {
      const { ui } = await fakeUi({ dm: new Error("dm_history refused") });
      render(<AgentBrief ui={ui} name="integrator" />);
      expect(await screen.findByText("Recent messages are not available here yet.")).toBeTruthy();
      ui.dispose();
    });

    it("distinguishes an idle turn from operator-stopped supervision and from the heartbeat", async () => {
      const { ui, invoke, emit } = await fakeUi({ runtimeStream: true });
      const rendered = render(<AgentBrief ui={ui} name="integrator" />);
      await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
      const watchId = (invoke.mock.calls.find(([verb]) => verb === "runtime_watch")! as unknown as [string, { watchId: string }])[1].watchId;
      const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_integrator", connectionGeneration: 1, subscriptionId: "states" };
      const row = { ...structuredClone(telemetryFixture), agentId: "a_integrator", runtimeId: "s_integrator", lastHeartbeat: Date.now() - 90_000 };
      act(() => {
        emit("runtime-snapshot", { ...common, kind: "connecting" });
        emit("runtime-snapshot", { ...common, kind: "frame", frame: { t: "runtime.snapshot", subscriptionId: "states", agentId: "a_integrator", sequence: 1, runtimes: [row] } });
      });
      await waitFor(() => expect(pill().textContent).toBe("Quiet"));
      tab("Session");
      expect(kvValue("Live turn", "nexus-agent-brief-status")).toBe("Quiet");
      expect(kvValue("Supervision", "nexus-agent-brief-status")).toBe("Running");
      expect(kvValue("Heartbeat", "nexus-agent-brief-runtime")).toMatch(/min/);
      expect(screen.queryByTestId("nexus-agent-brief-stale")).toBeNull();

      act(() => emit("runtime-snapshot", { ...common, kind: "frame", frame: { t: "runtime.snapshot", subscriptionId: "states", agentId: "a_integrator", sequence: 2,
        runtimes: [{ ...row, active: false, presence: "offline", stoppedAt: Date.now(), supervisionReport: { reason: "operator_stop" } }] } }));
      await waitFor(() => expect(pill().textContent).toBe("Stopped"));
      expect(kvValue("Supervision", "nexus-agent-brief-status")).toBe("Stopped by operator");
      expect(kvValue("Live turn", "nexus-agent-brief-status")).toBe("Not running");
      // The heartbeat stays its own reading: the last one, not a live claim.
      expect(kvValue("Heartbeat", "nexus-agent-brief-runtime")).toMatch(/min/);
      tab("Overview");
      expect(within(screen.getByTestId("nexus-agent-brief-live")).getByText(/Supervision stopped by operator · Last heartbeat/)).toBeTruthy();
      expect(screen.getByTestId("nexus-agent-brief-stale")).toBeTruthy();
      rendered.unmount();
      ui.dispose();
    });

    it("keeps agent-wide Stop and Evict off a session-pinned brief and on an unpinned one", async () => {
      const { ui, invoke } = await fakeUi();
      const pinned = render(<AgentBrief ui={ui} name="integrator" authority={{ agentId: "a_integrator", sessionId: "s_integrator" }} gatewayUrl="http://nexus" />);
      await screen.findByTestId("nexus-agent-brief");
      tab("Session");
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Evict" })).toBeNull();
      expect(screen.getByTestId("nexus-agent-brief-pinned")).toBeTruthy();
      pinned.unmount();
      render(<AgentBrief ui={ui} name="integrator" />);
      await screen.findByTestId("nexus-agent-brief");
      tab("Session");
      expect(screen.queryByTestId("nexus-agent-brief-pinned")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      await waitFor(() => expect(invoke).toHaveBeenCalledWith("kill_agent", { name: "a_integrator" }));
      ui.dispose();
    });

    it("keeps the existing destinations: Message, Profile and Memory", async () => {
      const { ui, nav } = await fakeUi();
      const open = vi.spyOn(ui, "openConversation").mockImplementation(() => undefined as never);
      render(<AgentBrief ui={ui} name="integrator" />);
      await screen.findByTestId("nexus-agent-brief");
      fireEvent.click(screen.getByRole("button", { name: "Message" }));
      expect(open).toHaveBeenCalledWith("session", "integrator", expect.objectContaining({ agentId: "a_integrator", sessionId: "s_integrator" }), expect.anything());
      fireEvent.click(screen.getByRole("button", { name: "Profile" }));
      expect(nav.openSurface).toHaveBeenCalledWith("nexus", expect.objectContaining({ view: "profile", agentId: "a_integrator" }), { title: "Nexus" });
      fireEvent.click(screen.getByRole("button", { name: "Memory" }));
      expect(nav.openSurface).toHaveBeenCalledWith("nexus", expect.objectContaining({ view: "agent-memory", agentId: "a_integrator" }), { title: "Nexus" });
      ui.dispose();
    });
  });
});

async function fakeUi(
  options: {
    runtime?: Partial<NexusRuntime>;
    sessionArtifacts?: unknown;
    artifactResponses?: Array<unknown | Error>;
    presence?: string;
    runtimeStream?: boolean;
    hookStream?: boolean;
    /** dm_history reply: entries, or an Error to refuse the read. */
    dm?: unknown;
  } = {},
) {
  let killed = false;
  const invoke = vi.fn(async (verb: string, _args?: unknown, _opts?: unknown) => {
    if (verb === "dm_history" && options.dm !== undefined) {
      if (options.dm instanceof Error) throw options.dm;
      return options.dm;
    }
    if (verb === "status") {
      return {
        configured: true,
        connected: true,
        ...(options.hookStream ? { writeAuthenticated: true } : {}),
        gatewayUrl: "http://nexus",
      };
    }
    if (verb === "threads") {
      return {
        threads: [
          { name: "core-leads", members: ["integrator", "caretaker"], lastAt: null },
        ],
      };
    }
    if (verb === "members") {
      return {
        members: [
          {
            agentId: "a_integrator",
            identity: "nexus-identity-integrator",
            name: "integrator",
            sessionId: "s_integrator",
            agent: "claude",
            role: "verifier",
            project: "metadata-project",
            presence: killed ? "offline" : (options.presence ?? "online"),
            currentWork: killed ? null : "deploying",
          },
        ],
      };
    }
    if (verb === "agent_runtimes") {
      if (killed) return { runtimes: [] };
      return {
        runtimes: [
          {
            name: "integrator",
            transport: "pty",
            presence: "online",
            harness: "claude",
            cwd: "/srv/run/Projects/egregore-lens-wt-p17",
            capabilities: ["shell", "fs.read"],
            startedAt: Date.now() - 120_000,
            lastHeartbeat: Date.now() - 30_000,
            ...options.runtime,
          },
        ],
      };
    }
    if (verb === "session_artifacts") {
      const response = options.artifactResponses?.shift();
      if (response instanceof Error) throw response;
      if (response !== undefined) return response;
      return (
        options.sessionArtifacts ?? { session_id: "integrator", total: 0, groups: [] }
      );
    }
    if (verb === "compact") return { ok: true };
    if (options.runtimeStream && (verb === "runtime_watch" || verb === "runtime_unwatch")) return { ok: true };
    if (options.hookStream && (verb === "hook_requests_watch" || verb === "hook_requests_unwatch")) return { ok: true };
    if (verb === "kill_agent" || verb === "evict_agent") {
      return { ok: true };
    }
    throw new Error(`unexpected verb ${verb}`);
  });
  const nav = { openSurface: vi.fn() };
  const terminalOpen = vi.fn();
  const kv = new Map<string, unknown>();
  const eventHandlers = new Map<string, Set<(event: unknown) => void>>();
  const ctx = {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    surfaces: { bind: vi.fn() },
    rail: { bind: vi.fn() },
    commands: { bind: vi.fn() },
    nav,
    backend: { invoke },
    storage: {
      has: (key: string) => kv.has(key),
      get: <T,>(key: string, fallback?: T): T | undefined =>
        kv.has(key) ? (kv.get(key) as T) : fallback,
      set: async (key: string, value: unknown) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
      keys: () => [...kv.keys()],
      clear: async () => kv.clear(),
    },
    events: {
      on: (stream: string, handler: (event: unknown) => void) => {
        const handlers = eventHandlers.get(stream) ?? new Set();
        handlers.add(handler);
        eventHandlers.set(stream, handlers);
        const stop = () => { handlers.delete(handler); };
        return (options.runtimeStream && stream === "runtime-snapshot") || (options.hookStream && stream === "hook-requests")
          ? Object.assign(stop, { ready: Promise.resolve() })
          : stop;
      },
    },
    terminal: { open: terminalOpen },
    fail: vi.fn(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  await ui.store.refresh();
  return {
    ui,
    invoke,
    nav,
    terminalOpen,
    emit: (stream: string, event: unknown) => {
      for (const handler of eventHandlers.get(stream) ?? []) handler(event);
    },
    setKilled: () => {
      killed = true;
    },
  };
}
