// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NexusUi } from "./runtime";
import { AgentBrief } from "./agentBrief";
import type { PluginContext } from "./plugin-api";
import type { NexusRuntime } from "./model";
import telemetryFixture from "../tests/fixtures/runtime.telemetry.json";
import { makeConversation, makeSideChat } from "./components/Conversation";
import type { SurfaceRenderProps } from "./plugin-api";

afterEach(() => {
  cleanup();
});

describe("AgentBrief", () => {
  it("mounts without local PACT events and exposes unavailable artifact queries", async () => {
    const { ui, invoke } = await fakeUi({ artifactResponses: [new Error("Artifact groups unavailable: Gateway resource is not defined")] });
    const subscribe = ui.ctx.events.on.bind(ui.ctx.events);
    const on = vi.spyOn(ui.ctx.events, "on").mockImplementation((stream, handler) => {
      if (stream === "pact") throw new Error("events:pact capability is not declared");
      return subscribe(stream, handler);
    });
    render(<AgentBrief ui={ui} name="hugo" />);
    await waitFor(() => expect(ui.ctx.fail).toHaveBeenCalledWith(
      "nexus.session_artifacts(hugo)", expect.objectContaining({ message: expect.stringContaining("Artifact groups unavailable") }),
    ));
    expect(invoke).toHaveBeenCalledWith("session_artifacts", { name: "hugo", limit: 200 });
    expect(on.mock.calls.some(([stream]) => stream === "pact")).toBe(false);
    ui.dispose();
  });
  it.each(["main", "side"] as const)("keeps the %s embedded brief on its captured Gateway", async (surface) => {
    const { ui } = await fakeUi();
    Object.assign(ui.ctx, { chatPlane: { buildConversation: vi.fn(() => ({})) } });
    const View = surface === "main" ? makeConversation(ui) : makeSideChat(ui);
    const props: SurfaceRenderProps = { active: false, updateParams: vi.fn(), params: { mode: "session", target: "hugo", view: "brief", agentId: "a_hugo", sessionId: "s_hugo", gatewayUrl: "http://nexus" } };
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
    render(<AgentBrief ui={ui} name="hugo" authority={{ agentId: "a_hugo", sessionId: "s_hugo" }} gatewayUrl="http://nexus" />);
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    const snapshot = ui.store.getSnapshot();
    const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue(change === "gateway"
      ? { ...snapshot, status: { ...snapshot.status!, gatewayUrl: "http://other" } }
      : { ...snapshot, members: [{ ...snapshot.members[0]!, agentId: "a_other", sessionId: "s_other" }] });
    fireEvent.click(screen.getByRole("button", { name: "Kill" }));
    fireEvent.click(screen.getByRole("button", { name: "Evict" }));
    await act(async () => {});
    expect(invoke.mock.calls.filter(([verb]) => verb === "kill_agent" || verb === "evict_agent")).toEqual([]);
    spy.mockRestore(); ui.dispose();
  });
  it("does not read or reuse name-only artifacts for an exact brief", async () => {
    const { ui, invoke } = await fakeUi({ sessionArtifacts: { total: 1, groups: [{ id: "latest", label: "LATEST", turn: null, artifacts: [
      { id: "wrong", name: "other-agent.md", path: "/tmp/other-agent.md", kind: "md", turn: null, created_at_ms: 1 },
    ] }] } });
    const legacy = render(<AgentBrief ui={ui} name="hugo" />);
    expect(await screen.findByText("other-agent.md")).toBeTruthy();
    legacy.unmount(); invoke.mockClear();
    render(<AgentBrief ui={ui} name="hugo" authority={{ agentId: "a_hugo", sessionId: "s_hugo" }} gatewayUrl="http://nexus" />);
    await act(async () => {});
    expect(screen.queryByText("other-agent.md")).toBeNull();
    expect(invoke.mock.calls.filter(([verb]) => verb === "session_artifacts")).toEqual([]);
    ui.dispose();
  });
  it("reads live artifacts from only the exact lane and clears them across gateways", async () => {
    const { ui } = await fakeUi();
    const authority = { agentId: "a_hugo", sessionId: "s_hugo" };
    const lane = ui.sessionLaneKey("hugo", authority);
    ui.sessionStream.apply({ session: lane, op: "upsert", row: { id: "input", role: "operator", text: "write", when: 1 } });
    ui.sessionStream.apply({ session: lane, op: "upsert", row: { id: "tool", role: "agent", text: "", when: 2,
      tool: { id: "tool", name: "write_file", args: '{"path":"/tmp/exact.md"}', result: "", status: "done" } } });
    const view = render(<AgentBrief ui={ui} name="hugo" authority={authority} gatewayUrl="http://nexus" />);
    expect(await screen.findByText("exact.md")).toBeTruthy();
    view.rerender(<AgentBrief ui={ui} name="hugo" authority={authority} gatewayUrl="http://other" />);
    expect(screen.queryByText("exact.md")).toBeNull();
    ui.dispose();
  });
  it("keeps an exact runtime across rename and old-name reuse", async () => {
    const { ui, invoke } = await fakeUi({ runtime: { agentId: "a_hugo", runtimeId: "s_hugo", harness: "opencode", model: "glm-5.2" } });
    const snapshot = ui.store.getSnapshot();
    const old = snapshot.members[0];
    const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue({ ...snapshot, members: [
      { ...old, name: "kestrel", agent: "opencode" },
      { ...old, name: "hugo", agentId: "a_other", sessionId: "s_other", presence: "offline" },
    ] });
    const view = render(<AgentBrief ui={ui} name="hugo" authority={{ agentId: "a_hugo", sessionId: "s_hugo" }} gatewayUrl="http://nexus" />);
    expect(await screen.findByText("kestrel")).toBeTruthy();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("agent_runtimes", { agentId: "a_hugo" }));
    expect(screen.getByText("glm-5.2")).toBeTruthy();
    expect(screen.queryByText("offline")).toBeNull();
    view.unmount(); spy.mockRestore(); ui.dispose();
  });
  it("does not rebind an exact brief to a different Gateway", async () => {
    const { ui, invoke } = await fakeUi({ runtimeStream: true });
    const view = render(<AgentBrief ui={ui} name="hugo" authority={{ agentId: "a_hugo", sessionId: "s_hugo" }} gatewayUrl="http://other" />);
    await act(async () => {});
    expect(invoke.mock.calls.some(([verb]) => verb === "runtime_watch" || verb === "agent_runtimes")).toBe(false);
    view.unmount(); ui.dispose();
  });
  it.each(["disconnected", "unavailable", "empty", "gateway"] as const)("qualifies cached busy hero after %s instead of claiming live presence", async (transition) => {
    const { ui, invoke, emit } = await fakeUi({ runtimeStream: true, presence: "busy" });
    const rendered = render(<AgentBrief ui={ui} name="hugo" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything()));
    const call = invoke.mock.calls.find(([verb]) => verb === "runtime_watch")!;
    const watchId = (call as unknown as [string, { watchId: string }])[1].watchId;
    const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_hugo", connectionGeneration: 1, subscriptionId: "hero" };
    const frame = { t: "runtime.snapshot", subscriptionId: "hero", agentId: "a_hugo", sequence: 1,
      runtimes: [{ ...structuredClone(telemetryFixture), agentId: "a_hugo", runtimeId: "s_hugo", presence: "busy" }] };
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
      rendered.rerender(<AgentBrief ui={ui} name="hugo" />);
    } else act(() => {
      if (transition === "disconnected") emit("runtime-snapshot", { ...common, kind: "disconnected" });
      else emit("runtime-snapshot", { ...common, kind: "frame", frame: transition === "empty"
        ? { ...frame, sequence: 2, runtimes: [] }
        : { t: "runtime.unavailable", subscriptionId: "hero", agentId: "a_hugo", sequence: 2, reason: "unavailable" } });
    });
    try {
      const label = transition === "empty" ? "runtime absent" : transition === "unavailable" ? "connection unavailable" : "disconnected";
      expect(screen.getByText(`${label} · last reported busy`)).toBeTruthy();
      expect(document.querySelector('.lens-brief-dot[data-state="running"]')).toBeNull();
      expect(document.querySelector('.lens-brief-dot[data-state="online"]')).toBeNull();
      expect(ui.store.getSnapshot().members.find(member => member.name === "hugo")?.presence).toBe("busy");
    } finally { restore?.(); rendered.unmount(); ui.dispose(); }
  });
  it("seats the live runtime watch, invalidates availability and honors authoritative absence", async () => {
    const { ui, invoke, emit } = await fakeUi({ runtimeStream: true });
    const rendered = render(<AgentBrief ui={ui} name="hugo" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.objectContaining({ agentId: "a_hugo", gatewayUrl: "http://nexus" })));
    const call = invoke.mock.calls.find(([verb]) => verb === "runtime_watch")!;
    const watchId = (call as unknown as [string, { watchId: string }])[1].watchId;
    expect(screen.getAllByText("Awaiting snapshot")).toHaveLength(3);
    const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_hugo", connectionGeneration: 1, subscriptionId: "first" };
    const row = structuredClone(telemetryFixture);
    row.agentId = "a_hugo"; row.runtimeId = "s_hugo";
    row.modelReport.telemetry.usage.observation.totalTokens = 7;
    act(() => {
      emit("runtime-snapshot", { ...common, kind: "connecting" });
      emit("runtime-snapshot", { ...common, kind: "frame", frame: {
        t: "runtime.snapshot", subscriptionId: "first", agentId: "a_hugo", sequence: 1, runtimes: [row],
      } });
    });
    expect(await screen.findByText("7 tokens · session cumulative")).toBeTruthy();
    expect(screen.getAllByText("Connected")).toHaveLength(3);
    act(() => emit("runtime-snapshot", { ...common, kind: "frame", frame: {
      t: "runtime.unavailable", subscriptionId: "first", agentId: "a_hugo", sequence: 2, reason: "unavailable",
    } }));
    expect(screen.getAllByText("Unavailable")).toHaveLength(3);
    expect(screen.getByText("7 tokens · session cumulative")).toBeTruthy();
    act(() => emit("runtime-snapshot", { ...common, kind: "frame", frame: {
      t: "runtime.snapshot", subscriptionId: "first", agentId: "a_hugo", sequence: 3, runtimes: [],
    } }));
    expect(screen.queryByText("7 tokens · session cumulative")).toBeNull();
    expect(screen.getAllByText("Connected")).toHaveLength(3);
    rendered.unmount();
    expect(invoke).toHaveBeenCalledWith("runtime_unwatch", { watchId });
    ui.dispose();
  });
  it("labels a stopped canonical runtime historical even while the roster is still online", async () => {
    const { ui, invoke, emit } = await fakeUi({ runtimeStream: true });
    const rendered = render(<AgentBrief ui={ui} name="hugo" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything()));
    const call = invoke.mock.calls.find(([verb]) => verb === "runtime_watch")!;
    const watchId = (call as unknown as [string, { watchId: string }])[1].watchId;
    const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_hugo", connectionGeneration: 1, subscriptionId: "stopped" };
    const row = { ...structuredClone(telemetryFixture), agentId: "a_hugo", runtimeId: "s_hugo", active: false, stoppedAt: 2 };
    act(() => {
      emit("runtime-snapshot", { ...common, kind: "connecting" });
      emit("runtime-snapshot", { ...common, kind: "frame", frame: {
        t: "runtime.snapshot", subscriptionId: "stopped", agentId: "a_hugo", sequence: 1, runtimes: [row],
      } });
    });
    expect(await screen.findByText("120 tokens · session cumulative")).toBeTruthy();
    expect(screen.getAllByText("Stale")).toHaveLength(3);
    rendered.unmount(); ui.dispose();
  });
  it("fences late runtime reads when the displayed gateway changes", async () => {
    const { ui, invoke } = await fakeUi();
    const original = invoke.getMockImplementation()!;
    let resolveOld!: (value: { runtimes: unknown[] }) => void;
    invoke.mockImplementation((verb: string) => verb === "agent_runtimes"
      ? new Promise((resolve) => { resolveOld = resolve; }) : original(verb));
    const rendered = render(<AgentBrief ui={ui} name="hugo" />);
    await waitFor(() => expect(resolveOld).toBeTypeOf("function"));
    const next = structuredClone(telemetryFixture);
    next.agentId = "a_hugo"; next.runtimeId = "s_hugo";
    next.modelReport.telemetry.usage.observation.totalTokens = 7;
    invoke.mockImplementation((verb: string) => verb === "agent_runtimes"
      ? Promise.resolve({ runtimes: [next] }) : original(verb));
    const snapshot = ui.store.getSnapshot();
    const spy = vi.spyOn(ui.store, "getSnapshot").mockReturnValue({ ...snapshot,
      status: { ...snapshot.status!, gatewayUrl: "http://new" } });
    rendered.rerender(<AgentBrief ui={ui} name="hugo" />);
    expect(await screen.findByText("7 tokens · session cumulative")).toBeTruthy();
    const old = { ...telemetryFixture, agentId: "a_hugo", runtimeId: "s_hugo" };
    await act(async () => resolveOld({ runtimes: [old] }));
    expect(screen.queryByText("120 tokens · session cumulative")).toBeNull();
    expect(screen.getByText("7 tokens · session cumulative")).toBeTruthy();
    spy.mockRestore(); ui.dispose();
  });

  it("displays exact-bound canonical telemetry as a snapshot in the real brief", async () => {
    const runtime = { ...telemetryFixture, agentId: "a_hugo", runtimeId: "s_hugo" };
    const { ui } = await fakeUi({ runtime });
    render(<AgentBrief ui={ui} name="hugo" />);
    expect(await screen.findByText("75% remaining · native")).toBeTruthy();
    expect(screen.getByText("120 tokens · session cumulative")).toBeTruthy();
    expect(screen.getAllByText("Snapshot")).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Compact" })).toBeTruthy();
    ui.dispose();
  });

  it.each(["agent", "runtime"])("does not display another %s's telemetry", async (changed) => {
    const runtime = { ...telemetryFixture, agentId: "a_hugo", runtimeId: "s_hugo" };
    if (changed === "agent") runtime.agentId = "foreign";
    else runtime.runtimeId = "foreign";
    const { ui, invoke } = await fakeUi({ runtime });
    render(<AgentBrief ui={ui} name="hugo" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("agent_runtimes", { agentId: "hugo" }));
    expect(screen.queryByText("75% remaining · native")).toBeNull();
    ui.dispose();
  });

  it("marks an inactive observer's telemetry historical instead of live", async () => {
    const runtime = structuredClone(telemetryFixture);
    runtime.agentId = "a_hugo";
    runtime.runtimeId = "s_hugo";
    runtime.modelReport.observerActive = false;
    const { ui } = await fakeUi({ runtime });
    render(<AgentBrief ui={ui} name="hugo" />);
    expect(await screen.findByText("75% remaining · native")).toBeTruthy();
    expect(screen.getAllByText("Stale")).toHaveLength(3);
    ui.dispose();
  });

  it.each(["gateway", "session"])(
    "rejects Compact completion after its captured %s changes",
    async (changed) => {
      const { ui, invoke } = await fakeUi();
      render(<AgentBrief ui={ui} name="hugo" />);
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
      render(<AgentBrief ui={ui} name="hugo" />);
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

    render(<AgentBrief ui={ui} name="hugo" />);

    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    expect(screen.getByText("hugo")).toBeTruthy();
    expect(screen.getByText(/deploying/)).toBeTruthy();
    expect(screen.getByText("metadata-project")).toBeTruthy();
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
    expect(screen.getByText("Capabilities")).toBeTruthy();
    expect(screen.getByText("shell")).toBeTruthy();
    expect(screen.getByText("#core-leads")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Compact" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("compact", {
        name: "hugo",
        agentId: "a_hugo",
        sessionId: "s_hugo",
        expectedGatewayUrl: "http://nexus",
      }),
    );

    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(screen.getByText("verifier")).toBeTruthy();
    expect(screen.getAllByText("metadata-project")).toHaveLength(2);
    expect(screen.getByText("nexus-identity-hugo")).toBeTruthy();
    expect(screen.queryByText("a_hugo")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Kill" }));
    fireEvent.click(screen.getByRole("button", { name: "Evict" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("kill_agent", { name: "a_hugo" }),
    );
    expect(invoke).toHaveBeenCalledWith("evict_agent", { name: "hugo" });
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("polls nexus members and runtimes after a lifecycle action", async () => {
    const { ui, invoke, setKilled } = await fakeUi();

    render(<AgentBrief ui={ui} name="hugo" />);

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
      expect(invoke).toHaveBeenCalledWith("kill_agent", { name: "a_hugo" }),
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

    render(<AgentBrief ui={ui} name="hugo" />);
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

    render(<AgentBrief ui={acpUi} name="hugo" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
  });

  it("renders busy as a live running lane instead of offline", async () => {
    const { ui } = await fakeUi({ presence: "busy" });

    render(<AgentBrief ui={ui} name="hugo" />);

    expect(await screen.findByText("busy")).toBeTruthy();
    expect(
      document.querySelector('.lens-brief-dot[data-state="running"]'),
    ).toBeTruthy();
    expect(screen.queryByText(/offline/)).toBeNull();
  });

  it("drilldown shows the agent's recorded PACT artifacts via the plugin command", async () => {
    const { ui, invoke } = await fakeUi({
      sessionArtifacts: {
        session_id: "hugo",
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
    render(<AgentBrief ui={ui} name="hugo" />);
    expect(await screen.findByText("proof.md")).toBeTruthy();
    expect(
      document.querySelector('.lens-brief-card-recency[data-recency="latest"]'),
    ).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText(/Search artifacts/), {
      target: { value: "proof" },
    });
    expect(await screen.findByText("Results · 1")).toBeTruthy();
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_artifacts"),
    ).toHaveLength(1);
  });

  it("drilldown stays honestly empty when the recording has no artifacts", async () => {
    const { ui } = await fakeUi();
    render(<AgentBrief ui={ui} name="hugo" />);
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
          session_id: "hugo",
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
          session_id: "hugo",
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

    render(<AgentBrief ui={ui} name="hugo" />);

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
      session_id: "hugo",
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

    const first = render(<AgentBrief ui={ui} name="hugo" />);
    expect(await screen.findByText("cached.md")).toBeTruthy();
    first.unmount();

    render(<AgentBrief ui={ui} name="hugo" />);
    expect(screen.getByText("cached.md")).toBeTruthy();
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "session_artifacts"),
      ).toHaveLength(2),
    );
    expect(screen.getByText("cached.md")).toBeTruthy();

    emit("pact", { session: "hugo" });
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

    render(<AgentBrief ui={ui} name="hugo" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));

    expect(terminalOpen).toHaveBeenCalledWith(
      {
        endpoint: {
          providerId: "lens.plugins.nexus.terminal",
          endpointId: 'session:["http://nexus","a_hugo","s_hugo"]',
          title: "hugo",
          writable: true,
          resizePty: true,
        },
      },
      { title: "hugo — shared terminal", placement: "split" },
    );
  });

  it("projects live compaction with waiting count in drilldown and Runtime card, restoring currentWork on clear", async () => {
    const { ui } = await fakeUi();
    const authority = { agentId: "a_hugo", sessionId: "s_hugo" };
    const lane = ui.sessionLaneKey("hugo", authority);
    ui.sessionStream.bindRuntimeSession(lane, "s_hugo");

    render(<AgentBrief ui={ui} name="hugo" authority={authority} gatewayUrl="http://nexus" />);
    expect(await screen.findByText("deploying")).toBeTruthy();

    act(() => {
      ui.sessionStream.apply({
        session: lane,
        runtimeSessionId: "s_hugo",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "cmp-brief", phase: "started", source: "claude", trigger: "auto" },
      });
      ui.sessionStream.apply({
        session: lane,
        runtimeSessionId: "s_hugo",
        op: "queue_snapshot",
        queueRevision: 1,
        queueSequence: 1,
        commands: [
          { commandId: "q1", text: "wait", state: "queued", createdAt: 1, sequence: 1, revision: 1 },
          { commandId: "q2", text: "wait 2", state: "claimed", createdAt: 2, sequence: 2, revision: 2 },
        ],
      });
    });

    expect(screen.getByText("Compacting context · auto · 2 waiting")).toBeTruthy();
    expect(screen.queryByText("deploying")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(screen.getByText("Compaction")).toBeTruthy();
    expect(screen.getByText("Compacting (auto) · 2 waiting")).toBeTruthy();

    act(() => {
      ui.sessionStream.apply({
        session: lane,
        runtimeSessionId: "s_hugo",
        op: "compaction_state",
        state: "cleared",
        reason: "disconnect",
      });
    });
    expect(screen.getByText("idle")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Drill down" }));
    expect(screen.getByText("deploying")).toBeTruthy();
    ui.dispose();
  });

  it.each(["opencode", "hermes", "pi"] as const)(
    "reports 'not reported by harness' in Runtime Compaction row for %s",
    async (harness) => {
      const { ui } = await fakeUi({
        runtime: { agentId: "a_hugo", runtimeId: "s_hugo", harness },
      });
      render(<AgentBrief ui={ui} name="hugo" />);
      await screen.findByTestId("nexus-agent-brief");
      fireEvent.click(screen.getByRole("tab", { name: "Details" }));
      expect(await screen.findByText("not reported by harness")).toBeTruthy();
      ui.dispose();
    },
  );

  it("vetoes cached active compaction when exact runtime is stopped despite online roster", async () => {
    const { ui } = await fakeUi({
      runtime: {
        agentId: "a_hugo",
        runtimeId: "s_hugo",
        active: false,
        presence: "offline",
        stoppedAt: 2,
      },
    });
    const authority = { agentId: "a_hugo", sessionId: "s_hugo" };
    const lane = ui.sessionLaneKey("hugo", authority);
    ui.sessionStream.bindRuntimeSession(lane, "s_hugo");

    render(<AgentBrief ui={ui} name="hugo" authority={authority} gatewayUrl="http://nexus" />);
    await screen.findByTestId("nexus-agent-brief");
    await waitFor(() => expect(screen.getByText("deploying")).toBeTruthy());

    act(() => {
      ui.sessionStream.apply({
        session: lane,
        runtimeSessionId: "s_hugo",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "cmp-stopped", phase: "started", source: "claude", trigger: "auto" },
      });
    });

    expect(screen.queryByText(/Compacting context/)).toBeNull();
    expect(screen.getByText("deploying")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(screen.getByText("Compaction")).toBeTruthy();
    expect(screen.queryByText(/Compacting \(/)).toBeNull();
    expect(screen.queryByText("idle")).toBeNull();
    ui.dispose();
  });

  it.each([
    { state: "unavailable", expected: "connection unavailable" },
    { state: "disconnected", expected: "disconnected" },
    { state: "awaitingSnapshot", expected: "awaiting runtime snapshot" },
    { state: "ready-absent", expected: "runtime absent" },
    { state: "stopped", expected: "—" },
  ] as const)(
    "vetoes Brief compaction under runtimeSnapshot state $state and never revives old-op on ready recovery without a fresh start",
    async ({ state, expected }) => {
      const { ui, invoke, emit } = await fakeUi({ runtimeStream: true });
      const authority = { agentId: "a_hugo", sessionId: "s_hugo" };
      const lane = ui.sessionLaneKey("hugo", authority);
      ui.sessionStream.bindRuntimeSession(lane, "s_hugo");

      render(<AgentBrief ui={ui} name="hugo" authority={authority} gatewayUrl="http://nexus" />);
      await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything()));
      const call = invoke.mock.calls.find(([verb]) => verb === "runtime_watch")!;
      const watchId = (call as unknown as [string, { watchId: string }])[1].watchId;
      const common = { watchId, gatewayUrl: "http://nexus", agentId: "a_hugo", connectionGeneration: 1, subscriptionId: "sub" };
      const liveRow = { ...structuredClone(telemetryFixture), agentId: "a_hugo", runtimeId: "s_hugo", active: true, presence: "online" };

      // 1. Establish ready live runtime with an active old-op compaction episode.
      act(() => {
        emit("runtime-snapshot", { ...common, kind: "connecting" });
        emit("runtime-snapshot", {
          ...common,
          kind: "frame",
          frame: { t: "runtime.snapshot", subscriptionId: "sub", agentId: "a_hugo", sequence: 1, runtimes: [liveRow] },
        });
        ui.sessionStream.apply({
          session: lane,
          runtimeSessionId: "s_hugo",
          op: "compaction_state",
          state: "active",
          compaction: { operationId: "cmp-old-op", phase: "started", source: "claude", trigger: "auto" },
        });
      });
      expect(screen.getByText(/Compacting context/)).toBeTruthy();

      // 2. Positive outage / contradictory runtime transition (NO manual clearCompaction!).
      act(() => {
        if (state === "disconnected") {
          emit("runtime-snapshot", { ...common, kind: "disconnected" });
        } else if (state === "awaitingSnapshot") {
          emit("runtime-snapshot", { ...common, kind: "disconnected" });
          emit("runtime-snapshot", { ...common, connectionGeneration: 2, subscriptionId: "sub2", kind: "connecting" });
        } else if (state === "unavailable") {
          emit("runtime-snapshot", {
            ...common,
            kind: "frame",
            frame: { t: "runtime.unavailable", subscriptionId: "sub", agentId: "a_hugo", sequence: 2, reason: "unavailable" },
          });
        } else if (state === "stopped") {
          emit("runtime-snapshot", {
            ...common,
            kind: "frame",
            frame: {
              t: "runtime.snapshot",
              subscriptionId: "sub",
              agentId: "a_hugo",
              sequence: 2,
              runtimes: [{ ...liveRow, active: false, presence: "offline", stoppedAt: 2 }],
            },
          });
        } else {
          emit("runtime-snapshot", {
            ...common,
            kind: "frame",
            frame: { t: "runtime.snapshot", subscriptionId: "sub", agentId: "a_hugo", sequence: 2, runtimes: [] },
          });
        }
      });

      expect(screen.queryByText(/Compacting context/)).toBeNull();
      expect(screen.getByText("deploying")).toBeTruthy();

      fireEvent.click(screen.getByRole("tab", { name: "Details" }));
      expect(screen.getByText("Compaction")).toBeTruthy();
      expect(screen.queryByText(/Compacting \(/)).toBeNull();
      if (state !== "stopped") {
        expect(screen.getByText(expected)).toBeTruthy();
      } else {
        expect(screen.queryByText("idle")).toBeNull();
      }

      // 3. Recover to ready + same live runtime WITHOUT any manual clear or new compaction start:
      //    old-op MUST remain suppressed and Details reports idle!
      act(() => {
        if (state === "disconnected" || state === "awaitingSnapshot") {
          if (state === "disconnected") {
            emit("runtime-snapshot", { ...common, connectionGeneration: 2, subscriptionId: "sub2", kind: "connecting" });
          }
          emit("runtime-snapshot", {
            ...common,
            connectionGeneration: 2,
            subscriptionId: "sub2",
            kind: "frame",
            frame: { t: "runtime.snapshot", subscriptionId: "sub2", agentId: "a_hugo", sequence: 1, runtimes: [liveRow] },
          });
        } else {
          emit("runtime-snapshot", {
            ...common,
            kind: "frame",
            frame: { t: "runtime.snapshot", subscriptionId: "sub", agentId: "a_hugo", sequence: 3, runtimes: [liveRow] },
          });
        }
      });
      expect(screen.queryByText(/Compacting \(/)).toBeNull();
      expect(screen.getByText("idle")).toBeTruthy();

      // 4. A genuinely fresh start event for the current owner displays normally.
      act(() => {
        ui.sessionStream.apply({
          session: lane,
          runtimeSessionId: "s_hugo",
          op: "compaction_state",
          state: "active",
          compaction: { operationId: "cmp-watch-recover", phase: "started", source: "claude", trigger: "manual" },
        });
      });
      expect(screen.getByText("Compacting (manual)")).toBeTruthy();
      ui.dispose();
    },
  );
});

async function fakeUi(
  options: {
    runtime?: Partial<NexusRuntime>;
    sessionArtifacts?: unknown;
    artifactResponses?: Array<unknown | Error>;
    presence?: string;
    runtimeStream?: boolean;
  } = {},
) {
  let killed = false;
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "status") {
      return { configured: true, connected: true, gatewayUrl: "http://nexus" };
    }
    if (verb === "threads") {
      return {
        threads: [
          { name: "core-leads", members: ["hugo", "cara"], lastAt: null },
        ],
      };
    }
    if (verb === "members") {
      return {
        members: [
          {
            agentId: "a_hugo",
            identity: "nexus-identity-hugo",
            name: "hugo",
            sessionId: "s_hugo",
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
            name: "hugo",
            transport: "pty",
            presence: "online",
            harness: "claude",
            cwd: "/home/user/Projects/egregore-lens-wt-p17",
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
        options.sessionArtifacts ?? { session_id: "hugo", total: 0, groups: [] }
      );
    }
    if (verb === "compact") return { ok: true };
    if (options.runtimeStream && (verb === "runtime_watch" || verb === "runtime_unwatch")) return { ok: true };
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
        return options.runtimeStream && stream === "runtime-snapshot" ? Object.assign(stop, { ready: Promise.resolve() }) : stop;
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
