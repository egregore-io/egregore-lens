// @vitest-environment jsdom
// Receiver source fencing for session panes opened with a captured Gateway
// (params.gatewayUrl): the pane stays on {gatewayUrl, agentId, sessionId}
// for history, live reads, sends and controls, and goes unavailable (not
// rebound) when the connected Gateway is a different one. Harness shape as
// in conversationProvenance.test.tsx: fake backend invoke, real NexusUi,
// real makeConversation.
import { Profiler } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { handDraftToSession, makeConversation } from "./components/Conversation";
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
  const backend = { gateway: initialGateway, holdTranscript: false, waitForAnswer: false, kept: null as unknown, says: {} as Record<string, unknown> };
  const held: Pending[] = [];
  // The SAME agent name and ids exist on both Gateways.
  const roster = { members: [{ name: "one", ...IDS, agent: "claude", presence: "online" }] };
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    if (verb === "status") {
      return { configured: true, connected: !!backend.gateway, writeAuthenticated: true, gatewayUrl: backend.gateway, recordingMode: "gateway", ...backend.says };
    }
    if (verb === "members") return roster;
    if (verb === "threads") return { threads: [] };
    if (verb === "chat_cache_read" && backend.kept) return {
      kind: args?.kind, conversationKey: args?.conversationKey, target: "one", updatedAt: 1, messages: backend.kept,
      viewer: { gatewayUrl: A, localOperatorName: "me", localOperatorProject: "default" },
    };
    if (verb === "models") return models ?? {};
    if (verb === "configure_model") return { status: "acknowledged", method: "session/set_config_option", catalog: null };
    if (verb === "observe_tail") {
      if (backend.waitForAnswer) return { events: [], turnActive: false };
      return { events: [{ id: `live-${backend.gateway}`, role: "agent", when: 2, text: `live from ${backend.gateway}` }], turnActive: false };
    }
    if (verb === "queue_snapshot") return { target: "one", sessionId: IDS.sessionId, commands: [], seq: 0, revision: 0 };
    if (verb === "session_transcript") {
      const page = { events: [{ id: `saved-${backend.gateway}`, role: "agent", when: 1, text: backend.waitForAnswer ? "First answer" : `saved from ${backend.gateway}` }] };
      if (backend.holdTranscript) return new Promise((resolve) => held.push({ resolve: value => resolve(value ?? page) }));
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
  it("replaces a display-only assistant preview with one actionable message in the same paint", async () => {
    const { ui, emit } = await harness();
    const Conversation = makeConversation(ui);
    const lane = { session: "one", gateway: A, ...IDS, runtimeSessionId: IDS.sessionId };
    const paints: number[] = [];
    let swapping = false;
    const { container } = render(
      <Profiler id="session" onRender={() => {
        if (swapping) paints.push((document.body.textContent ?? "").split("Early reply").length - 1);
      }}>
        <Conversation params={LINKED} active updateParams={() => {}} />
      </Profiler>,
    );
    // Markdown renders the URL as a separate link. Wait for the whole row.
    await waitFor(() => expect(container.querySelector(`[data-chat-row-id="live-${A}"]`)).toBeTruthy());
    const show = (preview: unknown) => act(() =>
      emit("session-stream", { ...lane, op: "text_preview", preview }));
    show({ id: "part-1", offset: 0, delta: "Early **reply**" });
    const provisional = await waitFor(() => {
      const node = container.querySelector("[data-assistant-preview]");
      expect(node?.querySelector(".lens-chat-assistant-bounds strong")?.textContent).toBe("reply");
      return node!;
    });
    expect(provisional.hasAttribute("inert")).toBe(true);
    expect(provisional.querySelector("button, [data-chat-row-id]")).toBeNull();
    expect(ui.sessionConversationRows("one", "me", LINKED).some(row => row.body.includes("Early"))).toBe(false);
    show({ id: "part-1", messageId: "answer" });
    const answerRow = { id: "answer", messageId: "answer", role: "agent", when: 3 };
    const initialTurnCount = container.querySelectorAll("[data-lens-copilot-messages] .lens-copilot__turn").length;
    swapping = true;
    act(() => emit("session-stream", { ...lane, op: "upsert", row: { ...answerRow, text: "" } }));
    await waitFor(() => expect(ui.sessionConversationRows("one", "me", LINKED)
      .some(row => row.messageId === "answer")).toBe(true));
    expect(container.contains(provisional)).toBe(true);
    expect(container.querySelectorAll("[data-lens-copilot-messages] .lens-copilot__turn")).toHaveLength(initialTurnCount);
    act(() => emit("session-stream", {
      ...lane, op: "append_text", rowId: "answer", delta: "Early **reply**",
    }));
    await waitFor(() => expect(container.contains(provisional)).toBe(false));
    const answer = screen.getByText("reply").closest("[data-chat-row-id]");
    expect(answer?.querySelector(".lens-chat-action-row button")).toBeTruthy();
    expect(answer?.closest("[data-turn-enter]")).toBeNull();
    expect(paints.length).toBeGreaterThan(0);
    expect(new Set(paints)).toEqual(new Set([1]));
  });

  it("keeps the first Send cue and project row until the agent answers without inventing a turn", async () => {
    const { ui, backend, held } = await harness();
    backend.waitForAnswer = backend.holdTranscript = true;
    const when = Date.now();
    ui.rememberFirstMessage("one", LINKED, { prompt: "Hello", text: "Hello", when });
    handDraftToSession(ui, LINKED, "", null, true, true, { program: "Claude Code", when });
    vi.spyOn(ui, "consumeDraftTransferForSession").mockReturnValue(true);
    await mount(ui, LINKED);
    await waitFor(() => expect(held.length).toBeGreaterThan(0));
    expect(screen.getByText("Working")).toBeTruthy();
    expect(screen.getByText("No project")).toBeTruthy();
    expect(screen.queryByText("Model not reported")).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    await act(async () => { for (const request of held) request.resolve(null); });
    await screen.findByText("First answer");
    expect(screen.queryByText("Model not reported")).toBeNull();
    expect(screen.queryByText("Working")).toBeNull();
  });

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
      // Model-switch confirmation is push-driven; advancing timers must not poll models.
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
      "This chat belongs to another Nexus on this computer. Connect to that one to go on.",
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

it.each(["saved", "empty", "never"])("waits for restored local history after the roster arrives (%s)", async result => {
  const { ui, backend, held } = await harness();
  backend.waitForAnswer = backend.holdTranscript = true;
  vi.useFakeTimers();
  try {
    const { container } = await mount(ui, LINKED);
    await act(async () => vi.advanceTimersByTimeAsync(result === "never" ? 60_000 : 15_000));
    expect(held.length).toBeGreaterThan(0);
    expect(container.querySelector("[data-lens-opening-pending][data-lens-opening-starting] .lens-chat-skeleton-shell")).toBeTruthy();
    expect(container.textContent).not.toMatch(/Start with an instruction|Model not reported/);
    if (result === "never") return;
    await act(async () => {
      held.forEach(request => request.resolve(result === "empty" ? { events: [] } : null));
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(container.querySelector("[data-lens-opening-pending]")).toBeNull();
    expect(container.textContent).toContain(result === "empty" ? "Start with an instruction." : "First answer");
  } finally {
    vi.useRealTimers();
  }
});

function mountOpening() {
  const opening = document.createElement("div");
  opening.dataset.lensOpening = "later";
  document.body.append(opening);
  disposers.push(() => opening.remove());
}

it("skips desktop chat_cache_read during startup and preserves typed draft across live PACT hydration", async () => {
  mountOpening();
  vi.stubGlobal("lensElectron", {
    onNexusStatus: () => () => {}, getNexusStatus: async () => ({ ownership: "supervised", state: "starting", bundledGatewayUrl: A }),
  });
  const { ui, backend, held, switchTo } = await harness("");
  backend.waitForAnswer = backend.holdTranscript = true;
  backend.kept = [{ key: "kept", author: "one", authorKind: "claude", sessionId: IDS.sessionId, mine: false, when: 1, body: "Stored answer", messageId: "saved" }];
  const { container } = await mount(ui, LINKED);
  await act(async () => { await Promise.resolve(); });
  // Desktop does not paint stale localChatCache rows before live PACT arrives, while still letting the operator type.
  expect(screen.queryByText("Stored answer")).toBeNull();
  const box = screen.getByRole<HTMLTextAreaElement>("textbox");
  box.focus();
  fireEvent.change(box, { target: { value: "half a sentence" } });
  box.setSelectionRange(5, 5);

  await switchTo(A);
  await waitFor(() => expect(held.length).toBeGreaterThan(0));
  expect(screen.queryByText("Stored answer")).toBeNull();

  await act(async () => { for (const request of held) request.resolve(null); });
  await screen.findByText("First answer");
  await waitFor(() => expect(container.querySelector(".lens-chat-still")).toBeNull());
  expect(screen.queryByText("Stored answer")).toBeNull();
  const live = screen.getByRole<HTMLTextAreaElement>("textbox");
  expect([live.value, live.selectionStart, document.activeElement === live]).toEqual(["half a sentence", 5, true]);
});

it("lets the desktop opening reveal a failed history read without claiming the chat is empty", async () => {
  mountOpening();
  const { ui, backend, held } = await harness();
  backend.waitForAnswer = backend.holdTranscript = true;
  await mount(ui, LINKED);
  expect(document.querySelector("[data-lens-opening-pending]")).toBeTruthy();
  expect(held.length).toBeGreaterThan(0);
  await act(async () => {
    held.forEach(request => request.resolve(Promise.reject(new Error("History read failed"))));
  });
  expect(document.querySelector("[data-lens-opening-pending]")).toBeNull();
  expect(document.querySelector('[data-lens-opening-chat="ready"]')).toBeTruthy();
  expect(document.querySelector(".lens-chat-skeleton-shell")).toBeNull();
  expect(document.body.textContent).not.toContain("Start with an instruction.");
});

it("keeps a quiet composer only for a supervised local chat until health or failure", async () => {
  mountOpening();
  let emit!: (s: unknown) => void;
  let finish!: () => void;
  const restartNexus = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const getNexusStatus = vi.fn(async () => ({ ownership: "supervised", state: "starting" }));
  vi.stubGlobal("lensElectron", {
    onNexusStatus(fn: typeof emit) { emit = fn; return () => {}; },
    getNexusStatus, restartNexus,
  });
  const { ui, invoke, backend } = await harness("");
  await mount(ui, LINKED);
  expect(screen.getByRole("textbox").closest("[data-lens-opening-starting]")).toBeTruthy();
  expect(document.querySelector(".lens-chat-skeleton-shell")).toBeTruthy();
  expect(document.body.textContent).toContain("Loading model…");
  expect(document.body.textContent).not.toMatch(/Start with an instruction|Model not reported/);
  expect(screen.queryByText(/Starting|Working/)).toBeNull();
  expect(screen.queryByText(/127\.0\.0\.1/)).toBeNull();
  await mount(ui, { ...LINKED, gatewayUrl: "https://other.example" });
  expect(screen.getByText(/other\.example/)).toBeTruthy();
  getNexusStatus.mockResolvedValue({ownership: "supervised", state: "failed"});
  act(() => emit({ ownership: "supervised", state: "failed" }));
  expect(screen.getByText(/couldn’t reconnect/)).toBeTruthy();
  expect(document.querySelector("[data-lens-opening-pending]")).toBeNull();
  expect(document.querySelector('[data-lens-opening-chat="ready"]')).toBeTruthy();
  expect(document.body.textContent).not.toContain("Start with an instruction.");
  expect(calls(invoke, "session_transcript")).toHaveLength(0);
  backend.gateway = A;
  const retry = screen.getByRole("button", {name: "Try again"}) as HTMLButtonElement;
  fireEvent.click(retry);
  await waitFor(() => expect(restartNexus).toHaveBeenCalledWith("restore-retry"));
  expect(retry.disabled).toBe(true);
  fireEvent.click(retry);
  expect(restartNexus).toHaveBeenCalledTimes(1);
  await act(async () => finish());
  await waitFor(() => expect(calls(invoke, "session_transcript").length).toBeGreaterThan(0));
});

it.each(["unhealthy", "failed", "healthy"])("waits for a known bundled origin even when adopted (%s)", async state => {
  vi.stubGlobal("lensElectron", {
    onNexusStatus: () => () => {},
    getNexusStatus: async () => ({ ownership: "adopted", state, bundledGatewayUrl: A }),
  });
  const { ui } = await harness("");
  await mount(ui, LINKED);
  expect(screen.getByRole("textbox").closest("[data-lens-opening-starting]")).toBeTruthy();
  await mount(ui, { ...LINKED, gatewayUrl: B });
  expect(screen.getByText(/couldn’t reconnect/)).toBeTruthy();
  expect(screen.queryByText(/7777|8888|Gateway/)).toBeNull();
});

it("keeps a chat that was live, and what is sent meanwhile, while Nexus restarts on its own", async () => {
  const { ui, invoke, switchTo } = await harness();
  await mount(ui, LINKED);
  const answer = () => document.querySelector(`[data-reading-row="saved-${A}"]`);
  await waitFor(() => expect(answer()).toBeTruthy());
  fireEvent.change(await screen.findByRole("textbox"), { target: { value: "half a sentence" } });
  await switchTo("");
  expect(screen.getByText("Nexus is restarting, one moment")).toBeTruthy();
  expect(answer()).toBeTruthy();
  expect(screen.queryByTestId("nexus-linked-source-unavailable")).toBeNull();
  expect(document.body.textContent).not.toMatch(/Gateway|which is not connected/);
  expect(screen.getByDisplayValue("half a sentence")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "sent while away" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText("sent while away")).toBeTruthy();
  expect(calls(invoke, "prompt")).toEqual([]);
  await switchTo(A);
  await waitFor(() => expect(calls(invoke, "prompt")).toHaveLength(1));
  expect(calls(invoke, "prompt")[0]).toMatchObject({ ...IDS, expectedGatewayUrl: A, message: "sent while away" });
  expect(screen.queryByText("Nexus is restarting, one moment")).toBeNull();
});

it("keeps what is written while Nexus names nobody for a moment, or is reached another way", async () => {
  const person = { localOperatorName: "me", localOperatorProject: "default" };
  const { ui, backend, switchTo } = await harness("");
  backend.says = person;
  await switchTo(A);
  await mount(ui, LINKED);
  fireEvent.change(await screen.findByRole("textbox"), { target: { value: "half a sentence" } });
  for (const says of [
    { ...person, writeAuthenticated: false },
    { connected: false },
    { ...person, gatewayUrl: "bridge://local", localGatewayUrl: A, recordingMode: "bridge" },
    person,
  ]) {
    backend.says = says;
    await switchTo(A);
    expect(screen.getByDisplayValue("half a sentence")).toBeTruthy();
  }
  for (const mismatch of [
    { localOperatorName: "somebody else", localOperatorProject: null },
    { localOperatorName: null, localOperatorProject: "other" },
    { ...person, localOperatorName: "somebody else" },
  ]) {
    backend.says = person;
    await switchTo(A);
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "half a sentence" } });
    backend.says = mismatch;
    await switchTo(A);
    expect(screen.queryByDisplayValue("half a sentence")).toBeNull();
  }
});

it("a chat of another computer says which one is away", async () => {
  const { ui } = await harness();
  await mount(ui, { ...LINKED, gatewayUrl: "https://harbour.example" });
  expect(screen.getByTestId("nexus-linked-source-unavailable").textContent).toBe(
    "This chat runs on harbour.example, which is not connected. Connect to it to go on.");
});

it("lets a silent local Gateway recover on demand without starting a process", async () => {
  const { ui, backend, invoke } = await harness("");
  await mount(ui, LINKED);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(calls(invoke, "session_transcript")).toHaveLength(0);
  backend.gateway = A;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(calls(invoke, "session_transcript").length).toBeGreaterThan(0));
  expect(screen.queryByText("Try again")).toBeNull();
  expect(calls(invoke, "prompt")).toHaveLength(0);
});

it("bounds supervised startup even with repeated starting events and returns held sends to the draft", async () => {
  vi.useFakeTimers();
  try {
    let emit!: (s: unknown) => void;
    const startup = { ownership: "supervised", state: "starting", bundledGatewayUrl: A };
    vi.stubGlobal("lensElectron", {
      onNexusStatus(fn: typeof emit) { emit = fn; return () => {}; },
      getNexusStatus: async () => startup,
    });
    const { ui, invoke } = await harness("");
    await mount(ui, LINKED);
    await act(async () => { await vi.advanceTimersByTimeAsync(8500); });
    expect(screen.getByText(/still connecting to Nexus/)).toBeTruthy();
    expect(screen.queryByText("Try again")).toBeNull();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(112000); emit(startup); });
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.getByDisplayValue("draft")).toBeTruthy();
    expect(calls(invoke, "prompt")).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});

it("holds local restore sends in order until the exact session is back", async () => {
  vi.stubGlobal("lensElectron", {
    onNexusStatus: () => () => {},
    getNexusStatus: async () => ({ ownership: "supervised", state: "starting", bundledGatewayUrl: A }),
  });
  const { ui, invoke, switchTo } = await harness("");
  await mount(ui, LINKED);
  const input = screen.getByRole("textbox");
  fireEvent.paste(input, {clipboardData: {files:[new File(["x"], "image.png", {type:"image/png"})]}});
  expect(await screen.findByText("Attachments are available when the chat reconnects.")).toBeTruthy();
  for (const message of ["first", "second"]) {
    fireEvent.change(input, { target: { value: message } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText(message);
  }
  expect(screen.getByText(/^Not sent yet/)).toBeTruthy();
  expect(calls(invoke, "prompt")).toEqual([]);
  fireEvent.change(input, { target: { value: "keep this draft" } });
  await switchTo(A);
  await waitFor(() => expect(calls(invoke, "prompt")).toHaveLength(2));
  expect(calls(invoke, "prompt")).toMatchObject(["first", "second"].map(message => ({
    ...IDS, expectedGatewayUrl: A, message,
  })));
  expect(screen.getByDisplayValue("keep this draft")).toBeTruthy();
});

it("goes on holding what was sent when Nexus is up at a start but does not answer yet", async () => {
  vi.useFakeTimers();
  try {
    let emit!: (status: unknown) => void;
    const status = { ownership: "supervised", state: "starting", bundledGatewayUrl: A };
    vi.stubGlobal("lensElectron", { onNexusStatus(fn: typeof emit) { emit = fn; return () => {}; }, getNexusStatus: async () => status });
    const { ui, backend, invoke, switchTo } = await harness("");
    await mount(ui, LINKED);
    for (const message of ["first", "second"]) {
      fireEvent.change(screen.getByRole("textbox"), { target: { value: message } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    }
    backend.says = { connected: false, gatewayUrl: A };
    // Longer than the time in which a start explains everything.
    await act(async () => { emit({ ...status, state: "healthy" }); await vi.advanceTimersByTimeAsync(30_000); });
    expect(screen.getByText("first")).toBeTruthy();
    expect(screen.queryByDisplayValue(/first/)).toBeNull();
    backend.says = {};
    await act(async () => { await switchTo(A); await vi.advanceTimersByTimeAsync(5_000); });
    expect(calls(invoke, "prompt").map((call) => call.message)).toEqual(["first", "second"]);
  } finally { vi.useRealTimers(); }
});

it("releases a chat whose history was read after its own first load had ended", async () => {
  vi.stubGlobal("lensElectron", {
    onNexusStatus: () => () => {},
    getNexusStatus: async () => ({ ownership: "supervised", state: "starting", bundledGatewayUrl: A }),
  });
  const { ui, invoke, switchTo } = await harness("");
  vi.spyOn(ui, "bootstrapSession").mockResolvedValue();
  vi.spyOn(ui, "retainSessionObserver").mockReturnValue(() => {});
  vi.spyOn(ui, "canUseBridgeHistory").mockReturnValue(true);
  let read = false;
  vi.spyOn(ui.bridgeHistory, "isActive").mockReturnValue(true);
  vi.spyOn(ui.bridgeHistory, "sessionState").mockImplementation(() => ({
    retrying: false, status: read ? "ready" : "loading", error: null, olderError: null, olderErrorReason: null,
    walError: null, hasMore: false, loadingOlder: false, bootId: "b", recordingSource: read ? "pact" : null,
    recordingSourceVersion: null, recordingSegmentId: null, sourceNotice: null, sourceNoticeKey: null,
    pactSourceUnavailable: false,
  }));
  localStorage.setItem("lens.bridge.history", "1");
  try {
    await mount(ui, LINKED);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "waits its turn" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("waits its turn");
    await switchTo(A);
    expect(screen.getByText(/^Not sent yet/)).toBeTruthy();
    expect(calls(invoke, "prompt")).toEqual([]);
    const lane = ui.sessionLaneKey(LINKED.target, { ...IDS, gatewayUrl: A });
    const arrives = () => act(async () => ui.bridgeLive.notifySessionExternal(IDS.agentId, IDS.sessionId));
    read = true;
    await arrives();
    await waitFor(() => expect(ui.hasSessionHydrated(lane, true)).toBe(true));
    await waitFor(() => expect(calls(invoke, "prompt")).toHaveLength(1));
    expect(calls(invoke, "prompt")[0]).toMatchObject({ ...IDS, message: "waits its turn" });
    expect(screen.queryByText(/^Not sent yet/)).toBeNull();
    act(() => {
      (ui as unknown as { clearKeptSessions(): void }).clearKeptSessions();
    });
    await arrives();
    await waitFor(() => expect(ui.hasSessionHydrated(lane, true)).toBe(true));
  } finally {
    localStorage.removeItem("lens.bridge.history");
  }
});

it("never transfers restore sends to a different Gateway with identical agent IDs", async () => {
  vi.stubGlobal("lensElectron", {
    onNexusStatus: () => () => {},
    getNexusStatus: async () => ({ ownership: "supervised", state: "starting", bundledGatewayUrl: A }),
  });
  const { ui, invoke, switchTo } = await harness("");
  await mount(ui, LINKED);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "stay here" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await screen.findByText("stay here");
  await switchTo(B);
  expect(screen.getByTestId("nexus-linked-source-unavailable")).toBeTruthy();
  await switchTo(A);
  expect(calls(invoke, "prompt")).toHaveLength(0);
});

it("does not paint stale localChatCache rows on desktop restore before live history arrives", async () => {
  vi.useFakeTimers();
  try {
    vi.stubGlobal("lensElectron", {
      onNexusStatus: () => () => {},
      getNexusStatus: async () => ({ ownership: "supervised", state: "starting", bundledGatewayUrl: A }),
    });
    const { ui } = await harness("");
    const cachedRow = {
      key: "cached-1",
      author: "Coordinator",
      authorKind: "claude" as const,
      sessionId: IDS.sessionId,
      mine: false,
      summary: "",
      presence: "online",
      currentWork: null,
      model: null,
      when: 1_798_000_000_000,
      body: "Older cached reply",
    };
    const cacheEntry = {
      cached: true as const,
      kind: "session" as const,
      conversationKey: `session:${IDS.sessionId}`,
      target: "Coordinator",
      agentId: IDS.agentId,
      sessionId: IDS.sessionId,
      updatedAt: 1_798_000_000_000,
      viewer: { gatewayUrl: A, localOperatorName: "fixture", localOperatorProject: "default" },
      messages: [cachedRow],
    };
    const peekSpy = vi.spyOn(ui, "peekLocalChatCache").mockReturnValue(cacheEntry);
    const readSpy = vi.spyOn(ui, "readLocalChatCache").mockResolvedValue(cacheEntry);
    await mount(ui, LINKED);
    expect(peekSpy).not.toHaveBeenCalled();
    expect(readSpy).not.toHaveBeenCalled();
    expect(screen.queryByText("Older cached reply")).toBeNull();
    expect(screen.queryByTestId("nexus-cached-history-banner")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
