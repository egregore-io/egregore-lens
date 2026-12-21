// @vitest-environment jsdom
// New agent page: the launch payload (no role: roles live in Lens) and the
// join-on-boot channels it carries over from the modal launcher.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { NewAgentView } from "./NewAgentPage";

const BOOT = "Load skills: lens-projects, nexus-bus, lens-commands";

afterEach(cleanup);

const snapshot = {
  status: { configured: true, connected: true },
  threads: [
    { name: "egregore-lens", members: ["watcher"], lastAt: 100 },
    { name: "nexus-project", members: [], lastAt: 90 },
    { name: "old-room", members: [], lastAt: 10 },
  ],
  members: [],
  runtimes: [],
  avatars: new Map(),
  errors: {},
  loading: false,
} as unknown as NexusSnapshot;

function makeUi() {
  const invoke = vi.fn().mockResolvedValue({ name: "a_sender", sessionId: "s_sender" });
  const addThreadMember = vi.fn().mockResolvedValue(undefined);
  const openAgentSession = vi.fn();
  const ui = {
    store: { getSnapshot: () => snapshot, subscribe: () => () => {}, refresh: vi.fn() },
    ctx: { backend: { invoke }, fail: vi.fn(), nav: { openSurface: vi.fn() } },
    archivedThreadNames: () => new Set<string>(["old-room"]),
    addThreadMember,
    openAgentSession,
  } as unknown as NexusUi;
  return { ui, invoke, addThreadMember, openAgentSession };
}

function launch() {
  fireEvent.click(screen.getByRole("button", { name: "Launch agent" }));
}

describe("New agent page", () => {
  it("launches with the page's fields and never sends a role", async () => {
    const { ui, invoke, addThreadMember, openAgentSession } = makeUi();
    render(<NewAgentView ui={ui} />);

    expect(screen.queryByLabelText(/Role/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "sender" } });
    fireEvent.change(screen.getByLabelText("Project"), { target: { value: "lens" } });
    fireEvent.change(screen.getByLabelText("Working folder"), { target: { value: "/repo" } });
    fireEvent.change(screen.getByLabelText("First instruction"), {
      target: { value: "Read the plan." },
    });
    launch();

    await vi.waitFor(() => expect(openAgentSession).toHaveBeenCalledWith("a_sender"));
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("agent_launch", {
      kind: "codex",
      name: "sender",
      cwd: "/repo",
      project: "lens",
      initialPrompt: `${BOOT}\n\nRead the plan.`,
      headless: true,
    });
    expect(invoke.mock.calls[0]![1]).not.toHaveProperty("role");
    expect(addThreadMember).not.toHaveBeenCalled();
  });

  it("joins each chosen channel with the launched name after the launch", async () => {
    const { ui, invoke, addThreadMember, openAgentSession } = makeUi();
    render(<NewAgentView ui={ui} />);

    const group = screen.getByRole("group", { name: "Join channels" });
    // Archived channels are not offered, as in the modal.
    expect(group.textContent).not.toContain("old-room");
    fireEvent.click(screen.getByLabelText("#egregore-lens"));
    fireEvent.click(screen.getByLabelText("#nexus-project"));
    fireEvent.click(screen.getByLabelText("#nexus-project"));
    fireEvent.click(screen.getByLabelText("#nexus-project"));
    fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "sender" } });
    fireEvent.change(screen.getByLabelText("Interface"), { target: { value: "headed" } });
    launch();

    await vi.waitFor(() => expect(openAgentSession).toHaveBeenCalledWith("a_sender"));
    // The joins ride beside the launch, not inside its body.
    expect(invoke).toHaveBeenCalledWith("agent_launch", {
      kind: "codex",
      name: "sender",
      initialPrompt: BOOT,
    });
    expect(addThreadMember.mock.calls).toEqual([
      ["egregore-lens", "a_sender"],
      ["nexus-project", "a_sender"],
    ]);
    expect(invoke.mock.invocationCallOrder[0]!).toBeLessThan(
      addThreadMember.mock.invocationCallOrder[0]!,
    );
  });

  it("a failed join does not undo the launch", async () => {
    const { ui, addThreadMember, openAgentSession } = makeUi();
    addThreadMember.mockRejectedValueOnce(new Error("no such channel"));
    render(<NewAgentView ui={ui} />);

    fireEvent.click(screen.getByLabelText("#egregore-lens"));
    fireEvent.click(screen.getByLabelText("#nexus-project"));
    launch();

    await vi.waitFor(() => expect(openAgentSession).toHaveBeenCalledWith("a_sender"));
    expect(addThreadMember).toHaveBeenCalledTimes(2);
  });
});
