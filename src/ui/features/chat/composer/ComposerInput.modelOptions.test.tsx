// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { ChatModelOptions, ChatProfileAddOnCapability } from "@/ui/workbench/contracts";
import { ChatContractProvider } from "../chatContractContext";
import { ComposerInput } from "./ComposerInput";

vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => null }));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: vi.fn().mockResolvedValue({ groups: [] }) }),
}));

function composer(profile: Partial<ChatProfileAddOnCapability>) {
  const contract = createChatPlaneContract().buildConversation({
    identity: { chatId: "model-options", scope: "primary" },
    transcript: { messages: [], rows: [] },
    composer: { submit: vi.fn() },
    addOns: {
      commands: { label: "Commands for trisha", items: [{ name: "compact", description: "Swap the conversation so far for a summary" }] },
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
  return render(
    <ChatContractProvider contract={contract}>
      <div data-testid="composer-frame"><ComposerInput /></div>
    </ChatContractProvider>,
  );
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
    { id: "mode", label: "Mode", current: "default", select: vi.fn(),
      choices: [{ id: "default", label: "Default", description: "Ask before edits" }, { id: "plan", label: "Plan" }] },
  ],
});

describe("composer model options column", () => {
  afterEach(cleanup);

  it("names the current effort on the chip", () => {
    composer({ modelOptions: levels() });
    expect(screen.getByTestId("composer-chip-effort").textContent).toBe("Medium");
  });

  it("lists the model's levels under the models and sends a pick", async () => {
    const select = vi.fn();
    composer({ modelOptions: levels(select) });
    openMenu();
    const panel = await screen.findByTestId("composer-model-options");
    // "Reasoning" reads as Effort; the mode reads as Permissions (T-525).
    expect(panel.textContent).toContain("Effort");
    const medium = screen.getByRole("menuitemradio", { name: "Medium" });
    expect(medium.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
    await waitFor(() => expect(select).toHaveBeenCalledWith("high"));
    expect(screen.getByRole("menuitem", { name: "Permissions: Ask first" })).toBeTruthy();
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

  it("shows a plan bar on the composer while plan mode is on, and Exit returns to the default", async () => {
    const options = levels();
    const select = vi.fn();
    composer({ modelOptions: { ...options, controls: [options.controls[0], { ...options.controls[1], current: "plan", select }] } });
    expect(screen.getByTestId("composer-plan-bar").textContent).toContain("Plan mode");
    // The chip stays model and effort only: plan is a composer state.
    expect(screen.getByRole("button", { name: /GPT-5.5/ }).textContent).not.toContain("Plan");
    fireEvent.click(screen.getByRole("button", { name: "Exit" }));
    await waitFor(() => expect(select).toHaveBeenCalledWith("default"));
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

  it("moves focus across enabled effort segments with ArrowLeft and ArrowRight", async () => {
    const options = levels();
    composer({
      modelOptions: {
        ...options,
        controls: [{
          ...options.controls[0],
          choices: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", disabledReason: "Unavailable" },
            { id: "high", label: "High" },
          ],
        }],
      },
    });
    openMenu();
    const low = await screen.findByRole("menuitemradio", { name: "Low" });
    const high = screen.getByRole("menuitemradio", { name: "High" });
    low.focus();
    fireEvent.keyDown(low, { key: "ArrowRight" });
    expect(document.activeElement).toBe(high);
    fireEvent.keyDown(high, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(low);
  });

  it("says why there are no levels instead of hiding the row", async () => {
    composer({ modelOptions: { controls: [], reasoningUnavailableReason: "Claude Code doesn't tell Lens its effort levels." } });
    openMenu();
    const off = await screen.findByTestId("composer-model-effort-off");
    expect(off.getAttribute("title")).toBe("Claude Code doesn't tell Lens its effort levels.");
    expect(off.getAttribute("aria-label")).toBe("Claude Code doesn't tell Lens its effort levels.");
  });

  it("disables locked levels and shows the reason", async () => {
    const options = levels();
    composer({ modelOptions: { ...options, controls: [{ ...options.controls[0], disabledReason: "Wait for the model change to finish." }] } });
    openMenu();
    await screen.findByTestId("composer-model-options");
    expect(screen.getByText("Wait for the model change to finish.")).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: "High" }).getAttribute("aria-disabled")).toBe("true");
  });

  it("shows the global-default risk as text in the open menu, not as a chip icon", async () => {
    const note = "Picking a model runs /model in Claude Code. It may also save the model as its default for new sessions.";
    composer({ presentation: { label: "GPT-5.5", title: "Configured GPT-5.5.", readOnly: false, choiceNote: note } });
    expect(screen.queryByRole("img", { name: note })).toBeNull();
    openMenu();
    expect((await screen.findByTestId("composer-model-note")).textContent).toBe(note);
  });
});

describe("read-only model with writable options", () => {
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
    fireEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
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
});

describe("slash command list (T-522)", () => {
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
    const list = screen.getByRole("listbox", { name: "Commands for trisha" });
    expect(screen.getByTestId("composer-frame").contains(list)).toBe(false);
    expect(document.body.contains(list)).toBe(true);
  });
});

describe("model marks (T-525)", () => {
  it("reads the maker off the model id when the group key is not a mark", async () => {
    const { modelMarkKey } = await import("./modelMark");
    expect(modelMarkKey("gemini-4-neon", "gemini-4-neon")).toBe("gemini");
    expect(modelMarkKey("claude-opus-5-5", "claude-opus-5-5")).toBe("claude");
    expect(modelMarkKey("gpt-5.5", "gpt-5.5")).toBe("openai");
    expect(modelMarkKey("anthropic", "anything")).toBe("anthropic");
  });
});
