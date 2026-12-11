// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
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
    render(<AgentBrief ui={ui} name="harbor" />);
    await waitFor(() => expect(ui.ctx.fail).toHaveBeenCalledWith(
      "nexus.session_artifacts(harbor)", expect.objectContaining({ message: expect.stringContaining("Artifact groups unavailable") }),
    ));
    expect(invoke).toHaveBeenCalledWith("session_artifacts", { name: "harbor", limit: 200 }, { read: true });
    expect(on.mock.calls.some(([stream]) => (stream as string) === "pact")).toBe(false);
    ui.dispose();
  });
  // T-910 story 2: one conversation wherever it sits (the "side" role retired).
  it("keeps the embedded brief on its captured Gateway", async () => {
    const { ui } = await fakeUi();
    Object.assign(ui.ctx, { chatPlane: { buildConversation: vi.fn(() => ({})) } });
    const View = makeConversation(ui);
    const props: SurfaceRenderProps = { active: false, updateParams: vi.fn(), params: { mode: "session", target: "harbor", view: "brief", agentId: "a_harbor", sessionId: "s_harbor", gatewayUrl: "http://nexus" } };
    const view = render(<View {...props} />);
    expect(screen.getByText("online")).toBeTruthy();
    const snapshot = ui.store.getSnapshot();
    const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue({ ...snapshot, status: { ...snapshot.status!, gatewayUrl: "http://other" } });
    view.rerender(<View {...props} />);
    expect(screen.queryByText("online")).toBeNull();
    view.unmount(); spy.mockRestore(); ui.dispose();
  });
  it.each(["gateway", "member"] as const)("blocks exact lifecycle after captured %s changes", async (change) => {
    const { ui, invoke } = await fakeUi();
    render(<AgentBrief ui={ui} name="harbor" />);
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    const snapshot = ui.store.getSnapshot();
    const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue(change === "gateway"
      ? { ...snapshot, status: { ...snapshot.status!, gatewayUrl: "http://other" } }
      : { ...snapshot, members: [{ ...snapshot.members[0]!, agentId: "a_other", sessionId: "s_other" }] });
    fireEvent.click(screen.getByRole("button", { name: "Kill" }));
    fireEvent.click(screen.getByRole("button", { name: "Evict" }));
    await act(async () => {});
    expect(invoke.mock.calls.filter(([verb]) => verb === "kill_agent" || verb === "evict_agent")).toEqual([]);
    spy.mockRestore();

    // Pinned brief omits agent-wide Kill/Evict buttons and refuses handler dispatch.
    cleanup();
    const authority = { agentId: "a_harbor", sessionId: "s_harbor" };
    render(<AgentBrief ui={ui} name="harbor" authority={authority} gatewayUrl="http://nexus" />);
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(screen.queryByRole("button", { name: "Kill" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Evict" })).toBeNull();
    await dispatchAgentBriefLifecycle({
      ui,
      name: "harbor",
      verb: "kill_agent",
      authority,
      member: snapshot.members[0] ?? null,
      capturedGateway: "http://nexus",
      gatewayUrl: "http://nexus",
    });
    await dispatchAgentBriefLifecycle({
      ui,
      name: "harbor",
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
    const legacy = render(<AgentBrief ui={ui} name="harbor" />);
    expect(await screen.findByText("other-agent.md")).toBeTruthy();
    legacy.unmount(); invoke.mockClear();
    render(<AgentBrief ui={ui} name="harbor" authority={{ agentId: "a_harbor", sessionId: "s_harbor" }} gatewayUrl="http://nexus" />);
    await act(async () => {});
    expect(screen.queryByText("other-agent.md")).toBeNull();
    expect(invoke.mock.calls.filter(([verb]) => verb === "session_artifacts")).toEqual([]);
    ui.dispose();
  });
  it("reads live artifacts from only the exact lane and clears them across gateways", async () => {
    const { ui } = await fakeUi();
    const authority = { agentId: "a_harbor", sessionId: "s_harbor" };
    const lane = ui.sessionLaneKey("harbor", authority);
    ui.sessionStream.apply({ session: lane, op: "upsert", row: { id: "input", role: "operator", text: "write", when: 1 } });
    ui.sessionStream.apply({ session: lane, op: "upsert", row: { id: "tool", role: "agent", text: "", when: 2,
      tool: { id: "tool", name: "write_file", args: '{"path":"/tmp/exact.md"}', result: "", status: "done" } } });
    const view = render(<AgentBrief ui={ui} name="harbor" authority={authority} gatewayUrl="http://nexus" />);
    expect(await screen.findByText("exact.md")).toBeTruthy();
    view.rerender(<AgentBrief ui={ui} name="harbor" authority={authority} gatewayUrl="http://other" />);
    expect(screen.queryByText("exact.md")).toBeNull();
    ui.dispose();
  });
  it("keeps an exact runtime across rename and old-name reuse", async () => {
    const { ui, invoke } = await fakeUi({ runtime: { agentId: "a_harbor", runtimeId: "s_harbor", harness: "opencode", model: "glm-5.2" } });
    const snapshot = ui.store.getSnapshot();
    const old = snapshot.members[0];
    const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue({ ...snapshot, members: [
      { ...old, name: "kestrel", agent: "opencode" },
      { ...old, name: "harbor", agentId: "a_other", sessionId: "s_other", presence: "offline" },
    ] });
    const view = render(<AgentBrief ui={ui} name="harbor" authority={{ agentId: "a_harbor", sessionId: "s_harbor" }} gatewayUrl="http://nexus" />);
    expect(await screen.findByText("kestrel")).toBeTruthy();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("agent_runtimes", { agentId: "a_harbor" }, { read: true }));
    // v23 A-163: model is owned by the composer, not duplicated in the Brief hero.
    expect(screen.queryByText("glm-5.2")).toBeNull();
    expect(screen.queryByText("offline")).toBeNull();
    view.unmount(); spy.mockRestore(); ui.dispose();
  });
  it("does not rebind an exact brief to a different Gateway", async () => {
    const { ui, invoke } = await fakeUi({ runtimeStream: true });
    const view = render(<AgentBrief ui={ui} name="harbor" authority={{ agentId: "a_harbor", sessionId: "s_harbor" }} gatewayUrl="http://other" />);
    await act(async () => {});
    expect(invoke.mock.calls.some(([verb]) => verb === "runtime_watch" || verb === "agent_runtimes")).toBe(false);
    view.unmount(); ui.dispose();
  });
  it.each(["disconnected", "unavailable", "empty", "gateway"] as const)("qualifies cached busy hero after %s instead of claiming live presence", async (transition) => {
    const { ui, invoke, emit } = await fakeUi({ runtimeStream: true, presence: "busy" });
    const rendered = render(<AgentBrief ui={ui} name="harbor" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
    const call = invoke.mock.calls.find(([verb]) => verb === "runtime_watch")!;
    const watchId = (call as unknown as [string, { watchId: string }])[1].watchId;
    const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_harbor", connectionGeneration: 1, subscriptionId: "hero" };
    const frame = { t: "runtime.snapshot", subscriptionId: "hero", agentId: "a_harbor", sequence: 1,
      runtimes: [{ ...structuredClone(telemetryFixture), agentId: "a_harbor", runtimeId: "s_harbor", presence: "busy" }] };
    act(() => {
      emit("runtime-snapshot", { ...common, kind: "connecting" });
      emit("runtime-snapshot", { ...common, kind: "frame", frame });
    });
    expect(await screen.findByText("busy")).toBeTruthy();
    let restore: (() => void) | undefined;
    if (transition === "gateway") {
      const snapshot = ui.store.getSnapshot();
      const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue({ ...snapshot, status: { ...snapshot.status!, connected: false } });
      restore = () => spy.mockRestore();
      rendered.rerender(<AgentBrief ui={ui} name="harbor" />);
    } else act(() => {
      if (transition === "disconnected") emit("runtime-snapshot", { ...common, kind: "disconnected" });
      else emit("runtime-snapshot", { ...common, kind: "frame", frame: transition === "empty"
        ? { ...frame, sequence: 2, runtimes: [] }
        : { t: "runtime.unavailable", subscriptionId: "hero", agentId: "a_harbor", sequence: 2, reason: "unavailable" } });
    });
    try {
      const label = transition === "empty" ? "runtime absent" : transition === "unavailable" ? "connection unavailable" : "disconnected";
      expect(screen.getByText(`${label} · last reported busy`)).toBeTruthy();
      expect(document.querySelector('.lens-brief-dot[data-state="running"]')).toBeNull();
      expect(document.querySelector('.lens-brief-dot[data-state="online"]')).toBeNull();
      expect(ui.store.getSnapshot().members.find(member => member.name === "harbor")?.presence).toBe("busy");
    } finally { restore?.(); rendered.unmount(); ui.dispose(); }
  });
  it.each(["needs_setup", "not_responding"])("renders a ready %s runtime distinctly from offline and preserves terminal access", async presence => {
    const { ui, invoke, emit, terminalOpen } = await fakeUi({
      runtimeStream: true,
      presence,
      runtime: { transport: "pty", capabilities: ["prompt", "observe", "attach"] },
    });
    const rendered = render(<AgentBrief ui={ui} name="harbor" />);
    try {
      await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
      const call = invoke.mock.calls.find(([verb]) => verb === "runtime_watch")!;
      const watchId = (call as unknown as [string, { watchId: string }])[1].watchId;
      const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_harbor", connectionGeneration: 1, subscriptionId: "hero" };
      const frame = { t: "runtime.snapshot", subscriptionId: "hero", agentId: "a_harbor", sequence: 1,
        runtimes: [{ ...structuredClone(telemetryFixture), agentId: "a_harbor", runtimeId: "s_harbor", presence,
          transport: "pty", capabilities: ["prompt", "observe", "attach"] }] };
      act(() => {
        emit("runtime-snapshot", { ...common, kind: "connecting" });
        emit("runtime-snapshot", { ...common, kind: "frame", frame });
      });
      expect(ui.store.getSnapshot().members.find(member => member.name === "harbor")?.presence).toBe(presence);
      expect(document.querySelector('.lens-brief-dot[data-state="offline"]')).toBeNull();
      expect(document.querySelector('.lens-brief-dot[data-state="warning"]')).toBeTruthy();
      expect(screen.getByText(presence === "needs_setup" ? /needs setup/i : /not responding/i)).toBeTruthy();
      expect(screen.queryByText(/^offline/i)).toBeNull();
      fireEvent.click(screen.getByRole("tab", { name: "Details" }));
      fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
      expect(terminalOpen).toHaveBeenCalledTimes(1);
    } finally { rendered.unmount(); ui.dispose(); }
  });
  it("seats the live runtime watch, invalidates availability and honors authoritative absence", async () => {
    const { ui, invoke, emit } = await fakeUi({ runtimeStream: true });
    const rendered = render(<AgentBrief ui={ui} name="harbor" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.objectContaining({ agentId: "a_harbor", gatewayUrl: "http://nexus" }), { read: true }));
    const call = invoke.mock.calls.find(([verb]) => verb === "runtime_watch")!;
    const watchId = (call as unknown as [string, { watchId: string }])[1].watchId;
    expect(screen.getAllByText("Awaiting snapshot")).toHaveLength(3);
    const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_harbor", connectionGeneration: 1, subscriptionId: "first" };
    const row = structuredClone(telemetryFixture);
    row.agentId = "a_harbor"; row.runtimeId = "s_harbor";
    row.modelReport.telemetry.usage.observation.totalTokens = 7;
    act(() => {
      emit("runtime-snapshot", { ...common, kind: "connecting" });
      emit("runtime-snapshot", { ...common, kind: "frame", frame: {
        t: "runtime.snapshot", subscriptionId: "first", agentId: "a_harbor", sequence: 1, runtimes: [row],
      } });
    });
    expect(await screen.findByTitle(/7 tokens · session cumulative/)).toBeTruthy();
    expect(screen.getAllByText("Connected")).toHaveLength(3);
    act(() => emit("runtime-snapshot", { ...common, kind: "frame", frame: {
      t: "runtime.unavailable", subscriptionId: "first", agentId: "a_harbor", sequence: 2, reason: "unavailable",
    } }));
    expect(screen.getAllByText("Unavailable")).toHaveLength(3);
    expect(screen.getByTitle(/7 tokens · session cumulative/)).toBeTruthy();
    act(() => emit("runtime-snapshot", { ...common, kind: "frame", frame: {
      t: "runtime.snapshot", subscriptionId: "first", agentId: "a_harbor", sequence: 3, runtimes: [],
    } }));
    expect(screen.queryByTitle(/7 tokens · session cumulative/)).toBeNull();
    expect(screen.getAllByText("Connected")).toHaveLength(3);
    rendered.unmount();
    // T-910 story 2 r2: the lane's shared watch lingers briefly for the next
    // consumer, then stops and unwatches.
    expect(invoke).not.toHaveBeenCalledWith("runtime_unwatch", { watchId }, { cleanup: expect.anything() });
    retireIdleRuntimeWatchesForTests(ui.ctx);
    expect(invoke).toHaveBeenCalledWith("runtime_unwatch", { watchId }, { cleanup: expect.anything() });
    ui.dispose();
  });
  it("labels a stopped canonical runtime historical even while the roster is still online", async () => {
    const { ui, invoke, emit } = await fakeUi({ runtimeStream: true });
    const rendered = render(<AgentBrief ui={ui} name="harbor" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
    const call = invoke.mock.calls.find(([verb]) => verb === "runtime_watch")!;
    const watchId = (call as unknown as [string, { watchId: string }])[1].watchId;
    const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_harbor", connectionGeneration: 1, subscriptionId: "stopped" };
    const row = { ...structuredClone(telemetryFixture), agentId: "a_harbor", runtimeId: "s_harbor", active: false, stoppedAt: 2 };
    act(() => {
      emit("runtime-snapshot", { ...common, kind: "connecting" });
      emit("runtime-snapshot", { ...common, kind: "frame", frame: {
        t: "runtime.snapshot", subscriptionId: "stopped", agentId: "a_harbor", sequence: 1, runtimes: [row],
      } });
    });
    expect(await screen.findByTitle(/120 tokens · session cumulative/)).toBeTruthy();
    expect(screen.getAllByText("Stale")).toHaveLength(3);
    rendered.unmount(); ui.dispose();
  });
  it("fences late runtime reads when the displayed gateway changes", async () => {
    const { ui, invoke } = await fakeUi();
    const original = invoke.getMockImplementation()!;
    let resolveOld!: (value: { runtimes: unknown[] }) => void;
    invoke.mockImplementation((verb: string) => verb === "agent_runtimes"
      ? new Promise((resolve) => { resolveOld = resolve; }) : original(verb));
    const rendered = render(<AgentBrief ui={ui} name="harbor" />);
    await waitFor(() => expect(resolveOld).toBeTypeOf("function"));
    const next = structuredClone(telemetryFixture);
    next.agentId = "a_harbor"; next.runtimeId = "s_harbor";
    next.modelReport.telemetry.usage.observation.totalTokens = 7;
    invoke.mockImplementation((verb: string) => verb === "agent_runtimes"
      ? Promise.resolve({ runtimes: [next] }) : original(verb));
    const snapshot = ui.store.getSnapshot();
    const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue({ ...snapshot,
      status: { ...snapshot.status!, gatewayUrl: "http://new" } });
    rendered.rerender(<AgentBrief ui={ui} name="harbor" />);
    expect(await screen.findByTitle(/7 tokens · session cumulative/)).toBeTruthy();
    const old = { ...telemetryFixture, agentId: "a_harbor", runtimeId: "s_harbor" };
    await act(async () => resolveOld({ runtimes: [old] }));
    expect(screen.queryByTitle(/120 tokens · session cumulative/)).toBeNull();
    expect(screen.getByTitle(/7 tokens · session cumulative/)).toBeTruthy();
    spy.mockRestore(); ui.dispose();
  });

  it("displays exact-bound canonical telemetry as a snapshot in the real brief", async () => {
    const runtime = { ...telemetryFixture, agentId: "a_harbor", runtimeId: "s_harbor" };
    const { ui } = await fakeUi({ runtime });
    render(<AgentBrief ui={ui} name="harbor" />);
    expect(await screen.findByTitle(/75% remaining · native/)).toBeTruthy();
    expect(screen.getByTitle(/120 tokens · session cumulative/)).toBeTruthy();
    expect(screen.getAllByText("Snapshot")).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Compact" })).toBeTruthy();
    ui.dispose();
  });

  it.each(["agent", "runtime"])("does not display another %s's telemetry", async (changed) => {
    const runtime = { ...telemetryFixture, agentId: "a_harbor", runtimeId: "s_harbor" };
    if (changed === "agent") runtime.agentId = "foreign";
    else runtime.runtimeId = "foreign";
    const { ui, invoke } = await fakeUi({ runtime });
    render(<AgentBrief ui={ui} name="harbor" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("agent_runtimes", { agentId: "harbor" }, { read: true }));
    expect(screen.queryByTitle(/75% remaining · native/)).toBeNull();
    ui.dispose();
  });

  it("marks an inactive observer's telemetry historical instead of live", async () => {
    const runtime = structuredClone(telemetryFixture);
    runtime.agentId = "a_harbor";
    runtime.runtimeId = "s_harbor";
    runtime.modelReport.observerActive = false;
    const { ui } = await fakeUi({ runtime });
    render(<AgentBrief ui={ui} name="harbor" />);
    expect(await screen.findByTitle(/75% remaining · native/)).toBeTruthy();
    expect(screen.getAllByText("Stale")).toHaveLength(3);
    ui.dispose();
  });

  it.each(["gateway", "session"])(
    "rejects Compact completion after its captured %s changes",
    async (changed) => {
      const { ui, invoke } = await fakeUi();
      render(<AgentBrief ui={ui} name="harbor" />);
      const button = await screen.findByRole("button", { name: "Compact" });
      let resolve!: () => void;
      invoke.mockImplementationOnce(
        () =>
          new Promise<{ ok: boolean }>((done) => {
            resolve = () => done({ ok: true });
          }),
      );
      fireEvent.click(button);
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
        (screen.getByRole("button", { name: "Compact" }) as HTMLButtonElement)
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
      render(<AgentBrief ui={ui} name="harbor" />);
      const button = await screen.findByRole("button", { name: "Compact" });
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

  it("fills the shared session brief contract from nexus agent data", async () => {
    const { ui, invoke, nav } = await fakeUi();

    render(<AgentBrief ui={ui} name="harbor" />);

    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    expect(screen.getByText("harbor")).toBeTruthy();
    expect(screen.getByText(/deploying/)).toBeTruthy();
    // v23 A-166: project/folder live in the composer footer, not duplicated in the Brief hero or Details.
    expect(screen.queryByText("metadata-project")).toBeNull();
    expect(
      document.querySelector(".lens-brief-avatar .nx-identicon"),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Claude harness/ }));
    expect(nav.openSurface).toHaveBeenCalledWith(
      "nexus",
      { view: "harness-status", harness: "claude" },
      { title: "Claude harness" },
    );

    fireEvent.click(screen.getByRole("tab", { name: "Session" }));
    expect(screen.getByText("Timeline")).toBeTruthy();
    expect(screen.getByText("Capabilities")).toBeTruthy();
    expect(screen.getByText("shell")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Compact" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("compact", {
        name: "harbor",
        agentId: "a_harbor",
        sessionId: "s_harbor",
        expectedGatewayUrl: "http://nexus",
        clientCommandId: expect.stringMatching(/^compact_/),
      }),
    );

    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(screen.getAllByText("verifier").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("#core-leads")).toBeTruthy();
    expect(screen.getByText("nexus-identity-harbor")).toBeTruthy();
    expect(screen.queryByText("a_harbor")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Kill" }));
    fireEvent.click(screen.getByRole("button", { name: "Evict" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("kill_agent", { name: "a_harbor" }),
    );
    expect(invoke).toHaveBeenCalledWith("evict_agent", { name: "harbor" });
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("polls nexus members and runtimes after a lifecycle action", async () => {
    const { ui, invoke, setKilled } = await fakeUi();

    render(<AgentBrief ui={ui} name="harbor" />);

    expect(await screen.findByText("online")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(await screen.findByText("1")).toBeTruthy();

    setKilled();
    const membersBefore = invoke.mock.calls.filter(
      ([verb]) => verb === "members",
    ).length;
    const runtimesBefore = invoke.mock.calls.filter(
      ([verb]) => verb === "agent_runtimes",
    ).length;
    fireEvent.click(screen.getByRole("button", { name: "Kill" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("kill_agent", { name: "a_harbor" }),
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
    await waitFor(() => expect(screen.getByText(/offline/)).toBeTruthy());
    expect(screen.getByText("0")).toBeTruthy();
  });

  it("renders Open terminal only for attach-capable runtimes", async () => {
    const { ui } = await fakeUi({
      runtime: {
        transport: "pty",
        capabilities: ["prompt", "observe", "attach"],
      },
    });

    render(<AgentBrief ui={ui} name="harbor" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(screen.getByRole("button", { name: "Open terminal" })).toBeTruthy();

    cleanup();

    const { ui: acpUi } = await fakeUi({
      runtime: {
        transport: "acp",
        capabilities: ["prompt", "observe"],
      },
    });

    render(<AgentBrief ui={acpUi} name="harbor" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
  });

  it("renders busy as a live running lane instead of offline", async () => {
    const { ui } = await fakeUi({ presence: "busy" });

    render(<AgentBrief ui={ui} name="harbor" />);

    expect(await screen.findByText("busy")).toBeTruthy();
    expect(
      document.querySelector('.lens-brief-dot[data-state="running"]'),
    ).toBeTruthy();
    expect(screen.queryByText(/offline/)).toBeNull();
  });

  it("drilldown shows the agent's recorded PACT artifacts via the plugin command", async () => {
    const { ui, invoke } = await fakeUi({
      sessionArtifacts: {
        session_id: "harbor",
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
    render(<AgentBrief ui={ui} name="harbor" />);
    expect(await screen.findByText("proof.md")).toBeTruthy();
    expect(
      document.querySelector('.lens-brief-card-recency[data-recency="latest"]'),
    ).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText(/Filter artifacts/), {
      target: { value: "proof" },
    });
    expect(await screen.findByText("Results · 1")).toBeTruthy();
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_artifacts"),
    ).toHaveLength(1);
  });

  it("drilldown stays honestly empty when the recording has no artifacts", async () => {
    const { ui } = await fakeUi();
    render(<AgentBrief ui={ui} name="harbor" />);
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
          session_id: "harbor",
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
          session_id: "harbor",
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
              label: "EARLIER",
              turn: null,
              artifacts: [row("older-a"), row("older-b")],
            },
          ],
        },
      ],
    });

    render(<AgentBrief ui={ui} name="harbor" />);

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
      session_id: "harbor",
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

    const first = render(<AgentBrief ui={ui} name="harbor" />);
    expect(await screen.findByText("cached.md")).toBeTruthy();
    first.unmount();

    render(<AgentBrief ui={ui} name="harbor" />);
    expect(screen.getByText("cached.md")).toBeTruthy();
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "session_artifacts"),
      ).toHaveLength(2),
    );
    expect(screen.getByText("cached.md")).toBeTruthy();

    emit("pact", { session: "harbor" });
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

    render(<AgentBrief ui={ui} name="harbor" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));

    expect(terminalOpen).toHaveBeenCalledWith(
      {
        endpoint: {
          providerId: "lens.plugins.nexus.terminal",
          endpointId: 'session:["http://nexus","a_harbor","s_harbor"]',
          title: "harbor",
          writable: true,
          resizePty: true,
        },
      },
      { title: "harbor — shared terminal", placement: "split" },
    );
  });

  it("does not expose in-flight or failed model switches in Brief", async () => {
    const { ui, invoke, emit } = await fakeUi({ runtimeStream: true });
    const authority = { agentId: "a_harbor", sessionId: "s_harbor" };
    render(<AgentBrief ui={ui} name="harbor" authority={authority} gatewayUrl="http://nexus" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
    const watchId = (invoke.mock.calls.find(([verb]) => verb === "runtime_watch")! as unknown as [string, { watchId: string }])[1].watchId;
    const row = structuredClone(telemetryFixture);
    row.agentId = "a_harbor";
    row.runtimeId = "s_harbor";
    Object.assign(row.modelReport, {
      responseReported: {
        status: "observed",
        capability: "supported",
        observation: { modelId: "m/a", source: "acp", observedAt: 45 },
      },
    });
    const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_harbor", connectionGeneration: 1, subscriptionId: "model-watch" };
    act(() => {
      emit("runtime-snapshot", { ...common, kind: "connecting" });
      emit("runtime-snapshot", {
        ...common,
        kind: "frame",
        frame: { t: "runtime.snapshot", subscriptionId: "model-watch", agentId: "a_harbor", sequence: 1, runtimes: [row] },
      });
    });

    const binding = { gateway: "http://nexus", agentId: "a_harbor", sessionId: "s_harbor" };
    const acpPayload = structuredClone(acpCatalogFixture);
    acpPayload.binding = { agentId: "a_harbor", runtimeId: "s_harbor", sessionId: "s_harbor" };
    act(() => {
      ui.sessionModels.replaceCatalog(binding, acpPayload);
    });

    // v23 A-163: model and effort live in the composer, not the Brief hero.
    expect(screen.queryByText("A · response · Low")).toBeNull();

    const choice = ui.sessionModels.getSnapshot(binding).acpCatalog!.choices[1]!;
    let reqId = 0;
    act(() => {
      reqId = ui.sessionModels.beginNativeSwitch(binding, choice)!.id;
    });
    expect(screen.queryByText(/Switching to B|Model switch|Switches after|Waiting for agent status/i)).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Session" }));
    expect(screen.queryByText("Model switch")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(screen.queryByText("Model switch")).toBeNull();

    act(() => {
      ui.sessionModels.settleNativeSwitch(binding, reqId, "rejected");
    });

    fireEvent.click(screen.getByRole("tab", { name: "Session" }));
    expect(screen.getByText("Live status")).toBeTruthy();
    expect(screen.getByText("Low")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    const profileCard = screen.getByText("Profile").closest(".lens-brief-profile") as HTMLElement;
    expect(within(profileCard).queryByText("Reasoning")).toBeNull();
    expect(screen.queryByText(/Switch rejected|Model switch/i)).toBeNull();
    expect(ui.sessionModels.getSnapshot(binding).nativeSwitch?.status).toBe("rejected");
    ui.dispose();
  });

  it("projects live compaction, waiting count, queue count, and waiting requests and fails closed on disconnect", async () => {
    const { ui, invoke, emit } = await fakeUi({ runtimeStream: true, hookStream: true });
    const authority = { agentId: "a_harbor", sessionId: "s_harbor" };
    const laneKey = ui.sessionLaneKey("harbor", authority);
    render(<AgentBrief ui={ui} name="harbor" authority={authority} gatewayUrl="http://nexus" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
    const watchId = (invoke.mock.calls.find(([verb]) => verb === "runtime_watch")! as unknown as [string, { watchId: string }])[1].watchId;
    const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_harbor", connectionGeneration: 1, subscriptionId: "live-watch" };
    const row = structuredClone(telemetryFixture);
    row.agentId = "a_harbor";
    row.runtimeId = "s_harbor";

    act(() => {
      emit("runtime-snapshot", { ...common, kind: "connecting" });
      emit("runtime-snapshot", {
        ...common,
        kind: "frame",
        frame: { t: "runtime.snapshot", subscriptionId: "live-watch", agentId: "a_harbor", sequence: 1, runtimes: [row] },
      });
    });
    expect(await screen.findByRole("meter", { name: "Remaining context · native" })).toBeTruthy();

    await waitFor(() => expect(invoke).toHaveBeenCalledWith("hook_requests_watch", expect.anything(), { read: true }));
    const hookWatchId = (invoke.mock.calls as unknown as [string, { watchId?: string }][]).find(
      ([verb]) => verb === "hook_requests_watch",
    )?.[1]?.watchId;

    act(() => {
      ui.sessionStream.bindRuntimeSession(laneKey, "s_harbor");
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_harbor",
        op: "queue_snapshot",
        queueRevision: 1,
        queueSequence: 1,
        commands: [
          { commandId: "q-1", clientMessageId: "c-1", sessionId: "s_harbor", text: "hello", state: "queued", createdAt: 10, revision: 1, sequence: 1 },
        ],
      });
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_harbor",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "cmp-1", phase: "started", source: "claude", trigger: "auto" },
      });
      emit("hook-requests", {
        gatewayUrl: "http://nexus",
        agentId: "a_harbor",
        sessionId: "s_harbor",
        watchId: hookWatchId,
        kind: "frame",
        frame: {
          t: "acp.requests.snapshot",
          agentId: "a_harbor",
          sessionId: "s_harbor",
          runtimeId: "s_harbor",
          streamIncarnation: "inc-1",
          seq: 0,
          items: [
            {
              requestId: "req-1",
              harness: "claude",
              agentId: "a_harbor",
              sessionId: "s_harbor",
              runtimeId: "s_harbor",
              createdAtMs: 1000,
              method: "session/request_permission",
              params: {
                sessionId: "s_harbor",
                toolCall: { toolCallId: "tc-1", title: "Run shell" },
                options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
              },
            },
          ],
        },
      });
    });

    expect(await screen.findByText("Compacting context · auto · 1 message waiting")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Session" }));
    expect(screen.getByText("1 held")).toBeTruthy();
    expect(screen.getByText("Compacting context · auto")).toBeTruthy();
    expect(screen.getByText("1 pending request")).toBeTruthy();

    // End compaction -> waiting request takes priority in Drill down live activity
    act(() => {
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: "s_harbor",
        op: "compaction_state",
        state: "completed",
        compaction: { operationId: "cmp-1", phase: "ended", source: "claude", trigger: "auto" },
      });
    });
    fireEvent.click(screen.getByRole("tab", { name: /Artifacts/ }));
    expect(await screen.findByText("1 request waiting on you")).toBeTruthy();

    // Disconnect clears live context meter & live lane activity fail-closed
    act(() => {
      emit("runtime-snapshot", { ...common, kind: "disconnected" });
    });
    expect(screen.queryByRole("meter", { name: "Remaining context · native" })).toBeNull();
    expect(screen.queryByText("1 request waiting on you")).toBeNull();
    expect(screen.getAllByText("Disconnected")).toHaveLength(3);
    ui.dispose();
  });

  it.each(["stopped", "readyAbsent", "awaitingSnapshot", "offline", "unavailable", "disconnected"] as const)(
    "vetoes cached live facts on %s and keeps the old compaction hidden until a fresh start",
    async (scenario) => {
      const { ui, invoke, emit } = await fakeUi({ runtimeStream: true, hookStream: true });
      const authority = { agentId: "a_harbor", sessionId: "s_harbor" };
      const laneKey = ui.sessionLaneKey("harbor", authority);
      const rendered = render(
        <AgentBrief ui={ui} name="harbor" authority={authority} gatewayUrl="http://nexus" />,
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
        agentId: "a_harbor",
        connectionGeneration: 1,
        subscriptionId: "r1-watch",
      };
      const liveRow = structuredClone(telemetryFixture);
      liveRow.agentId = "a_harbor";
      liveRow.runtimeId = "s_harbor";

      // Seed live lane with active compaction, active turn, queued command, and pending hook request
      act(() => {
        emit("runtime-snapshot", { ...common, kind: "connecting" });
        emit("runtime-snapshot", {
          ...common,
          kind: "frame",
          frame: {
            t: "runtime.snapshot",
            subscriptionId: "r1-watch",
            agentId: "a_harbor",
            sequence: 1,
            runtimes: [liveRow],
          },
        });
        ui.sessionStream.bindRuntimeSession(laneKey, "s_harbor");
        ui.sessionStream.apply({
          session: laneKey,
          runtimeSessionId: "s_harbor",
          op: "queue_snapshot",
          queueRevision: 1,
          queueSequence: 1,
          commands: [
            {
              commandId: "q-1",
              clientMessageId: "c-1",
              sessionId: "s_harbor",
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
          runtimeSessionId: "s_harbor",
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
          runtimeSessionId: "s_harbor",
          op: "turn_active",
          turnActive: true,
        });
        emit("hook-requests", {
          gatewayUrl: "http://nexus",
          agentId: "a_harbor",
          sessionId: "s_harbor",
          watchId: hookWatchId,
          kind: "frame",
          frame: {
            t: "acp.requests.snapshot",
            agentId: "a_harbor",
            sessionId: "s_harbor",
            runtimeId: "s_harbor",
            streamIncarnation: "inc-1",
            seq: 0,
            items: [
              {
                requestId: "req-1",
                harness: "claude",
                agentId: "a_harbor",
                sessionId: "s_harbor",
                runtimeId: "s_harbor",
                createdAtMs: 1000,
                method: "session/request_permission",
                params: {
                  sessionId: "s_harbor",
                  toolCall: { toolCallId: "tc-1", title: "Run shell" },
                  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
                },
              },
            ],
          },
        });
      });

      expect(await screen.findByText("Compacting context · auto · 1 message waiting")).toBeTruthy();
      expect(document.querySelector('.lens-brief-dot[data-state="running"]')).toBeTruthy();

      let restoreStore: (() => void) | undefined;
      if (scenario === "offline") {
        const snap = ui.store.getSnapshot();
        const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue({
          ...snap,
          members: snap.members.map((m) => ({ ...m, presence: "offline" })),
        });
        restoreStore = () => spy.mockRestore();
        rendered.rerender(
          <AgentBrief ui={ui} name="harbor" authority={authority} gatewayUrl="http://nexus" />,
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
                agentId: "a_harbor",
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
                agentId: "a_harbor",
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
                agentId: "a_harbor",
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
        expect(document.querySelector('.lens-brief-dot[data-state="running"]')).toBeNull();
        expect(screen.queryByText("Compacting context · auto · 1 message waiting")).toBeNull();
        expect(screen.queryByRole("meter", { name: "Remaining context · native" })).toBeNull();

        fireEvent.click(screen.getByRole("tab", { name: "Session" }));
        expect(screen.queryByText("Compacting context · auto")).toBeNull();
        expect(screen.queryByText("1 held")).toBeNull();
        expect(screen.queryByText("1 queued")).toBeNull();
        expect(screen.queryByText("1 pending request")).toBeNull();

        // Recover the live watch without injecting any replacement compaction.
        if (restoreStore) {
          restoreStore();
          restoreStore = undefined;
          rendered.rerender(
            <AgentBrief ui={ui} name="harbor" authority={authority} gatewayUrl="http://nexus" />,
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
                agentId: "a_harbor",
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
            runtimeSessionId: "s_harbor",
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
        expect(document.querySelector('.lens-brief-dot[data-state="running"]')).toBeTruthy();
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
      agentId: "a_vertex",
      identity: "nexus-identity-vertex",
      name: "Vertex@agent-box",
      sessionId: "s_vertex",
      agent: "claude",
      role: "builder",
      presence: "offline",
      currentWork: null,
      remote: true,
      node: "agent-box",
      remoteName: "Vertex",
    };
    const remoteFleetRuntime: NexusRuntime = {
      agentId: "a_vertex",
      runtimeId: "s_vertex",
      active: true,
      presence: "online",
      harness: "claude",
      transport: "pty",
      capabilities: ["prompt", "observe", "attach"],
      startedAt: now - 120_000,
      lastHeartbeat: now - 30_000,
      remote: true,
      node: "agent-box",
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
        name="Vertex@agent-box"
        authority={{ agentId: "a_vertex", sessionId: "s_vertex", node: "agent-box" }}
        gatewayUrl="http://nexus"
      />,
    );
    try {
      await act(async () => {});
      expect(
        invoke.mock.calls.some(([verb]) => verb === "runtime_watch" || verb === "agent_runtimes"),
      ).toBe(false);
      expect(screen.getByText("online")).toBeTruthy();
      expect(screen.queryByText(/offline/i)).toBeNull();
      expect(document.querySelector('.lens-brief-dot[data-state="online"]')).toBeTruthy();

      fireEvent.click(screen.getByRole("tab", { name: "Details" }));
      expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
      expect(screen.queryByText("no activity yet")).toBeNull();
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

    const rendered = render(<AgentBrief ui={ui} name="harbor" />);
    try {
      const compactBtn = await screen.findByRole("button", { name: "Compact" });
      expect((compactBtn as HTMLButtonElement).disabled).toBe(false);

      // 1. Composer goes uncertain -> Brief button immediately fences (never allows fresh ID!).
      const authority = { agentId: "a_harbor", sessionId: "s_harbor", gatewayUrl: "http://nexus" };
      const outcome = await ui.runComposerCompact("harbor", authority, {}, "full", {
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
      const laneKey = ui.sessionLaneKey("harbor", authority);
      act(() => {
        ui.sessionStream.apply({
          session: laneKey,
          runtimeSessionId: "s_harbor",
          op: "queue_snapshot",
          seq: 0,
          revision: 0,
          commands: [],
        });
        ui.sessionStream.apply({
          session: laneKey,
          runtimeSessionId: "s_harbor",
          op: "command_receipt",
          sessionId: "s_harbor",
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
      const restoredBtn = await screen.findByRole("button", { name: "Compact" });
      expect((restoredBtn as HTMLButtonElement).disabled).toBe(false);

      // 3. Click Brief's own Compact button -> hits uncertain -> stays disabled (never returns to idle!)
      //    and fences Composer too!
      fireEvent.click(restoredBtn);
      const briefUnconfirmed = await screen.findByRole("button", { name: "Compact unconfirmed" });
      expect((briefUnconfirmed as HTMLButtonElement).disabled).toBe(true);
      expect(compactCalls).toBe(2);
      expect(
        ui.runComposerCompact("harbor", authority, {}, "full", {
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
});

async function fakeUi(
  options: {
    runtime?: Partial<NexusRuntime>;
    sessionArtifacts?: unknown;
    artifactResponses?: Array<unknown | Error>;
    presence?: string;
    runtimeStream?: boolean;
    hookStream?: boolean;
  } = {},
) {
  let killed = false;
  const invoke = vi.fn(async (verb: string) => {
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
          { name: "core-leads", members: ["harbor", "cara"], lastAt: null },
        ],
      };
    }
    if (verb === "members") {
      return {
        members: [
          {
            agentId: "a_harbor",
            identity: "nexus-identity-harbor",
            name: "harbor",
            sessionId: "s_harbor",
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
            name: "harbor",
            transport: "pty",
            presence: "online",
            harness: "claude",
            cwd: "/home/developer/Projects/egregore-lens-wt-p17",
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
        options.sessionArtifacts ?? { session_id: "harbor", total: 0, groups: [] }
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
