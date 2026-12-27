// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { logInteraction } from "@/lib/interactionLog";
import { toast } from "@/stores/toasts";
import type { ChatModelOptions, ChatProfileAddOnCapability } from "@/ui/workbench/contracts";
import headedCatalog from "../../../../../plugins/lens.nexus/tests/fixtures/session-model-catalog-r8a.json";
import { createNexusSessionModelProfile } from "../../../../../plugins/lens.nexus/ui/chatContract";
import { NexusSessionModelState } from "../../../../../plugins/lens.nexus/ui/sessionModelState";
import { NativeModelSwitchOutcomeError } from "../../../../../plugins/lens.nexus/ui/runtime";
import type { NativeChoice } from "../../../../../plugins/lens.nexus/ui/acpModelCatalog";
import { ChatContractProvider } from "../chatContractContext";
import { ComposerInBar as ComposerInput, describeDesigns } from "@/testing/composerDesigns";
import { PhoneTitleSlot } from "@/ui/workbench/frame/phoneTitleSlot";
import { SurfaceFrameContext } from "@/ui/workbench/frame/surfaceHeader";

vi.mock("@/lib/interactionLog", { spy: true });
vi.mock("@/stores/toasts", { spy: true });
vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => null }));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: vi.fn().mockResolvedValue({ groups: [] }) }),
}));

function buildContract(
  profile: Partial<ChatProfileAddOnCapability>,
  identity?: Partial<Parameters<ReturnType<typeof createChatPlaneContract>["buildConversation"]>[0]["identity"]>,
) {
  return createChatPlaneContract().buildConversation({
    identity: { chatId: "model-options", scope: "primary", ...identity },
    transcript: { messages: [], rows: [] },
    composer: { submit: vi.fn() },
    addOns: {
      commands: { label: "Commands for triage", items: [{ name: "compact", description: "Swap the conversation so far for a summary" }] },
      profile: {
        activeModel: { provider: "gpt-5.5", reasoningEffort: "auto" },
        activeProfile: null, apiMode: "stream",
        listModelGroups: async () => [{ provider: "gpt-5.5", available: true, models: [{ id: "gpt-5.5", label: "GPT-5.5", model: "gpt-5.5" }] }],
        refreshProfiles() {}, setApiMode() {}, setModel() {}, switchProfile() {},
        presentation: { label: "GPT-5.5", title: "Configured GPT-5.5.", readOnly: false },
        ...profile,
      },
    },
  });
}

function composer(
  profile: Partial<ChatProfileAddOnCapability>,
  identity?: Partial<Parameters<ReturnType<typeof createChatPlaneContract>["buildConversation"]>[0]["identity"]>,
) {
  const contract = buildContract(profile, identity);
  const view = render(
    <ChatContractProvider contract={contract}>
      <div data-testid="composer-frame"><ComposerInput /></div>
    </ChatContractProvider>,
  );
  return {
    ...view,
    rerenderProfile(
      nextProfile: Partial<ChatProfileAddOnCapability>,
      nextIdentity?: Partial<Parameters<ReturnType<typeof createChatPlaneContract>["buildConversation"]>[0]["identity"]>,
    ) {
      view.rerender(
        <ChatContractProvider contract={buildContract(nextProfile, nextIdentity ?? identity)}>
          <div data-testid="composer-frame"><ComposerInput /></div>
        </ChatContractProvider>,
      );
    },
  };
}

function openMenu() {
  const chip = screen.getByRole("button", { name: /GPT-5.5/ });
  fireEvent.pointerDown(chip, { button: 0, ctrlKey: false });
  fireEvent.click(chip);
}

const levels = (select = vi.fn()): ChatModelOptions => ({
  modelLabel: "GPT-5.5",
  controls: [
    { id: "effort", label: "Reasoning", role: "reasoning", current: "medium", select,
      choices: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }] },
    { id: "mode", label: "Mode", bindingKey: "rt-1", current: "default", select: vi.fn(),
      choices: [{ id: "default", label: "Default", description: "Ask before edits" }, { id: "plan", label: "Plan" }] },
  ],
});

describeDesigns("composer model options column", (design) => {
  afterEach(cleanup);

  it("dismisses a model warning on retry, send, close and timeout, without auto-retrying", async () => {
    const retrySelection = vi.fn().mockResolvedValue(undefined);
    const dismissSelectionError = vi.fn();
    const warning = (selectionErrorId: number) => ({ presentation: {
      title: "Configured GPT-5.5.", readOnly: false, selectionError: "Still on GPT-5.5.",
      selectionErrorId, retrySelection, dismissSelectionError,
    } });
    const view = composer(warning(1));
    expect(retrySelection).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retrySelection).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alert")).toBeNull();
    view.rerenderProfile(warning(2));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss model notice" }));
    expect(screen.queryByRole("alert")).toBeNull();
    view.rerenderProfile(warning(3));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Hello" } });
    await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
    expect(screen.queryByRole("alert")).toBeNull();
    vi.useFakeTimers();
    try {
      view.rerenderProfile(warning(4));
      act(() => { vi.advanceTimersByTime(7000); });
      view.rerenderProfile(warning(4));
      expect(screen.getByRole("alert")).toBeTruthy();
      act(() => { vi.advanceTimersByTime(1100); });
      expect(screen.queryByRole("alert")).toBeNull();
      expect(dismissSelectionError).toHaveBeenCalledTimes(4);
      const changed = { presentation: { ...warning(4).presentation, selectionErrorStatus: "unchanged" } };
      view.rerenderProfile(changed);
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Dismiss model notice" }));
      view.rerenderProfile(changed);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(retrySelection).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the phone identity in the header and moves live controls into its Agent sheet", async () => {
    document.documentElement.dataset.lensMobile = "true";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    const sheet = document.createElement("div");
    document.body.append(sheet);
    try {
      const select = vi.fn().mockRejectedValueOnce({ selectionFailure: "refused" }), onOpen = vi.fn();
      const agent = { open: vi.fn(), close: vi.fn(), target: null as HTMLElement | null };
      const contract = buildContract({ modelOptions: levels(select) });
      contract.core.composer.terminalDoor = { label: "Open triage's terminal", onOpen };
      const header = render(<PhoneTitleSlot surfaceId="chat" title="triage" agent={agent} />);
      render(<SurfaceFrameContext.Provider value={{ key: "chat", placement: "main", underAppHeader: true }}>
        <ChatContractProvider contract={contract}><ComposerInput /></ChatContractProvider>
      </SurfaceFrameContext.Provider>);
      expect(header.container.textContent).toBe("triage · GPT-5.5");
      expect(header.container.querySelectorAll("button")).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: /triage/ }));
      expect(agent.open).toHaveBeenCalledOnce();
      expect(screen.queryByRole("menu")).toBeNull();
      header.rerender(<PhoneTitleSlot surfaceId="chat" title="triage" agent={{ ...agent, target: sheet }} />);
      const slider = screen.getByRole("slider", { name: "Effort" });
      expect(sheet.contains(slider)).toBe(true);
      fireEvent.change(slider, { target: { value: "2" } });
      await waitFor(() => expect(select).toHaveBeenCalledExactlyOnceWith("high"));
      const refusal = await screen.findByRole("alert");
      expect(sheet.contains(refusal)).toBe(true);
      expect(refusal.textContent).toMatch(/effort change refused/i);
      expect(slider.getAttribute("aria-valuetext")).toBe("Medium");
      const picker = screen.getByRole("button", { name: /Model.*GPT/ });
      expect(sheet.contains(picker)).toBe(true);
      fireEvent.pointerDown(picker, { button: 0, ctrlKey: false });
      fireEvent.click(picker);
      const search = await screen.findByRole("textbox", { name: "Search models" });
      expect(document.querySelectorAll(".lens-effort-slider")).toHaveLength(1);
      fireEvent.keyDown(search, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      fireEvent.click(screen.getByRole("button", { name: "Open triage's terminal" }));
      expect(onOpen).toHaveBeenCalledExactlyOnceWith({ trusted: false });
      expect(agent.close).toHaveBeenCalledOnce();
      header.rerender(<PhoneTitleSlot surfaceId="other" title="other" />);
      expect(sheet.childElementCount).toBe(0);
    } finally {
      sheet.remove();
      delete document.documentElement.dataset.lensMobile;
      vi.unstubAllGlobals();
    }
  });

  it("keeps Add content, draft and Send in one phone row, with model and effort in the active header", async () => {
    document.documentElement.dataset.lensMobile = "true";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    try {
      const select = vi.fn();
      const onBrief = vi.fn();
      const contract = buildContract({ modelOptions: levels(select) });
      const header = render(<PhoneTitleSlot surfaceId="other" title="other" />);
      render(<SurfaceFrameContext.Provider value={{ key: "chat", placement: "main", underAppHeader: true }}>
        <ChatContractProvider contract={contract}><ComposerInput /></ChatContractProvider>
      </SurfaceFrameContext.Provider>);
      expect(header.container.textContent).toBe("");
      header.rerender(<PhoneTitleSlot surfaceId="chat" title="triage" onBrief={onBrief} />);
      expect(header.container.textContent).toBe("triage · GPT-5.5");
      const input = screen.getByRole("textbox") as HTMLTextAreaElement;
      expect(input.placeholder).toBe("Message triage");
      const row = input.closest(".lens-composer-chrome");
      const add = screen.getByRole("button", { name: "Add content" });
      expect(input.rows).toBe(1);
      expect(row?.contains(add)).toBe(true);
      expect(row?.contains(screen.getByRole("button", { name: "Send" }))).toBe(true);
      expect(row?.querySelectorAll("button")).toHaveLength(2);
      expect(screen.queryByTestId("composer-chip-effort")).toBeNull();
      fireEvent.change(input, { target: { value: "Still my draft" } });
      fireEvent.pointerDown(add, { button: 0, ctrlKey: false });
      const attachment = await screen.findByRole("menuitem", { name: "Add attachment" });
      expect(attachment.closest('[role="menu"]')?.textContent).not.toContain("GPT-5.5");
      fireEvent.keyDown(attachment, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      openMenu();
      expect(await screen.findByRole("menuitem", { name: "Agent brief" })).toBeTruthy();
      const effort = await screen.findByRole("slider", { name: "Effort" });
      fireEvent.pointerDown(effort, { pointerType: "touch", pointerId: 1 });
      fireEvent.change(effort, { target: { value: "0" } });
      fireEvent.change(effort, { target: { value: "2" } });
      expect(select).not.toHaveBeenCalled();
      fireEvent.pointerUp(effort, { pointerType: "touch", pointerId: 1 });
      await waitFor(() => expect(select).toHaveBeenCalledExactlyOnceWith("high"));
      expect(input.value).toBe("Still my draft");
      if (!screen.queryByRole("menu")) openMenu();
      fireEvent.click(await screen.findByRole("menuitem", { name: "Agent brief" }));
      expect(onBrief).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      openMenu();
      await screen.findByRole("menuitem", { name: "Agent brief" });
      header.rerender(<PhoneTitleSlot surfaceId="other" title="other" />);
      expect(header.container.textContent).toBe("");
      expect(screen.queryByRole("menu")).toBeNull();
      header.rerender(<PhoneTitleSlot surfaceId="chat" title="triage" />);
      expect(screen.queryByRole("menu")).toBeNull();
    } finally {
      delete document.documentElement.dataset.lensMobile;
      vi.unstubAllGlobals();
    }
  });

  it("shows a failed effort pick beside the slider and keeps the confirmed effort", async () => {
    const select = vi.fn().mockRejectedValueOnce(new Error("opaque backend detail"));
    composer({ modelOptions: levels(select) });
    openMenu();
    const slider = await screen.findByRole("slider", { name: "Effort" });
    fireEvent.change(slider, { target: { value: "2" } });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/effort/i);
    expect(alert.textContent).not.toContain("opaque backend detail");
    expect(slider.getAttribute("aria-valuetext")).toBe("Medium");
    fireEvent.change(slider, { target: { value: "2" } });
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("keeps a stale effort refusal in its own session", async () => {
    const select = vi.fn().mockRejectedValueOnce({ selectionFailure: "catalog_changed" });
    const view = composer({ modelOptions: levels(select) }, { sessionId: "first" });
    openMenu();
    fireEvent.change(await screen.findByRole("slider", { name: "Effort" }), { target: { value: "2" } });
    expect((await screen.findByRole("alert")).textContent).toMatch(/catalog changed/i);
    view.rerenderProfile({ modelOptions: levels() }, { sessionId: "second" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("names the current effort on the chip", () => {
    composer({ modelOptions: levels() });
    expect(screen.getByTestId("composer-chip-effort").textContent).toBe("Medium");
  });

  it("shows a wordless slider under the models and sends a pick", async () => {
    const select = vi.fn();
    composer({ modelOptions: levels(select) });
    openMenu();
    const panel = await screen.findByTestId("composer-model-options");
    // "Reasoning" reads as Effort; the mode reads as Permissions.
    expect(panel.textContent).toContain(design === "framed" ? "Thinking" : "Effort");
    const slider = screen.getByRole("slider", { name: "Effort" }) as HTMLInputElement;
    expect(slider.value).toBe("1");
    expect(slider.getAttribute("aria-valuetext")).toBe("Medium");
    const track = panel.querySelector(".lens-effort-track");
    expect(track?.children).toHaveLength(3);
    expect(track?.textContent).toBe("");
    expect(screen.queryByRole("menuitemradio", { name: "Medium" })).toBeNull();
    fireEvent.change(slider, { target: { value: "2" } });
    await waitFor(() => expect(select).toHaveBeenCalledWith("high"));
    if (design === "framed") expect(screen.getByRole("menuitemradio", { name: /^Ask first/ }).getAttribute("aria-checked")).toBe("true");
    else expect(screen.getByRole("menuitem", { name: "Permissions: Ask first" })).toBeTruthy();
  });

  it("splits plan out of the mode into its own switch", async () => {
    const options = levels();
    const select = vi.fn();
    composer({ modelOptions: { ...options, controls: [options.controls[0], { ...options.controls[1], select }] } });
    openMenu();
    const plan = await screen.findByRole("menuitemcheckbox", { name: "Plan mode" });
    expect(plan.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(plan);
    await waitFor(() => expect(select).toHaveBeenCalledWith("plan"));
  });

  it("shows a plan bar on the composer while plan mode is on, and Exit returns to the confirmed prior mode", async () => {
    const options = levels();
    const select = vi.fn();
    const view = composer({ modelOptions: { ...options, controls: [options.controls[0], { ...options.controls[1], current: "default", select }] } });
    view.rerenderProfile({ modelOptions: { ...options, controls: [options.controls[0], { ...options.controls[1], current: "plan", select }] } });
    expect(screen.getByTestId("composer-plan-bar").textContent).toContain("Plan mode");
    // The chip stays model and effort only: plan is a composer state.
    expect(screen.getByRole("button", { name: /GPT-5.5/ }).textContent).not.toContain("Plan");
    fireEvent.click(screen.getByRole("button", { name: design === "framed" ? "Leave" : "Exit" }));
    await waitFor(() => expect(select).toHaveBeenCalledWith("default"));
  });

  it("does not silently choose Auto when Exit is clicked without a confirmed prior non-plan mode", async () => {
    const select = vi.fn();
    composer({
      modelOptions: {
        modelLabel: "GPT-5.5",
        controls: [{
          id: "mode", label: "Mode", current: "plan", select,
          choices: [
            { id: "auto", label: "Auto" },
            { id: "plan", label: "Plan" },
            { id: "manual", label: "Manual" },
          ],
        }],
      },
    });
    expect(screen.getByTestId("composer-plan-bar").textContent).toContain("Plan mode");
    fireEvent.click(screen.getByRole("button", { name: design === "framed" ? "Leave" : "Exit" }));
    expect(select).not.toHaveBeenCalled();
    await screen.findByTestId("composer-model-options");
    expect(screen.getByRole("menuitemcheckbox", { name: "Plan mode" }).getAttribute("aria-disabled")).toBe("true");
  });

  it("requires an explicit choice on Exit after the confirmed prior mode is removed or session identity changes", async () => {
    const select = vi.fn();
    const choicesWithAccept = [
      { id: "auto", label: "Auto" },
      { id: "accept_edits", label: "Accept edits" },
      { id: "plan", label: "Plan" },
    ];
    const view = composer(
      { modelOptions: { controls: [{ id: "mode", label: "Mode", bindingKey: "rt-one", current: "accept_edits", select, choices: choicesWithAccept }] } },
      { sessionId: "s_one" },
    );
    view.rerenderProfile(
      { modelOptions: { controls: [{ id: "mode", label: "Mode", bindingKey: "rt-one", current: "plan", select, choices: choicesWithAccept }] } },
      { sessionId: "s_one" },
    );
    // Changing session identity invalidates the prior mode from s_one.
    view.rerenderProfile(
      { modelOptions: { controls: [{ id: "mode", label: "Mode", bindingKey: "rt-one", current: "plan", select, choices: choicesWithAccept }] } },
      { sessionId: "s_two" },
    );
    fireEvent.click(screen.getByRole("button", { name: design === "framed" ? "Leave" : "Exit" }));
    expect(select).not.toHaveBeenCalled();
    await screen.findByTestId("composer-model-options");
  });

  it("does not restore a prior permission from a different model runtime bindingKey or without a bindingKey", async () => {
    const selectA = vi.fn();
    const selectB = vi.fn();
    const modeChoices = [
      { id: "auto", label: "Auto" },
      { id: "plan", label: "Plan" },
      { id: "manual", label: "Manual" },
    ];
    const identity = { chatId: "same-chat", sessionId: "s_same", sourceKey: "gw|a|s_same" };
    const view = composer(
      {
        modelOptions: {
          controls: [{ id: "mode", label: "Mode", bindingKey: "rt-a", current: "auto", select: selectA, choices: modeChoices }],
        },
      },
      identity,
    );
    // Same mounted chat/session/sourceKey, replaced by runtime B in Plan mode.
    view.rerenderProfile(
      {
        modelOptions: {
          controls: [{ id: "mode", label: "Mode", bindingKey: "rt-b", current: "plan", select: selectB, choices: modeChoices }],
        },
      },
      identity,
    );
    fireEvent.click(screen.getByRole("button", { name: design === "framed" ? "Leave" : "Exit" }));
    expect(selectA).not.toHaveBeenCalled();
    expect(selectB).not.toHaveBeenCalled();
    await screen.findByTestId("composer-model-options");

    // Without any bindingKey on the mode control, prior non-plan evidence is not retained across reads.
    cleanup();
    const selectNoBind = vi.fn();
    const viewNoBind = composer(
      { modelOptions: { controls: [{ id: "mode", label: "Mode", current: "auto", select: selectNoBind, choices: modeChoices }] } },
      identity,
    );
    viewNoBind.rerenderProfile(
      { modelOptions: { controls: [{ id: "mode", label: "Mode", current: "plan", select: selectNoBind, choices: modeChoices }] } },
      identity,
    );
    fireEvent.click(screen.getByRole("button", { name: design === "framed" ? "Leave" : "Exit" }));
    expect(selectNoBind).not.toHaveBeenCalled();
    await screen.findByTestId("composer-model-options");
  });

  it("enforces nativeBindingId incarnation proof across the real Nexus wire parser and option projector", async () => {
    const wireTarget = { gateway: "http://gateway", agentId: "a_agy", sessionId: "s_shared" };
    const makePayload = (revision: number, modeValue: string, bindingId?: string) => ({
      version: 1,
      binding: { agentId: "a_agy", runtimeId: "s_shared", sessionId: "s_shared" },
      backend: "acp",
      revision,
      availability: "available",
      reason: null,
      selectors: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }] }],
      configured: [{ configId: "model", value: "m1" }],
      configOptions: [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }] },
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: modeValue,
          options: [
            { value: "auto", name: "Auto" },
            { value: "plan", name: "Plan" },
            { value: "manual", name: "Manual" },
          ],
        },
      ],
      reportedActive: null,
      methods: ["session/set_config_option"],
      ...(bindingId ? { modelSwitch: { bindingId } } : {}),
    });
    const projectWire = (
      store: NexusSessionModelState,
      payload: ReturnType<typeof makePayload>,
      configureOption: NonNullable<Parameters<typeof createNexusSessionModelProfile>[0]["configureOption"]>,
    ) => {
      store.replaceCatalog(wireTarget, payload);
      const snapshot = store.getSnapshot(wireTarget);
      const projected = createNexusSessionModelProfile({
        snapshot,
        refreshCatalog: async () => snapshot,
        readSnapshot: () => snapshot,
        setDesired: vi.fn(),
        configureNative: vi.fn(),
        configureOption,
      });
      return { presentation: projected.presentation, modelOptions: projected.modelOptions };
    };
    const identity = { chatId: "wire-chat", agentId: "a_agy", sessionId: "s_shared", sourceKey: "gw|a_agy|s_shared" };

    // 1. Same incarnation witness across reread preserves confirmed prior mode.
    const store1 = new NexusSessionModelState();
    const configure1 = vi.fn(async () => {});
    const view1 = composer(projectWire(store1, makePayload(1, "auto", "inc-a"), configure1), identity);
    view1.rerenderProfile(projectWire(store1, makePayload(2, "plan", "inc-a"), configure1), identity);
    fireEvent.click(screen.getByRole("button", { name: design === "framed" ? "Leave" : "Exit" }));
    await waitFor(() => expect(configure1).toHaveBeenCalledWith(expect.objectContaining({ configId: "mode" }), "auto"));
    cleanup();

    // 2. Same (gateway, agentId, sessionId, runtimeId) but distinct incarnation rejects A's prior Auto.
    const store2 = new NexusSessionModelState();
    const configureA = vi.fn(async () => {});
    const configureB = vi.fn(async () => {});
    const view2 = composer(projectWire(store2, makePayload(1, "auto", "inc-a"), configureA), identity);
    view2.rerenderProfile(projectWire(store2, makePayload(2, "plan", "inc-b"), configureB), identity);
    fireEvent.click(screen.getByRole("button", { name: design === "framed" ? "Leave" : "Exit" }));
    expect(configureA).not.toHaveBeenCalled();
    expect(configureB).not.toHaveBeenCalled();
    await screen.findByTestId("composer-model-options");
    cleanup();

    // 3. Same tuple with no nativeBindingId witness rejects prior Auto.
    const store3 = new NexusSessionModelState();
    const configureNoWitness = vi.fn(async () => {});
    const view3 = composer(projectWire(store3, makePayload(1, "auto"), configureNoWitness), identity);
    view3.rerenderProfile(projectWire(store3, makePayload(2, "plan"), configureNoWitness), identity);
    fireEvent.click(screen.getByRole("button", { name: design === "framed" ? "Leave" : "Exit" }));
    expect(configureNoWitness).not.toHaveBeenCalled();
    await screen.findByTestId("composer-model-options");
  });

  it("does not select a model when Enter is held/repeated across fallback Plan Exit, while fresh search Enter still works", async () => {
    const setModel = vi.fn();
    const select = vi.fn();
    const modeChoices = [
      { id: "auto", label: "Auto" },
      { id: "plan", label: "Plan" },
      { id: "manual", label: "Manual" },
    ];
    composer({
      setModel,
      listModelGroups: async () => [
        { provider: "gpt-5.5-mini", available: true, models: [{ id: "gpt-5.5-mini", label: "GPT-5.5 Mini", model: "gpt-5.5-mini", catalogOffer: "offer-1" }] },
      ],
      modelOptions: {
        controls: [{ id: "mode", label: "Mode", bindingKey: "rt-a", current: "plan", select, choices: modeChoices }],
      },
    });
    const exitBtn = screen.getByRole("button", { name: design === "framed" ? "Leave" : "Exit" });
    exitBtn.focus();
    fireEvent.keyDown(exitBtn, { key: "Enter", repeat: false });
    fireEvent.click(exitBtn);

    await screen.findByTestId("composer-model-options");
    await screen.findByRole("menuitemcheckbox", { name: /GPT-5.5 Mini/ });
    const search = screen.getByRole("textbox", { name: "Search models" });
    expect(document.activeElement).not.toBe(search);

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter", repeat: true });
    fireEvent.keyDown(search, { key: "Enter", repeat: true });
    expect(setModel).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();

    // Fresh Enter in a deliberately focused search still selects the first enabled model.
    search.focus();
    fireEvent.keyDown(search, { key: "Enter", repeat: false });
    await waitFor(() =>
      expect(setModel).toHaveBeenCalledWith(expect.objectContaining({ provider: "gpt-5.5-mini", catalogOffer: "offer-1" })),
    );
  });

  it("lands keyboard focus on enabled Permissions during option-only Plan Exit fallback and hands ArrowDown from empty search to option controls", async () => {
    const setModel = vi.fn();
    const select = vi.fn();
    const modeChoices = [
      { id: "auto", label: "Auto" },
      { id: "plan", label: "Plan" },
      { id: "manual", label: "Manual" },
    ];
    composer({
      setModel,
      listModelGroups: async () => [],
      modelOptions: {
        controls: [{ id: "mode", label: "Mode", bindingKey: "rt-a", current: "plan", select, choices: modeChoices }],
      },
    });
    const exitBtn = screen.getByRole("button", { name: design === "framed" ? "Leave" : "Exit" });
    exitBtn.focus();
    fireEvent.keyDown(exitBtn, { key: "Enter", repeat: false });
    fireEvent.click(exitBtn);

    await screen.findByTestId("composer-model-options");
    // The framed menu lists the permissions themselves; the first one takes the focus.
    const permTrigger = design === "framed" ? await screen.findByRole("menuitemradio", { name: "Auto" })
      : await screen.findByRole("menuitem", { name: "Permissions: Choose…" });
    await waitFor(() => expect(document.activeElement).toBe(permTrigger));

    // Also when search is focused with no model rows, ArrowDown hands focus to enabled option controls.
    const search = screen.getByRole("textbox", { name: "Search models" });
    search.focus();
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(document.activeElement).toBe(permTrigger);

    // Complete keyboard-only path into Permissions submenu -> Manual.
    if (design === "today") fireEvent.keyDown(permTrigger, { key: "Enter", repeat: false });
    const manualItem = await screen.findByRole("menuitemradio", { name: "Ask first" });
    fireEvent.keyDown(manualItem, { key: "Enter", repeat: false });
    fireEvent.click(manualItem);
    await waitFor(() => expect(select).toHaveBeenCalledWith("manual"));
    expect(setModel).not.toHaveBeenCalled();
  });

  it("focuses the exact Plan-owning Permissions control even when a preceding non-Plan Mode control exists", async () => {
    const selectSpeed = vi.fn();
    const selectPlan = vi.fn();
    composer({
      listModelGroups: async () => [],
      modelOptions: {
        controls: [
          {
            id: "speed_mode",
            label: "Mode",
            bindingKey: "rt-a",
            current: "fast",
            select: selectSpeed,
            choices: [
              { id: "fast", label: "Fast" },
              { id: "careful", label: "Careful" },
            ],
          },
          {
            id: "mode",
            label: "Mode",
            bindingKey: "rt-a",
            current: "plan",
            select: selectPlan,
            choices: [
              { id: "auto", label: "Auto" },
              { id: "plan", label: "Plan" },
              { id: "manual", label: "Manual" },
            ],
          },
        ],
      },
    });
    const exitBtn = screen.getByRole("button", { name: design === "framed" ? "Leave" : "Exit" });
    exitBtn.focus();
    fireEvent.keyDown(exitBtn, { key: "Enter", repeat: false });
    fireEvent.click(exitBtn);

    await screen.findByTestId("composer-model-options");
    const planOwnerTrigger = design === "framed" ? await screen.findByRole("menuitemradio", { name: "Auto" })
      : await screen.findByRole("menuitem", { name: "Permissions: Choose…" });
    const speedTrigger = design === "framed" ? screen.getByRole("menuitemradio", { name: "Fast" })
      : screen.getByRole("menuitem", { name: "Permissions: Fast" });
    await waitFor(() => expect(document.activeElement).toBe(planOwnerTrigger));
    expect(document.activeElement).not.toBe(speedTrigger);
  });

  it("disables the Permissions trigger with a reason when the Plan owner offers no eligible non-plan alternatives", async () => {
    const select = vi.fn();
    composer({
      modelOptions: {
        controls: [
          {
            id: "mode",
            label: "Mode",
            bindingKey: "rt-a",
            current: "plan",
            select,
            choices: [
              { id: "plan", label: "Plan" },
              { id: "auto", label: "Auto", disabledReason: "Locked by policy" },
            ],
          },
        ],
      },
    });
    openMenu();
    const panel = await screen.findByTestId("composer-model-options");
    const permTrigger = design === "framed" ? await screen.findByRole("menuitemradio", { name: "Auto" })
      : await screen.findByRole("menuitem", { name: "Permissions: Choose…" });
    expect(permTrigger.getAttribute("aria-disabled")).toBe("true");
    expect(panel.textContent).toContain("No other permission modes are available.");
    fireEvent.click(permTrigger);
    expect(select).not.toHaveBeenCalled();
    if (design === "today") expect(screen.queryByRole("menuitemradio", { name: "Auto" })).toBeNull();
  });

  it("disables PlanModeBar Exit with reason and does not open picker onto Low effort when no non-plan alternative is eligible", () => {
    const selectEffort = vi.fn();
    const selectMode = vi.fn();
    composer({
      modelOptions: {
        controls: [
          {
            id: "effort",
            label: "Reasoning",
            role: "reasoning",
            current: "high",
            select: selectEffort,
            choices: [
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
            ],
          },
          {
            id: "mode",
            label: "Mode",
            bindingKey: "rt-a",
            current: "plan",
            select: selectMode,
            choices: [
              { id: "plan", label: "Plan" },
              { id: "auto", label: "Auto", disabledReason: "Locked by policy" },
            ],
          },
        ],
      },
    });
    const bar = screen.getByTestId("composer-plan-bar");
    expect(bar.textContent).toContain("No other permission modes are available.");
    const exitBtn = screen.getByRole("button", { name: design === "framed" ? "Leave" : "Exit" }) as HTMLButtonElement;
    expect(exitBtn.disabled).toBe(true);
    expect(exitBtn.getAttribute("title")).toBe("No other permission modes are available.");

    fireEvent.click(exitBtn);
    expect(screen.queryByTestId("composer-model-options")).toBeNull();
    expect(screen.queryByRole("slider", { name: "Effort" })).toBeNull();
    expect(selectEffort).not.toHaveBeenCalled();
    expect(selectMode).not.toHaveBeenCalled();
  });

  it("rejects a held effort drag when the offer is replaced before release, while a fresh drag succeeds", async () => {
    const selectA = vi.fn();
    const selectB = vi.fn();
    const view = composer({ modelOptions: levels(selectA) });
    openMenu();
    const sliderA = await screen.findByRole("slider", { name: "Effort" });
    fireEvent.pointerDown(sliderA, { pointerId: 1 });
    fireEvent.change(sliderA, { target: { value: "2" } });
    view.rerenderProfile({ modelOptions: levels(selectB) });
    const sliderB = screen.getByRole("slider", { name: "Effort" });
    fireEvent.pointerUp(sliderB, { pointerId: 1 });
    expect(selectA).not.toHaveBeenCalled();
    expect(selectB).not.toHaveBeenCalled();

    fireEvent.pointerDown(sliderB, { pointerId: 2 });
    fireEvent.change(sliderB, { target: { value: "2" } });
    fireEvent.pointerUp(sliderB, { pointerId: 2 });
    await waitFor(() => expect(selectB).toHaveBeenCalledWith("high"));
    expect(selectB).toHaveBeenCalledTimes(1);
  });

  it("rejects a held gesture on Plan mode switch when replaced and ignores repeated Enter/Space", async () => {
    const options = levels();
    const selectA = vi.fn();
    const selectB = vi.fn();
    const view = composer({
      modelOptions: { ...options, controls: [options.controls[0], { ...options.controls[1], select: selectA }] },
    });
    openMenu();
    const planA = await screen.findByRole("menuitemcheckbox", { name: "Plan mode" });
    fireEvent.pointerDown(planA);
    view.rerenderProfile({
      modelOptions: { ...options, controls: [options.controls[0], { ...options.controls[1], select: selectB }] },
    });
    const planB = screen.getByRole("menuitemcheckbox", { name: "Plan mode" });
    fireEvent.pointerUp(planB);
    fireEvent.click(planB);
    expect(selectA).not.toHaveBeenCalled();
    expect(selectB).not.toHaveBeenCalled();

    // Repeated Enter keydown must not activate.
    fireEvent.keyDown(planB, { key: "Enter", repeat: true });
    expect(selectB).not.toHaveBeenCalled();

    // Fresh non-repeat Enter succeeds once.
    fireEvent.keyDown(planB, { key: "Enter", repeat: false });
    await waitFor(() => expect(selectB).toHaveBeenCalledWith("plan"));
  });

  it("rejects a held gesture on PlanModeBar Exit when the mode offer is replaced before release", async () => {
    const options = levels();
    const selectA = vi.fn();
    const selectB = vi.fn();
    const view = composer({
      modelOptions: { ...options, controls: [options.controls[0], { ...options.controls[1], current: "default", select: selectA }] },
    });
    view.rerenderProfile({
      modelOptions: { ...options, controls: [options.controls[0], { ...options.controls[1], current: "plan", select: selectA }] },
    });
    const exitBtn = screen.getByRole("button", { name: design === "framed" ? "Leave" : "Exit" });
    fireEvent.pointerDown(exitBtn);
    view.rerenderProfile({
      modelOptions: { ...options, controls: [options.controls[0], { ...options.controls[1], current: "plan", select: selectB }] },
    });
    fireEvent.pointerUp(exitBtn);
    fireEvent.click(exitBtn);
    expect(selectA).not.toHaveBeenCalled();
    expect(selectB).not.toHaveBeenCalled();

    fireEvent.pointerDown(exitBtn);
    fireEvent.pointerUp(exitBtn);
    fireEvent.click(exitBtn);
    await waitFor(() => expect(selectB).toHaveBeenCalledWith("default"));
  });

  it("rejects a held gesture on a Permissions menu item when replaced before release", async () => {
    const options = levels();
    const selectA = vi.fn();
    const selectB = vi.fn();
    const modeChoices = [
      { id: "default", label: "Default", description: "Ask before edits" },
      { id: "accept_edits", label: "Accept edits" },
      { id: "plan", label: "Plan" },
    ];
    const view = composer({
      modelOptions: { ...options, controls: [options.controls[0], { ...options.controls[1], choices: modeChoices, select: selectA }] },
    });
    openMenu();
    if (design === "today") fireEvent.click(await screen.findByRole("menuitem", { name: "Permissions: Ask first" }));
    const acceptA = await screen.findByRole("menuitemradio", { name: "Accept edits" });
    fireEvent.pointerDown(acceptA);
    view.rerenderProfile({
      modelOptions: { ...options, controls: [options.controls[0], { ...options.controls[1], choices: modeChoices, select: selectB }] },
    });
    const acceptB = screen.getByRole("menuitemradio", { name: "Accept edits" });
    fireEvent.pointerUp(acceptB);
    fireEvent.click(acceptB);
    expect(selectA).not.toHaveBeenCalled();
    expect(selectB).not.toHaveBeenCalled();

    fireEvent.pointerDown(acceptB);
    fireEvent.pointerUp(acceptB);
    fireEvent.click(acceptB);
    await waitFor(() => expect(selectB).toHaveBeenCalledWith("accept_edits"));
  });

  it("refreshes model offers when options republish while the model menu stays open", async () => {
    const setModel = vi.fn();
    let offer = "offer-1";
    const listModelGroups = vi.fn(async () => [
      { provider: "gpt-5.5", available: true, models: [{ id: "gpt-5.5", label: "GPT-5.5", model: "gpt-5.5", catalogOffer: offer }] },
      { provider: "gpt-5.5-mini", available: true, models: [{ id: "gpt-5.5-mini", label: "GPT-5.5 Mini", model: "gpt-5.5-mini", catalogOffer: offer }] },
    ]);
    const view = composer({ setModel, listModelGroups, modelOptions: levels() });
    openMenu();
    await screen.findByRole("menuitemcheckbox", { name: /Mini/ });

    // Option change republishes catalog (new modelOptions) while menu stays open.
    offer = "offer-2";
    view.rerenderProfile({ setModel, listModelGroups, modelOptions: levels() });
    await waitFor(() => expect(listModelGroups).toHaveBeenCalledTimes(2));
    const mini = await screen.findByRole("menuitemcheckbox", { name: /Mini/ });
    await waitFor(() => expect(mini.getAttribute("aria-disabled")).toBeNull());
    fireEvent.click(mini);
    await waitFor(() => expect(setModel).toHaveBeenCalledWith(expect.objectContaining({ provider: "gpt-5.5-mini", catalogOffer: "offer-2" })));
  });

  it("has no plan bar or switch for an agent without a plan mode", async () => {
    const options = levels();
    composer({ modelOptions: { ...options, controls: [options.controls[0]] } });
    expect(screen.queryByTestId("composer-plan-bar")).toBeNull();
    openMenu();
    await screen.findByTestId("composer-model-options");
    expect(screen.queryByRole("menuitemcheckbox", { name: "Plan mode" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /Permissions/ })).toBeNull();
  });

  it("picks the first match with Enter in the search", async () => {
    const setModel = vi.fn();
    composer({
      setModel,
      listModelGroups: async () => [
        { provider: "gpt-5.5", available: true, models: [{ id: "gpt-5.5", label: "GPT-5.5", model: "gpt-5.5" }] },
        { provider: "gpt-5.5-mini", available: true, models: [{ id: "gpt-5.5-mini", label: "GPT-5.5 Mini", model: "gpt-5.5-mini" }] },
      ],
    });
    openMenu();
    await screen.findByRole("menuitemcheckbox", { name: /Mini/ });
    const search = screen.getByRole("textbox", { name: "Search models" });
    fireEvent.change(search, { target: { value: "mini" } });
    await waitFor(() => expect(screen.queryAllByRole("menuitemcheckbox")).toHaveLength(1));
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(setModel).toHaveBeenCalledWith(expect.objectContaining({ provider: "gpt-5.5-mini" })));
  });

  it("hides maker hairline gaps while searching", async () => {
    composer({
      listModelGroups: async () => [
        { provider: "gemini-4-neon", available: true, models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", model: "gemini-4-neon" }] },
        { provider: "claude-opus-5-5", available: true, models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5", model: "claude-opus-5-5" }] },
      ],
    });
    openMenu();
    await screen.findByRole("menuitemcheckbox", { name: /Claude Opus/ });
    const list = document.body.querySelector(".lens-composer-model-list")!;
    expect(list.querySelectorAll(".lens-composer-model-gap")).toHaveLength(1);
    fireEvent.change(screen.getByRole("textbox", { name: "Search models" }), { target: { value: "-" } });
    await waitFor(() => expect(list.getAttribute("data-query")).toBe("true"));
    expect(list.querySelectorAll(".lens-composer-model-gap")).toHaveLength(0);
  });

  it.each([["low", "ArrowRight", "high"], ["high", "ArrowLeft", "low"]])(
    "skips disabled effort levels from %s with %s", async (current, key, expected) => {
      const select = vi.fn();
      const options = levels(select);
      composer({
        modelOptions: {
          ...options,
          controls: [{
            ...options.controls[0],
            current,
            choices: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium", disabledReason: "Unavailable" },
              { id: "high", label: "High" },
            ],
          }],
        },
      });
      openMenu();
      const slider = await screen.findByRole("slider", { name: "Effort" });
      slider.focus();
      fireEvent.keyDown(slider, { key });
      await waitFor(() => expect(select).toHaveBeenCalledExactlyOnceWith(expected));
      expect(document.activeElement).toBe(slider);
    });

  it("discards a cancelled touch drag without writing a preview value", async () => {
    const select = vi.fn();
    composer({ modelOptions: levels(select) });
    openMenu();
    const slider = await screen.findByRole("slider", { name: "Effort" }) as HTMLInputElement;
    fireEvent.pointerDown(slider, { pointerType: "touch", pointerId: 7 });
    fireEvent.change(slider, { target: { value: "2" } });
    fireEvent.pointerCancel(slider, { pointerType: "touch", pointerId: 7 });
    expect(slider.value).toBe("1");
    expect(select).not.toHaveBeenCalled();
  });

  it("says why there are no levels visibly instead of rendering dead placeholder buttons", async () => {
    composer({ modelOptions: { controls: [], reasoningUnavailableReason: "Claude Code doesn't tell Lens its effort levels." } });
    openMenu();
    const off = await screen.findByTestId("composer-model-effort-off");
    expect(off.getAttribute("title")).toBe("Claude Code doesn't tell Lens its effort levels.");
    expect(off.getAttribute("aria-label")).toBe("Claude Code doesn't tell Lens its effort levels.");
    expect(off.textContent).toBe("Claude Code doesn't tell Lens its effort levels.");
    expect(off.textContent).not.toContain("Extra");
  });

  it("ranks shuffled harness efforts without changing their labels, current value or IDs", async () => {
    const select = vi.fn();
    const choices = Object.freeze([
      { id: "provider-z", label: "Provider Z" },
      { id: "xhigh", label: "Extra High" },
      { id: "max", label: "Max" },
      { id: "medium", label: "Medium" },
      { id: "provider-a", label: "Provider A" },
      { id: "high", label: "High" },
      { id: "low", label: "Low" },
    ]);
    composer({
      modelOptions: {
        modelLabel: "GPT-5.5",
        controls: [{
          id: "effort",
          label: "Effort",
          role: "reasoning",
          current: "xhigh",
          select,
          choices,
        }],
      },
    });
    openMenu();
    const slider = await screen.findByRole("slider", { name: "Effort" }) as HTMLInputElement;
    expect([slider.min, slider.max, slider.step, slider.value]).toEqual(["0", "6", "1", "3"]);
    expect(slider.getAttribute("aria-valuetext")).toBe("Extra High");
    expect(select).not.toHaveBeenCalled();
    for (const index of [0, 1, 2, 4, 5, 6]) {
      fireEvent.change(slider, { target: { value: String(index) } });
    }
    await waitFor(() => expect(select.mock.calls.map(([id]) => id)).toEqual([
      "low", "medium", "high", "max", "provider-z", "provider-a",
    ]));
  });

  it("checks the current choice via activeChoiceId, shows model version, and renders consistent marks including Fable", async () => {
    const claudeGroups = [
      { provider: "opus", available: true, models: [{ id: "opus", label: "Opus", model: "opus" }] },
      {
        provider: "fable",
        available: true,
        models: [{ id: "fable", label: "Fable", model: "fable", version: "claude-fable-5-2" }],
      },
      { provider: "mystery", available: true, models: [{ id: "mystery-1", label: "Mystery", model: "mystery-1" }] },
    ];
    composer({
      activeModel: { provider: "claude-fable-5-2", reasoningEffort: "auto" },
      activeChoiceId: "fable",
      presentation: { label: "claude-fable-5-2", title: "Running claude-fable-5-2.", readOnly: false },
      modelGroups: claudeGroups,
      listModelGroups: vi.fn(async () => claudeGroups),
    });
    const chip = screen.getByRole("button", { name: /claude-fable-5-2/i });
    fireEvent.pointerDown(chip, { button: 0, ctrlKey: false });
    fireEvent.click(chip);
    const fableRow = await screen.findByRole("menuitemcheckbox", { name: /Fable/ });
    expect(fableRow.getAttribute("aria-checked")).toBe("true");
    expect(fableRow.textContent).toContain("claude-fable-5-2");
    expect(fableRow.querySelector("svg.lens-composer-model-mark")).toBeTruthy();

    const mysteryRow = screen.getByRole("menuitemcheckbox", { name: /Mystery/ });
    expect(mysteryRow.querySelector(".lens-composer-model-mark-fallback")).toBeTruthy();
  });

  it("disables locked levels and shows the reason", async () => {
    const options = levels();
    composer({ modelOptions: { ...options, controls: [{ ...options.controls[0], disabledReason: "Wait for the model change to finish." }] } });
    openMenu();
    await screen.findByTestId("composer-model-options");
    expect(screen.getByText("Wait for the model change to finish.")).toBeTruthy();
    expect((screen.getByRole("slider", { name: "Effort" }) as HTMLInputElement).disabled).toBe(true);
  });

  it.each(["applied-at-idle", "legacy-not-sent"] as const)(
    "a busy switch is queued silently and applied at idle, or explains the rollback on an older daemon (%s)",
    async (outcome) => {
      vi.mocked(logInteraction).mockClear();
      vi.mocked(toast).mockClear();
      const store = new NexusSessionModelState();
      const binding = { ...headedCatalog.binding, gateway: "http://gateway" };
      const own = { bindingId: "native-owner", requestId: 9, modelId: "opus", effort: "high" };
      const payload = {
        ...headedCatalog,
        modelCatalog: { ...headedCatalog.modelCatalog, options: [
          { modelId: "sonnet", name: "Sonnet", efforts: ["low", "high"] },
          { modelId: "opus", name: "Opus", efforts: ["high", "max"] },
        ] },
        reportedActive: { ...headedCatalog.reportedActive, modelId: "sonnet", effort: "high" },
      };
      expect(store.replaceCatalog(binding, payload)).toBe(true);
      const readSnapshot = () => store.getSnapshot(binding);
      // The transport fixture publishes an exact-owner busy receipt, then a
      // readback when idle. No second click or dispatch should be required.
      let finishLegacy: (() => void) | undefined;
      const configureNative = vi.fn(async (choice: NativeChoice, effort?: string) => {
        const request = store.beginNativeSwitch(binding, choice, effort)!;
        if (outcome === "legacy-not-sent") {
          await new Promise<void>(resolve => { finishLegacy = resolve; });
          store.settleNativeSwitch(binding, request.id, "not-sent");
          throw new NativeModelSwitchOutcomeError("not-sent");
        }
        store.bindNativeMutationReceipt(binding, request.id, own);
        store.settleNativeSwitch(binding, request.id, "pending");
        store.replaceCatalog(binding, { ...payload, modelSwitch: { bindingId: own.bindingId,
          requested: { ...own, observedAt: 1240 }, reason: "waiting_for_turn",
        } });
      });
      const project = () => createNexusSessionModelProfile({
        snapshot: readSnapshot(), readSnapshot, refreshCatalog: async () => readSnapshot(),
        setDesired: vi.fn(), configureNative,
      });
      const view = composer(project());
      const startingChip = screen.getByRole("button", { name: /Sonnet/ });
      fireEvent.pointerDown(startingChip, { button: 0, ctrlKey: false });
      fireEvent.click(startingChip);
      fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /Opus/ }));
      await waitFor(() => expect(configureNative).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: "opus" }), "high",
      ));
      view.rerenderProfile(project());

      const expectQuietChip = (model: string) => {
        const chip = screen.getByText(model, { exact: true }).closest(".lens-composer-chip")!;
        expect(chip.textContent).not.toMatch(/queued|waiting|pending|not sent|rejected|unconfirmed/i);
        expect(chip.getAttribute("title")).not.toMatch(/queued|waiting|pending|not sent|rejected|unconfirmed/i);
        expect(chip.querySelector('[role="img"]')).toBeNull();
        expect(screen.getByTestId("composer-chip-effort").textContent).toBe("High");
        expect(screen.queryByTestId("composer-model-note")).toBeNull();
        expect(toast).not.toHaveBeenCalled();
      };
      expectQuietChip("Changing to Opus");
      expect(project().activeModel?.provider).toBe("sonnet");
      expect(screen.queryByRole("button", { name: /Opus/ })).toBeNull();

      if (outcome === "applied-at-idle") {
        expect(readSnapshot().nativeSwitch?.status).toBe("pending");
        const confirmed = { ...own, kind: "configured", source: "claude.statusline", observedAt: 1249 };
        store.replaceCatalog(binding, { ...payload, reportedActive: confirmed, modelSwitch: {
          bindingId: own.bindingId, requested: { ...own, observedAt: 1240 }, confirmed,
        } });
        view.rerenderProfile(project());
        expect(readSnapshot().nativeSwitch).toBeUndefined();
        expect(project().activeModel?.provider).toBe("opus");
        expectQuietChip("Opus");
      } else {
        finishLegacy!();
        await waitFor(() => expect(logInteraction).toHaveBeenCalledWith("nexus", "model.change:outcome", { status: "not-sent" }));
        view.rerenderProfile(project());
        expect(readSnapshot().nativeSwitch?.status).toBe("not-sent");
        expect(project().activeModel?.provider).toBe("sonnet");
        expectQuietChip("Sonnet");
        expect(screen.getByRole("alert").textContent).toMatch(/not sent/i);
      }
      expect(configureNative).toHaveBeenCalledTimes(1);
    },
  );

  it("renders no open-menu global-default note banner while preserving catalogWarning error banners", async () => {
    composer({ presentation: { label: "GPT-5.5", title: "Configured GPT-5.5.", readOnly: false } });
    openMenu();
    expect(screen.queryByTestId("composer-model-note")).toBeNull();

    cleanup();
    composer({
      presentation: {
        label: "GPT-5.5",
        title: "Catalog unavailable",
        readOnly: true,
        catalogWarning: "Catalog failed to refresh",
      },
      modelOptions: levels(),
    });
    openMenu();
    const warning = await screen.findByTestId("composer-model-note");
    expect(warning.getAttribute("data-tone")).toBe("warning");
    expect(warning.textContent).toContain("Catalog failed to refresh");
  });

  it("refreshes open-menu catalogOffers immediately when profile.modelGroups updates without waiting for listModelGroups", async () => {
    const setModel = vi.fn();
    let resolvePending: ((groups: never[]) => void) | undefined;
    const listModelGroups = vi.fn(
      () =>
        new Promise<never[]>((resolve) => {
          resolvePending = resolve;
        }),
    );
    const oldGroups = [
      {
        provider: "claude",
        available: true,
        models: [{ id: "sonnet-4", label: "Sonnet 4", model: "sonnet-4", catalogOffer: "offer-v1" }],
      },
    ];
    const newGroups = [
      {
        provider: "claude",
        available: true,
        models: [{ id: "sonnet-4", label: "Sonnet 4", model: "sonnet-4", catalogOffer: "offer-v2" }],
      },
    ];

    const view = composer({
      setModel,
      listModelGroups,
      modelGroups: oldGroups,
    });
    openMenu();
    await waitFor(() => expect(listModelGroups).toHaveBeenCalledTimes(1));
    resolvePending?.(oldGroups as never[]);

    await screen.findByRole("menuitemcheckbox", { name: /Sonnet 4/ });
    listModelGroups.mockImplementationOnce(() => new Promise<never[]>(() => {}));
    view.rerenderProfile({
      setModel,
      listModelGroups,
      modelGroups: newGroups,
    });

    const row = await screen.findByRole("menuitemcheckbox", { name: /Sonnet 4/ });
    expect(row.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.pointerDown(row, { button: 0, ctrlKey: false });
    fireEvent.click(row);
    await waitFor(() =>
      expect(setModel).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "sonnet-4", catalogOffer: "offer-v2" }),
      ),
    );
  });
});

describeDesigns("read-only model with writable options", () => {
  afterEach(cleanup);

  it("opens the picker for writable effort while keeping the model list locked", async () => {
    const setModel = vi.fn();
    const select = vi.fn();
    composer({
      setModel,
      presentation: { label: "GPT-5.5", title: "Configured GPT-5.5.", readOnly: true,
        readOnlyReason: "Switching models from Lens is not wired for this agent yet" },
      modelOptions: levels(select),
    });
    openMenu();
    await screen.findByTestId("composer-model-options");
    expect(screen.getByTestId("composer-model-readonly").textContent)
      .toBe("Switching models from Lens is not wired for this agent yet");
    const row = await screen.findByRole("menuitemcheckbox", { name: /GPT-5.5/ });
    expect(row.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(row);
    expect(setModel).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("slider", { name: "Effort" }), { target: { value: "2" } });
    await waitFor(() => expect(select).toHaveBeenCalledWith("high"));
  });

  it("stays a plain label when the model is read-only and no option is writable", () => {
    const options = levels();
    composer({
      presentation: { label: "GPT-5.5", title: "Configured GPT-5.5.", readOnly: true },
      modelOptions: { ...options, controls: options.controls.map((control) => ({ ...control, disabledReason: "Locked." })) },
    });
    expect(screen.queryByRole("button", { name: /GPT-5.5/ })).toBeNull();
    expect(screen.getByRole("group", { name: "Configured GPT-5.5." })).toBeTruthy();
  });

  it("switches cleanly between readOnly/locked and writable states without hook-order violations", async () => {
    const options = levels();
    const locked = { ...options, controls: options.controls.map((control) => ({ ...control, disabledReason: "Locked." })) };
    const view = composer({
      presentation: { label: "GPT-5.5", title: "Configured GPT-5.5.", readOnly: true },
      modelOptions: locked,
    });
    expect(screen.getByRole("group", { name: "Configured GPT-5.5." })).toBeTruthy();

    view.rerenderProfile({
      presentation: { label: "GPT-5.5", title: "Configured GPT-5.5.", readOnly: false },
      modelOptions: options,
    });
    openMenu();
    await screen.findByTestId("composer-model-options");

    view.rerenderProfile({
      presentation: { label: "GPT-5.5", title: "Configured GPT-5.5.", readOnly: true },
      modelOptions: locked,
    });
    await waitFor(() => expect(screen.getByRole("group", { name: "Configured GPT-5.5." })).toBeTruthy());
  });
});

describeDesigns("slash command list", () => {
  afterEach(cleanup);

  it("moves an open list with a position-only floating pane drag", async () => {
    let x = 100;
    const old = HTMLElement.prototype.getBoundingClientRect;
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("lens-composer-command-input")
        ? ({ x, y: 500, left: x, top: 500, width: 165, height: 30, right: x + 165, bottom: 530, toJSON() {} } as DOMRect)
        : old.call(this);
    });
    try {
      composer({});
      const field = screen.getByRole("textbox");
      field.focus();
      fireEvent.change(field, { target: { value: "/" } });
      const menu = screen.getByTestId("composer-command-menu");
      expect(menu.style.left).toBe("100px");
      // A floating drag changes only left/top: no resize, scroll or size change.
      x = 200;
      await waitFor(() => expect(menu.style.left).toBe("200px"), { timeout: 250 });
    } finally {
      rect.mockRestore();
    }
  });

  it("keeps the list inside the window for a narrow input at the right edge", () => {
    const width = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 800 });
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("lens-composer-command-input")
        ? ({ left: 620, top: 500, bottom: 560, right: 785, width: 165, height: 60, x: 620, y: 500 } as DOMRect)
        : ({ left: 0, top: 0, bottom: 0, right: 0, width: 0, height: 0, x: 0, y: 0 } as DOMRect);
    });
    try {
      composer({});
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "/" } });
      const list = screen.getByTestId("composer-command-menu");
      const left = parseFloat(list.style.left);
      expect(left + parseFloat(list.style.width)).toBeLessThanOrEqual(800);
      expect(left).toBeGreaterThanOrEqual(0);
    } finally {
      rect.mockRestore();
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    }
  });

  it("draws the list on the document, outside the clipping composer frame", () => {
    composer({});
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "/" } });
    const list = screen.getByRole("listbox", { name: "Commands for triage" });
    expect(screen.getByTestId("composer-frame").contains(list)).toBe(false);
    expect(document.body.contains(list)).toBe(true);
  });
});

describeDesigns("model marks", () => {
  it("reads the maker off the model id including Fable and falls back to harness brand", async () => {
    const { modelMarkKey } = await import("./modelMark");
    expect(modelMarkKey("gemini-4-neon", "gemini-4-neon")).toBe("gemini");
    expect(modelMarkKey("claude-opus-5-5", "claude-opus-5-5")).toBe("claude");
    expect(modelMarkKey("fable", "fable")).toBe("claude");
    expect(modelMarkKey("claude-fable-5-2", "claude-fable-5-2")).toBe("claude");
    expect(modelMarkKey("gpt-5.5", "gpt-5.5")).toBe("openai");
    expect(modelMarkKey("anthropic", "anything")).toBe("anthropic");
    expect(modelMarkKey("opaque-alias", "opaque-alias", "claude")).toBe("claude");
  });
});
