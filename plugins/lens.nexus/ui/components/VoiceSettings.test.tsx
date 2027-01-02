// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NexusUi } from "../runtime";
import { SettingsLookContext } from "@/ui/design/patterns/settingRows";
import { VoiceSettings } from "./VoiceSettings";
import { loadReadAloudPrefs } from "../readAloudPrefs";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function makeUi(invoke: (cmd: string, data?: unknown) => Promise<unknown>) {
  const openSurface = vi.fn();
  const snap = { members: [], threads: [], runtimes: [] };
  const store = {
    getSnapshot: () => snap,
    subscribe: () => () => {},
  };
  return {
    ui: { ctx: { backend: { invoke: vi.fn(invoke) }, nav: { openSurface } }, store } as unknown as NexusUi,
    openSurface,
  };
}

const registry = (models: unknown[]) => ({ models, cleanupModel: "codex" });

it("phone shows the read-only model registry, never endpoint controls", async () => {
  document.documentElement.setAttribute("data-lens-mobile", "");
  try {
    const { ui } = makeUi(async (cmd) =>
      cmd === "model_registry"
        ? registry([{ name: "kokoro", type: "text-to-speech", location: "colab", enabled: true, revision: "a" }])
        : Promise.reject(new Error(`unexpected ${cmd}`)),
    );
    render(<VoiceSettings ui={ui} />);
    await screen.findByText("Kokoro");
    expect(screen.getByText("On")).toBeTruthy();
    const select = screen.getByLabelText("Speech recognition") as HTMLSelectElement;
    expect(select.value).toBe("phone");
    fireEvent.change(select, { target: { value: "whisper" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(localStorage.getItem("lens.phone.dictation")).toBe("whisper");
    expect(screen.queryByText("Add model")).toBeNull();
    expect(screen.queryByLabelText("Clean up the transcript")).toBeNull();
    fireEvent.click(screen.getByText("Kokoro"));
    expect(screen.queryByLabelText("Endpoint")).toBeNull();
  } finally {
    document.documentElement.removeAttribute("data-lens-mobile");
  }
});

it("adds a model on the Voice model page, validates the reference and saves all models together", async () => {
  const listen = { type: "speech-to-text", name: "whisper", endpoint: "https://node.test/v1" };
  const { ui, openSurface } = makeUi(async (cmd, data) =>
    cmd === "voice_models"
      ? { models: [listen], cleanupModel: "codex" }
      : cmd === "model_registry"
        ? registry([{ ...listen, location: "custom", enabled: true, revision: "r" }])
        : data,
  );
  const invoke = ui.ctx.backend.invoke as ReturnType<typeof vi.fn>;
  render(<VoiceSettings ui={ui} />);
  expect(await screen.findByText("Whisper")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Add model" }));
  const page = await screen.findByTestId("nexus-voice-model");
  const field = (label: string, value: string) =>
    fireEvent.change(within(page).getByLabelText(label), { target: { value } });
  field("Name", "speech");
  field("Endpoint", "https://node.test");
  field("Vault reference", "not-a-reference");
  fireEvent.click(within(page).getByRole("button", { name: "Save model" }));
  expect(screen.getByText("Check the name, an HTTPS endpoint and a secret:// reference.")).toBeTruthy();
  expect(invoke.mock.calls.some(([cmd]) => cmd === "voice_configure")).toBe(false);
  field("Vault reference", "secret://voice");
  expect((within(page).getByRole("checkbox", { name: /Enable model/ }) as HTMLInputElement).disabled).toBe(false);
  fireEvent.click(within(page).getByRole("button", { name: "Save model" }));
  await waitFor(() =>
    expect(invoke).toHaveBeenLastCalledWith("voice_configure", {
      cleanupModel: "codex",
      models: [listen, { type: "text-to-speech", name: "speech", endpoint: "https://node.test", keyRef: "secret://voice" }],
    }),
  );
  expect(await screen.findByText("Waiting for vault")).toBeTruthy();

  fireEvent.click(screen.getByText("Whisper"));
  fireEvent.click(await screen.findByRole("button", { name: /View vault/ }));
  expect(openSurface).toHaveBeenCalledWith("nexus", { view: "manager", section: "secrets" }, { title: "Nexus" });
});

it("saves dictation cleanup and read-aloud choices, and the Read aloud page reorders the voice", async () => {
  const models = [
    { type: "speech-to-text", name: "whisper", endpoint: "https://a.test/v1" },
    { type: "text-to-speech", name: "kokoro", endpoint: "https://b.test/v1" },
    { type: "text-to-speech", name: "studio", endpoint: "https://c.test/v1" },
  ];
  const { ui } = makeUi(async (cmd, data) =>
    cmd === "voice_models" ? { models, cleanupModel: "codex" } : cmd === "model_registry" ? registry([]) : data,
  );
  const invoke = ui.ctx.backend.invoke as ReturnType<typeof vi.fn>;
  render(<VoiceSettings ui={ui} />);
  await screen.findByText("Studio");
  expect(screen.getByText("Standby")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Clean up the transcript"), { target: { value: "off" } });
  fireEvent.click(screen.getByText("Read replies aloud").closest("label")!.querySelector("input")!);
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(invoke).toHaveBeenLastCalledWith("voice_configure", { cleanupModel: "off", models }),
  );
  expect(loadReadAloudPrefs().mode).toBe("always");

  fireEvent.click(screen.getByText("Read replies aloud"));
  const page = await screen.findByTestId("nexus-read-aloud");
  fireEvent.change(within(page).getByLabelText("Voice model"), { target: { value: "2" } });
  fireEvent.click(within(page).getByRole("checkbox", { name: "Skip code blocks" }));
  fireEvent.click(within(page).getByRole("checkbox", { name: "Clean up punctuation" }));
  fireEvent.click(within(page).getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(invoke).toHaveBeenLastCalledWith("voice_configure", {
      cleanupModel: "codex",
      models: [models[0], models[2], models[1]],
    }),
  );
  expect(loadReadAloudPrefs()).toMatchObject({ mode: "always", skipCode: false });
  fireEvent.click(within(page).getByRole("button", { name: "Voice settings" }));
  expect(await screen.findByTestId("nexus-settings-voice")).toBeTruthy();
});

it("switches a stored model on and off with voice_model_set_enabled", async () => {
  const listen = { type: "speech-to-text", name: "whisper", endpoint: "https://node.test/v1", enabled: true };
  const { ui } = makeUi(async (cmd, data) =>
    cmd === "voice_models"
      ? { models: [listen], cleanupModel: "codex" }
      : cmd === "model_registry"
        ? registry([{ ...listen, location: "custom", revision: "r" }])
        : cmd === "voice_model_set_enabled"
          ? { models: [{ ...listen, enabled: (data as { enabled: boolean }).enabled }], cleanupModel: "codex" }
          : data,
  );
  render(<VoiceSettings ui={ui} />);
  fireEvent.click(await screen.findByText("Whisper"));
  const box = within(await screen.findByTestId("nexus-voice-model")).getByRole("checkbox", { name: /Enable model/ }) as HTMLInputElement;
  expect(box.checked).toBe(true);
  fireEvent.click(box);
  await waitFor(() =>
    expect(ui.ctx.backend.invoke).toHaveBeenCalledWith("voice_model_set_enabled", { id: "whisper", type: "speech-to-text", enabled: false }),
  );
  await waitFor(() => expect(box.checked).toBe(false));
});

it("in the rows of Settings a choice counts at once, and a changed model waits for Save", async () => {
  const listen = { type: "speech-to-text", name: "whisper", endpoint: "https://node.test/v1" };
  const speak = { type: "text-to-speech", name: "kokoro", endpoint: "https://node.test/v1" };
  const { ui } = makeUi(async (cmd, data) => cmd === "voice_models" ? { models: [listen, speak], cleanupModel: "codex" }
    : cmd === "model_registry" ? registry([]) : data);
  render(<SettingsLookContext.Provider value={{ rows: {} }}><VoiceSettings ui={ui} /></SettingsLookContext.Provider>);
  fireEvent.click(screen.getByRole("switch", { name: "Skip code" }));
  expect(loadReadAloudPrefs().skipCode).toBe(false);
  fireEvent.click(await screen.findByRole("button", { name: /Kokoro/ }));
  expect(screen.queryByText("Not saved yet")).toBeNull();
  fireEvent.change(screen.getByLabelText("Address"), { target: { value: "https://other.test/v1" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(ui.ctx.backend.invoke).toHaveBeenCalledWith("voice_configure",
    { cleanupModel: "codex", models: [listen, { ...speak, endpoint: "https://other.test/v1" }] }));
});

it("shows row-shaped loading placeholders while voice models load in both looks", async () => {
  for (const quiet of [false, true]) {
    let resolveModels!: (value: unknown) => void;
    const { ui } = makeUi((cmd) =>
      cmd === "voice_models"
        ? new Promise((resolve) => { resolveModels = resolve; })
        : Promise.resolve(registry([])),
    );
    const tree = <VoiceSettings ui={ui} />;
    render(quiet ? <SettingsLookContext.Provider value={{ rows: {} }}>{tree}</SettingsLookContext.Provider> : tree);
    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-busy")).toBe("true");
    expect(status.getAttribute("data-shape")).toBe("rows");
    expect(status.textContent).toContain("Loading voice models…");

    resolveModels({
      models: [{ type: "text-to-speech", name: "kokoro", endpoint: "https://node.test/v1" }],
      cleanupModel: "codex",
    });
    expect((await screen.findAllByText("Kokoro")).length).toBeGreaterThan(0);
    expect(screen.queryByText("Loading voice models…")).toBeNull();
    cleanup();
  }
});
