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

  it("lists the model's levels beside the models and sends a pick", async () => {
    const select = vi.fn();
    composer({ modelOptions: levels(select) });
    openMenu();
    const column = await screen.findByTestId("composer-model-options");
    expect(column.textContent).toContain("Reasoning");
    expect(column.textContent).toContain("GPT-5.5");
    const medium = screen.getByRole("menuitemradio", { name: "Medium" });
    expect(medium.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
    await waitFor(() => expect(select).toHaveBeenCalledWith("high"));
    // Other options sit below as one row naming the current choice.
    expect(screen.getByRole("menuitem", { name: "Mode: Default" })).toBeTruthy();
  });

  it("says why there are no levels instead of hiding the column", async () => {
    composer({ modelOptions: { controls: [], reasoningUnavailableReason: "Claude Code doesn't tell Lens its effort levels." } });
    openMenu();
    expect((await screen.findByTestId("composer-model-options")).textContent)
      .toContain("Claude Code doesn't tell Lens its effort levels.");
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

describe("slash command list (T-522)", () => {
  afterEach(cleanup);

  it("draws the list on the document, outside the clipping composer frame", () => {
    composer({});
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "/" } });
    const list = screen.getByRole("listbox", { name: "Commands for trisha" });
    expect(screen.getByTestId("composer-frame").contains(list)).toBe(false);
    expect(document.body.contains(list)).toBe(true);
  });
});
