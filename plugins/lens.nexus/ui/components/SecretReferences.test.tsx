// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SecretReferences } from "./NexusManagerPanels";

afterEach(cleanup);

const voice = { models: [{ type: "speech-to-text", name: "whisper", endpoint: "https://s.example/v1", keyRef: "secret://transcription" }] };
const backendWith = (vault: unknown) => ({
  invoke: vi.fn(async (cmd: string) => (cmd === "voice_models" ? voice : cmd === "admin_secrets_list" ? vault : {})),
});

describe("Tool & API secrets", () => {
  it("marks vault references Linked, lists tool references and expands the agents that can use one", async () => {
    const backend = backendWith({
      available: true,
      secrets: [
        { ref: "secret://transcription", label: "Transcription", linked: true, usedBy: [], agents: [] },
        { ref: "secret://workspace_tools", label: "Workspace tools", linked: true, usedBy: [{ kind: "tool", label: "Tools" }],
          agents: [{ agentId: "a_designer", name: "Designer", project: "Lens" }, { agentId: "a_reviewer", name: "Reviewer", project: "Nexus" }] },
      ],
    });
    const onOpenProfile = vi.fn();
    render(<SecretReferences backend={backend as never} onOpenProfile={onOpenProfile} />);
    const voiceRow = (await screen.findByText("Transcription")).closest("[data-secret-ref]")!;
    await waitFor(() => expect(within(voiceRow as HTMLElement).getByText("Linked")).toBeTruthy());
    expect(within(voiceRow as HTMLElement).getByText("Used by Voice · whisper")).toBeTruthy();
    const tools = screen.getByText("Workspace tools").closest("button")!;
    expect(within(tools).getByText("Available to two agents")).toBeTruthy();
    expect(screen.queryByText("Not reported by this Gateway yet")).toBeNull();
    fireEvent.click(tools);
    const agents = screen.getByTestId("nexus-secret-agents");
    fireEvent.click(within(agents).getByText("Reviewer"));
    expect(onOpenProfile).toHaveBeenCalledWith("a_reviewer");
  });

  it("keeps its own voice references and the not-reported row when the Gateway refuses", async () => {
    const backend = backendWith({ available: false });
    render(<SecretReferences backend={backend as never} />);
    expect(await screen.findByText("Waiting for vault")).toBeTruthy();
    expect(backend.invoke).toHaveBeenCalledWith("admin_secrets_list");
    expect(screen.getByText("Not reported by this Gateway yet")).toBeTruthy();
  });
});
