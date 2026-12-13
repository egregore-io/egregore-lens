// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NexusUi } from "../runtime";
import { VoiceSettings } from "./VoiceSettings";

afterEach(cleanup);
it("phone shows the read-only model registry, never desktop endpoint controls", async () => {
  document.documentElement.setAttribute("data-lens-mobile", "");
  try {
    const invoke = vi.fn(async (_: string) => ({ models: [{ name: "kokoro", type: "text-to-speech", location: "colab", enabled: true, revision: "a" }] }));
    render(<VoiceSettings ui={{ ctx: { backend: { invoke } } } as unknown as NexusUi} />);
    await waitFor(() => expect(invoke.mock.calls[0]?.[0]).toBe("model_registry"));
    await screen.findByText("kokoro");
    const select = screen.getByLabelText("Dictation") as HTMLSelectElement;
    expect(select.value).toBe("phone");
    fireEvent.change(select, {target:{value:"whisper"}});
    expect(localStorage.getItem("lens.phone.dictation")).toBe("whisper");
    localStorage.removeItem("lens.phone.dictation");
    expect(screen.queryByText("Save")).toBeNull();
    expect(screen.queryByLabelText("Endpoint")).toBeNull();
  } finally { document.documentElement.removeAttribute("data-lens-mobile"); }
});
it("saves voice models together, sends references only, and permits removing one", async () => {
  const listen = { type: "speech-to-text", name: "whisper", endpoint: "https://node.test/v1" };
  const invoke = vi.fn(async (_: string, data?: unknown) => data ?? { models: [listen] });
  render(<VoiceSettings ui={{ ctx: { backend: { invoke } } } as unknown as NexusUi} />);
  await screen.findByDisplayValue("whisper");
  fireEvent.click(screen.getByText("Add model"));
  const input = (label: string, value: string) => fireEvent.change(screen.getAllByLabelText(label)[1]!, { target: { value } });
  input("Name", "speech");
  input("Endpoint", "https://node.test");
  input("Key reference", "not-a-reference");
  fireEvent.click(screen.getByText("Save"));
  expect(invoke).toHaveBeenCalledTimes(1);
  input("Key reference", "secret://voice");
  fireEvent.click(screen.getByText("Save"));
  await screen.findByText("Saved");
  expect(invoke).toHaveBeenLastCalledWith("voice_configure", { cleanupModel: "codex", models: [listen, {
    type: "text-to-speech", name: "speech", endpoint: "https://node.test", keyRef: "secret://voice",
  }] });
  fireEvent.click(screen.getAllByText("Remove")[1]!);
  expect(screen.queryByLabelText("Cleanup model")).toBeNull();
  fireEvent.click(screen.getByText("Save"));
  await waitFor(() => expect(invoke).toHaveBeenLastCalledWith("voice_configure", { cleanupModel: "codex", models: [listen] }));
});
