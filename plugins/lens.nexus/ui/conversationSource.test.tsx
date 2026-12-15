// @vitest-environment jsdom
// Receiver source fencing for session panes opened with a captured Gateway
// (params.gatewayUrl): the pane stays on {gatewayUrl, agentId, sessionId}
// for history, live reads, sends and controls, and goes unavailable (not
// rebound) when the connected Gateway is a different one. Harness shape as
// in conversationProvenance.test.tsx: fake backend invoke, real NexusUi,
// real makeConversation.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { makeConversation } from "./components/Conversation";
import { NexusUi } from "./runtime";
import type { PluginContext, ProjectIntegrationRuntimeLink } from "./plugin-api";
import { createProjectNexusIntegrationBinding } from "./ProjectNexusIntegration";
import { NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn } from "./recordingEvidence";
import modelCatalog from "../tests/fixtures/session-model-catalog-acp.json";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const A = "http://127.0.0.1:7777";
const B = "http://127.0.0.1:8888";
const IDS = { agentId: "a_one", sessionId: "s_one" };
const LINKED = { mode: "session", target: "one", ...IDS, gatewayUrl: A };
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  disposers.push(registerChatRowRenderer(NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn));
});
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
});

type Pending = { resolve(value: unknown): void };

async function harness(initialGateway = A, models?: unknown) {
  const backend = { gateway: initialGateway, holdTranscript: false };
  const held: Pending[] = [];
  // The SAME agent name and ids exist on both Gateways.
  const roster = { members: [{ name: "one", ...IDS, agent: "claude", presence: "online" }] };
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    if (verb === "status") {
      return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: backend.gateway, recordingMode: "gateway" };
    }
    if (verb === "members") return roster;
    if (verb === "threads") return { threads: [] };
    if (verb === "models") return models ?? {};
    if (verb === "configure_model") return { status: "acknowledged", method: "session/set_config_option", catalog: null };
    if (verb === "observe_tail") {
      return { events: [{ id: `live-${backend.gateway}`, role: "agent", when: 2, text: `live from ${backend.gateway}` }], turnActive: false };
    }
    if (verb === "queue_snapshot") return { target: "one", sessionId: IDS.sessionId, commands: [], seq: 0, revision: 0 };
    if (verb === "session_transcript") {
      const page = { events: [{ id: `saved-${backend.gateway}`, role: "agent", when: 1, text: `saved from ${backend.gateway}` }] };
      if (backend.holdTranscript) return new Promise((resolve) => held.push({ resolve: () => resolve(page) }));
      return page;
    }
    if (["prompt", "steer", "interrupt"].includes(verb)) {
      // Like the backend: refuse a captured source that is not the configured one.
      if (args?.expectedGatewayUrl !== backend.gateway) throw new Error("session gateway no longer matches the captured gateway");
      return { ok: true, status: "accepted", sessionId: IDS.sessionId, commandId: "c1", clientMessageId: args?.clientMessageId };
    }
    return {};
  });
  const listeners = new Map<string, (payload: unknown) => void>();
  const ctx = {
    backend: { invoke },
    nav: { openSurface: vi.fn() },
    events: {
      on: (stream: string, listener: (payload: unknown) => void) => {
        listeners.set(stream, listener);
        return () => { listeners.delete(stream); };
      },
    },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();
  const switchTo = async (gateway: string) => {
    backend.gateway = gateway;
    await act(async () => {
      await ui.store.refresh();
    });
  };
  const emit = (stream: string, payload: unknown) => {
    listeners.get(stream)?.(payload);
  };
  return { ui, invoke, backend, held, switchTo, emit };
}

function calls(invoke: ReturnType<typeof vi.fn>, verb: string) {
  return invoke.mock.calls
    .filter(([name]) => name === verb)
    .map(([, args]) => (args ?? {}) as Record<string, unknown>);
}

async function mount(ui: NexusUi, params: Record<string, unknown>) {
  const Conversation = makeConversation(ui);
  const view = render(<Conversation params={params} active updateParams={() => {}} />);
  await act(async () => {});
  return view;
}

describe("linked session pane on its captured Gateway", () => {
  it("review: last real pane release preserves pending switch across remount and settles on pushed session_model with zero polling", async () => {
    const initialCatalog = { ...modelCatalog, binding: { ...modelCatalog.binding, ...IDS } };
    const { ui, invoke, emit } = await harness(A, initialCatalog);
    const Pane = makeConversation(ui);
    const seat = () => render(<Pane active params={LINKED} updateParams={() => {}} />);
    vi.useFakeTimers();
    try {
      const first = seat();
      await act(async () => {});
      const pick = ui.sessionModelSnapshot("one", LINKED).acpCatalog!.choices[1]!;
      await act(async () => { await ui.configureSessionModel("one", pick, undefined, LINKED); });
      const id = ui.sessionModelSnapshot("one", LINKED).nativeSwitch!.id;
      const count = () => calls(invoke, "models").length;
      const start = count();
      // Model-switch confirmation is push-driven (T-1159 / T-1161); advancing timers must not poll models.
      await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
      expect(count() - start).toBe(0);
      first.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(count() - start).toBe(0);
      seat();
      await act(async () => {});
      const resumed = count();
      expect(ui.sessionModelSnapshot("one", LINKED).nativeSwitch?.id).toBe(id);
      await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
      expect(count() - resumed).toBe(0);
      // Authoritative session_model push updates the catalog without any models polling.
      emit("session-stream", {
        session: "one",
        gateway: A,
        ...IDS,
        runtimeSessionId: IDS.sessionId,
        op: "session_model",
        runtimeId: initialCatalog.binding.runtimeId,
        catalog: {
          ...initialCatalog,
          revision: initialCatalog.revision + 1,
          configOptions: initialCatalog.configOptions.map((opt) =>
            opt.id === "provider-model" ? { ...opt, currentValue: pick.id } : opt,
          ),
          selectors: initialCatalog.selectors.map((sel) =>
            sel.id === "provider-model" ? { ...sel, currentValue: pick.id } : sel,
          ),
          configured: [{ configId: "provider-model", value: pick.id }],
          reportedActive: { kind: "configured", modelId: pick.id, source: "acp.config", observedAt: 102 },
        },
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      expect(ui.sessionModelSnapshot("one", LINKED).acpCatalog?.reported?.modelId).toBe(pick.id);
      expect(count() - resumed).toBe(0);
      expect(calls(invoke, "configure_model")).toHaveLength(1);
    } finally { cleanup(); vi.useRealTimers(); }
  });
  it("invalidates a retained closed-pane model switch when its Gateway changes", async () => {
    const { ui, invoke, switchTo } = await harness(A, { ...modelCatalog, binding: { ...modelCatalog.binding, ...IDS } });
    const Pane = makeConversation(ui);
    const first = render(<Pane active params={LINKED} updateParams={() => {}} />);
    await screen.findByRole("button", { name: "A" });
    const choice = ui.sessionModelSnapshot("one",LINKED).acpCatalog!.choices[1]!;
    await act(async () => { await ui.configureSessionModel("one",choice,undefined,LINKED); });
    first.unmount(); await act(async () => {});
    expect(ui.sessionModelSnapshot("one",LINKED).nativeSwitch).toBeDefined();
    await switchTo(B); await switchTo(A);
    render(<Pane active params={LINKED} updateParams={() => {}} />);
    await screen.findByRole("button", { name: "A" });
    expect(ui.sessionModelSnapshot("one",LINKED).nativeSwitch).toBeUndefined();
    expect(calls(invoke,"configure_model")).toHaveLength(1);
  });

  it("review: two mounted panes on the same session issue zero confirmation polls and settle together on pushed session_model", async () => {
    const initialCatalog = { ...modelCatalog, binding: { ...modelCatalog.binding, ...IDS } };
    const { ui, invoke, emit } = await harness(A, initialCatalog);
    await ui.refreshSessionModelCatalog("one", LINKED);
    const choice = ui.sessionModelSnapshot("one", LINKED).acpCatalog!.choices[1]!;
    await ui.configureSessionModel("one", choice, undefined, LINKED);
    const Main = makeConversation(ui);
    const Other = makeConversation(ui);
    vi.useFakeTimers();
    try {
      render(<><Main active params={LINKED} updateParams={() => {}} /><Other active={false} params={LINKED} updateParams={() => {}} /></>);
      await act(async () => {});
      const baseline = calls(invoke, "models").length;
      for (let i = 0; i < 22; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(calls(invoke, "configure_model")).toHaveLength(1);
      expect(calls(invoke, "models").length - baseline).toBe(0);
      emit("session-stream", {
        session: "one",
        gateway: A,
        ...IDS,
        runtimeSessionId: IDS.sessionId,
        op: "session_model",
        runtimeId: initialCatalog.binding.runtimeId,
        catalog: {
          ...initialCatalog,
          revision: initialCatalog.revision + 1,
          configOptions: initialCatalog.configOptions.map((opt) =>
            opt.id === "provider-model" ? { ...opt, currentValue: choice.id } : opt,
          ),
          selectors: initialCatalog.selectors.map((sel) =>
            sel.id === "provider-model" ? { ...sel, currentValue: choice.id } : sel,
          ),
          configured: [{ configId: "provider-model", value: choice.id }],
          reportedActive: { kind: "configured", modelId: choice.id, source: "acp.config", observedAt: 102 },
        },
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      expect(ui.sessionModelSnapshot("one", LINKED).acpCatalog?.reported?.modelId).toBe(choice.id);
      expect(calls(invoke, "models").length - baseline).toBe(0);
    } finally { cleanup(); vi.useRealTimers(); }
  });
  it.each([false, true])("keeps a displayed model offer bound across a runtime replacement (%s)", async replace => {
    const payload = { ...modelCatalog, binding: { ...modelCatalog.binding, ...IDS } };
    const { ui, invoke } = await harness(A, payload);
    await mount(ui, LINKED);
    const trigger = await screen.findByRole("button", { name: "A" });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
    const choice = await screen.findByRole("menuitemcheckbox", { name: /B/ });
    if (replace) {
      await act(async () => { ui.sessionModels.replaceCatalog({ gateway: A, ...IDS },
        { ...payload, revision: payload.revision + 1, binding: { ...payload.binding, runtimeId: "new-native-runtime" } }); });
    }
    fireEvent.click(choice);
    await waitFor(() => {
      if (!replace) expect(calls(invoke, "configure_model")).toHaveLength(1);
      else expect(calls(invoke, "configure_model")).toHaveLength(0);
    });
    if (!replace) expect(calls(invoke, "configure_model")[0]).toMatchObject({ runtimeId: payload.binding.runtimeId, modelId: "m/b" });
  });

  it("opens native model choices in the shared picker without reading the workspace provider catalog", async () => {
    const { ui, invoke } = await harness(A, { ...modelCatalog, binding: { ...modelCatalog.binding, ...IDS } });
    await mount(ui, LINKED);
    const trigger = await screen.findByRole("button", { name: "A" });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
    expect(await screen.findByRole("menuitemcheckbox", { name: /B/ })).toBeTruthy();
    expect(calls(invoke, "models").every(args => args.expectedGatewayUrl === A)).toBe(true);
  });

  it.each([false, true])("loads the configured model before the picker opens (linked %s)", async linked => {
    const { ui, invoke } = await harness(A, {
      ...modelCatalog, binding: { ...modelCatalog.binding, ...IDS }, methods: [],
    });
    const Conversation = makeConversation(ui);
    render(<Conversation active params={linked ? LINKED : { mode: "session", target: "one" }} updateParams={() => {}} />);
    expect(await screen.findByText("A")).toBeTruthy();
    expect(calls(invoke, "models")).toEqual([
      { name: "one", ...IDS, gateway: A, expectedGatewayUrl: A },
    ]);
  });

  it.each([false, true])("loads native model choices while the mounted conversation does not own focus (linked %s)", async linked => {
    const { ui, invoke } = await harness(A, { ...modelCatalog, binding: { ...modelCatalog.binding, ...IDS } });
    const Conversation = makeConversation(ui);
    render(<Conversation active={false} params={linked ? LINKED : { mode: "session", target: "one" }} updateParams={() => {}} />);
    expect(await screen.findByRole("button", { name: "A" })).toBeTruthy();
    expect(calls(invoke, "models")).toEqual([{ name: "one", ...IDS, gateway: A, expectedGatewayUrl: A }]);
  });

  it("keeps pending model confirmation alive when focus belongs to the adjacent brief and settles on pushed session_model", async () => {
    const initialCatalog = { ...modelCatalog, binding: { ...modelCatalog.binding, ...IDS } };
    const { ui, invoke, emit } = await harness(A, initialCatalog);
    await ui.refreshSessionModelCatalog("one", LINKED);
    const choice = ui.sessionModelSnapshot("one", LINKED).acpCatalog!.choices[1]!;
    await ui.configureSessionModel("one", choice, undefined, LINKED);
    const Conversation = makeConversation(ui);
    render(<Conversation active={false} params={LINKED} updateParams={() => {}} />);
    await waitFor(() => expect(calls(invoke, "models").length).toBeGreaterThanOrEqual(1));
    expect(calls(invoke, "configure_model")).toHaveLength(1);
    expect(ui.sessionModelSnapshot("one", LINKED).nativeSwitch?.status).toBe("pending");
    const readsBeforePush = calls(invoke, "models").length;
    emit("session-stream", {
      session: "one",
      gateway: A,
      ...IDS,
      runtimeSessionId: IDS.sessionId,
      op: "session_model",
      runtimeId: initialCatalog.binding.runtimeId,
      catalog: {
        ...initialCatalog,
        revision: initialCatalog.revision + 1,
        configOptions: initialCatalog.configOptions.map((opt) =>
          opt.id === "provider-model" ? { ...opt, currentValue: choice.id } : opt,
        ),
        selectors: initialCatalog.selectors.map((sel) =>
          sel.id === "provider-model" ? { ...sel, currentValue: choice.id } : sel,
        ),
        configured: [{ configId: "provider-model", value: choice.id }],
        reportedActive: { kind: "configured", modelId: choice.id, source: "acp.config", observedAt: 102 },
      },
    });
    await waitFor(() => expect(ui.sessionModelSnapshot("one", LINKED).acpCatalog?.reported?.modelId).toBe(choice.id));
    expect(calls(invoke, "models")).toHaveLength(readsBeforePush);
  });

  it("carries the captured Gateway on history, queue and live reads, sends, steer and stop", async () => {
    const { ui, invoke } = await harness();
    await mount(ui, LINKED);
    await waitFor(() => expect(calls(invoke, "session_transcript").length).toBeGreaterThan(0));

    expect(calls(invoke, "session_transcript").every((args) => args.expectedGatewayUrl === A)).toBe(true);
    expect(calls(invoke, "queue_snapshot").every((args) => args.gateway === A)).toBe(true);
    expect(calls(invoke, "observe_tail").every((args) => args.gateway === A)).toBe(true);
    expect(screen.queryByTestId("nexus-linked-source-unavailable")).toBeNull();

    const linked = { ...IDS, gatewayUrl: A };
    await ui.send("session", "one", "hello", { clientMessageId: "m1", sessionAuthority: linked });
    await ui.steerSession("one", "redirect", "m2", linked);
    await ui.interruptSession("one", "m3", linked);
    expect(calls(invoke, "prompt").map((args) => args.expectedGatewayUrl)).toEqual([A]);
    expect(calls(invoke, "steer").map((args) => args.expectedGatewayUrl)).toEqual([A]);
    expect(calls(invoke, "interrupt").map((args) => args.expectedGatewayUrl)).toEqual([A]);
  });

  it("sends from the composer with the captured Gateway", async () => {
    const { ui, invoke } = await harness();
    await mount(ui, LINKED);
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "from the composer" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(calls(invoke, "prompt")).toHaveLength(1));
    expect(calls(invoke, "prompt")[0]).toMatchObject({ ...IDS, expectedGatewayUrl: A, message: "from the composer" });
  });
});

describe("linked session pane while connected to another Gateway", () => {
  it("shows the linked-elsewhere state and makes no history, live or send request", async () => {
    const { ui, invoke } = await harness(B);
    await mount(ui, LINKED);
    expect(screen.getByTestId("nexus-linked-source-unavailable").textContent).toBe(
      `This conversation is linked on another Gateway (${A}). Reconnect to that Gateway to use it.`,
    );
    for (const verb of ["session_transcript", "observe_tail", "queue_snapshot", "prompt", "steer", "models", "commands"]) {
      expect(calls(invoke, verb)).toEqual([]);
    }
    // The same name and even the same ids on the connected Gateway are never shown.
    expect(screen.queryByText(/from http/)).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(ui.activeLane()).toBeNull();
  });

  it("refuses a send for the captured lane without calling the backend", async () => {
    const { ui, invoke } = await harness(B);
    await expect(
      ui.send("session", "one", "hi", { clientMessageId: "m1", sessionAuthority: { ...IDS, gatewayUrl: A } }),
    ).rejects.toThrow(/linked on another Gateway/);
    expect(calls(invoke, "prompt")).toEqual([]);
  });
});

describe("linked session pane when the Gateway changes while it is open", () => {
  it("does not read the replacement Gateway from a retained linked pane (owner's witness)", async () => {
    const { ui, invoke, switchTo } = await harness();
    await mount(ui, LINKED);
    await waitFor(() => expect(calls(invoke, "session_transcript").length).toBeGreaterThan(0));
    invoke.mockClear();
    await switchTo(B);
    expect(
      calls(invoke, "session_transcript").filter((args) => args.expectedGatewayUrl !== A),
    ).toEqual([]);
  });

  it("stops the reader, drops a late history result and the composer, and never sends to the new Gateway", async () => {
    const { ui, invoke, backend, held, switchTo } = await harness();
    await mount(ui, LINKED);
    await screen.findByRole("textbox");
    await waitFor(() => expect(calls(invoke, "session_transcript").length).toBeGreaterThan(0));

    backend.holdTranscript = true;
    await act(async () => {
      void ui.bootstrapSession("one", IDS.sessionId, false, { ...IDS, gatewayUrl: A }).catch(() => undefined);
    });
    const lateReads = held.length;
    await switchTo(B);
    await act(async () => held.forEach((pending) => pending.resolve(undefined)));

    expect(screen.getByTestId("nexus-linked-source-unavailable")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText(`saved from ${B}`)).toBeNull();
    await waitFor(() =>
      expect(calls(invoke, "observe_stop")).toContainEqual(
        expect.objectContaining({ name: "one", ...IDS, gateway: A }),
      ),
    );
    expect(lateReads).toBeGreaterThanOrEqual(0);

    await expect(
      ui.send("session", "one", "during the switch", { clientMessageId: "m9", sessionAuthority: { ...IDS, gatewayUrl: A } }),
    ).rejects.toThrow(/linked on another Gateway/);
    expect(calls(invoke, "prompt")).toEqual([]);
    expect(calls(invoke, "session_transcript").filter((args) => args.expectedGatewayUrl === B)).toEqual([]);
  });

  it("resumes by reloading from the captured Gateway when it reconnects, never rebinding", async () => {
    const { ui, invoke, switchTo } = await harness();
    await mount(ui, LINKED);
    await screen.findByRole("textbox");
    await switchTo(B);
    expect(screen.getByTestId("nexus-linked-source-unavailable")).toBeTruthy();
    invoke.mockClear();
    await switchTo(A);
    await screen.findByRole("textbox");
    await waitFor(() => expect(calls(invoke, "session_transcript").length).toBeGreaterThan(0));
    expect(calls(invoke, "session_transcript").every((args) => args.expectedGatewayUrl === A)).toBe(true);
  });
});

describe("unbound session pane (no captured Gateway)", () => {
  it("still follows the connected Gateway as before", async () => {
    const { ui, invoke, switchTo } = await harness();
    await mount(ui, { mode: "session", target: "one", ...IDS });
    await waitFor(() => expect(calls(invoke, "session_transcript").length).toBeGreaterThan(0));
    expect(calls(invoke, "session_transcript")[0]).toMatchObject({ expectedGatewayUrl: A });
    expect(calls(invoke, "observe_tail")[0]).not.toHaveProperty("gateway");
    invoke.mockClear();
    await switchTo(B);
    expect(screen.queryByTestId("nexus-linked-source-unavailable")).toBeNull();
    await waitFor(() => expect(calls(invoke, "session_transcript").length).toBeGreaterThan(0));
    expect(calls(invoke, "session_transcript").every((args) => args.expectedGatewayUrl === B)).toBe(true);
  });
});

describe("project link open lands on the captured source", () => {
  const link: ProjectIntegrationRuntimeLink = {
    id: "link-one",
    project_id: "project-7",
    kind: "nexus-agent",
    source: A,
    target_id: IDS.agentId,
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: { label: "one" },
    provider_id: "lens.nexus",
    integration_id: "nexus",
  };

  it("opens a pane that goes unavailable, not rebound, after the Gateway moves", async () => {
    const { ui, switchTo } = await harness();
    const target = createProjectNexusIntegrationBinding(ui).open({
      projectId: "project-7",
      selectedId: "link-one",
      runtimeLinks: [link],
    });
    expect(target.params).toMatchObject({ mode: "session", ...IDS, gatewayUrl: A });
    await mount(ui, target.params);
    await screen.findByRole("textbox");
    await switchTo(B);
    expect(screen.getByTestId("nexus-linked-source-unavailable")).toBeTruthy();
  });
});

describe("the plugin's own thread open (not a project link)", () => {
  it("attaches canonical thread gatewayUrl and chatBinding matching Project Fleet", async () => {
    const { ui } = await harness();
    ui.openConversation("thread", "ops");
    const openSurface = (ui.ctx.nav.openSurface as ReturnType<typeof vi.fn>);
    expect(openSurface).toHaveBeenCalledTimes(1);
    expect(openSurface.mock.calls[0]![0]).toBe("nexus-conversation");
    expect(openSurface.mock.calls[0]![1]).toEqual({ mode: "thread", target: "ops", gatewayUrl: A });
    expect(openSurface.mock.calls[0]![2]).toMatchObject({
      title: "# ops",
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: { mode: "thread", gatewayUrl: A, target: "ops" },
      },
    });
  });
});
