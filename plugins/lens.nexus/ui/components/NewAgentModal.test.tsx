// @vitest-environment jsdom
// Owner protocol (2026-07-10): separate tests for EVERY harness and every
// scenario the wire modal offers. A failure here is a Lens bug by definition;
// daemon-side rejections (e.g. headed pi) are asserted to SURFACE, loudly.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { NewAgentModal } from "./NewAgentModal";

afterEach(cleanup);

const snapshot: NexusSnapshot = {
  status: { configured: true, connected: true },
  threads: [
    { name: "egregore-lens", members: ["indigo"], lastAt: 100 },
    { name: "nexus-project", members: [], lastAt: 90 },
  ],
  members: [],
  runtimes: [],
  avatars: new Map(),
  errors: {},
  loading: false,
} as unknown as NexusSnapshot;

function makeUi() {
  const invoke = vi.fn().mockResolvedValue({ name: "alpha", sessionId: "s_alpha" });
  const addThreadMember = vi.fn().mockResolvedValue(undefined);
  const refresh = vi.fn();
  const ui = {
    store: { getSnapshot: () => snapshot, subscribe: () => () => {}, refresh },
    ctx: { backend: { invoke }, fail: vi.fn() },
    archivedThreadNames: () => new Set<string>(),
    addThreadMember,
  } as unknown as NexusUi;
  return { ui, invoke, addThreadMember, refresh };
}

function renderModal(ui: NexusUi, onLaunched = vi.fn(), onClose = vi.fn()) {
  render(<NewAgentModal ui={ui} onClose={onClose} onLaunched={onLaunched} />);
  return { onLaunched, onClose };
}

function nameAgent(value: string) {
  fireEvent.change(screen.getByLabelText("Name"), { target: { value } });
}

function launchButton(): HTMLButtonElement {
  return screen.getByRole("button", {
    name: "Launch agent",
  }) as HTMLButtonElement;
}

describe("NewAgentModal — per-harness launches", () => {
  for (const harness of [
    "claude",
    "codex",
    "opencode",
    "hermes",
  ] as const) {
    it(`launches a ${harness} agent with kind=${harness}`, async () => {
      const { ui, invoke } = makeUi();
      const { onLaunched } = renderModal(ui);

      fireEvent.click(screen.getByRole("radio", { name: harness }));
      nameAgent(`test-${harness}`);
      fireEvent.click(launchButton());

      await vi.waitFor(() => {
        expect(onLaunched).toHaveBeenCalledWith("alpha");
      });
      expect(invoke).toHaveBeenCalledWith("agent_launch", {
        kind: harness,
        name: `test-${harness}`,
      });
    });
  }
});

describe("NewAgentModal — scenarios", () => {
  it("gates Launch on a non-empty name (wire)", () => {
    const { ui, invoke } = makeUi();
    renderModal(ui);

    expect(launchButton().disabled).toBe(true);
    fireEvent.click(launchButton());
    expect(invoke).not.toHaveBeenCalled();

    nameAgent("  ");
    expect(launchButton().disabled).toBe(true);
    nameAgent("pylon");
    expect(launchButton().disabled).toBe(false);
  });

  it("Headless mode sends headless:true; Headed PTY (default) omits it", async () => {
    const { ui, invoke } = makeUi();
    renderModal(ui);

    nameAgent("alpha");
    fireEvent.click(screen.getByRole("button", { name: /Headless/ }));
    fireEvent.click(launchButton());

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("agent_launch", {
        kind: "claude",
        name: "alpha",
        headless: true,
      });
    });
  });

  it("project, role, and working directory ride the launch body", async () => {
    const { ui, invoke } = makeUi();
    renderModal(ui);

    nameAgent("alpha");
    fireEvent.change(screen.getByLabelText(/Project/), {
      target: { value: "lens" },
    });
    fireEvent.change(screen.getByLabelText(/Role/), {
      target: { value: "reviewer" },
    });
    fireEvent.change(screen.getByLabelText(/Working directory/), {
      target: { value: "/repo" },
    });
    fireEvent.click(launchButton());

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("agent_launch", {
        kind: "claude",
        name: "alpha",
        role: "reviewer",
        cwd: "/repo",
        project: "lens",
      });
    });
  });

  it("initial prompt is progressive disclosure and rides the body", async () => {
    const { ui, invoke } = makeUi();
    renderModal(ui);

    expect(screen.queryByLabelText("Initial prompt")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "+ Add initial prompt" }),
    );
    nameAgent("alpha");
    fireEvent.change(screen.getByLabelText("Initial prompt"), {
      target: { value: "Read the plan." },
    });
    fireEvent.click(launchButton());

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("agent_launch", {
        kind: "claude",
        name: "alpha",
        initialPrompt: "Read the plan.",
      });
    });
  });

  it("join-on-boot adds the launched agent to each selected channel", async () => {
    const { ui, invoke, addThreadMember } = makeUi();
    const { onLaunched } = renderModal(ui);

    fireEvent.click(
      screen.getByRole("button", { name: "+ Join channels on boot" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "#egregore-lens" }));
    fireEvent.click(screen.getByRole("button", { name: "#nexus-project" }));
    nameAgent("alpha");
    fireEvent.click(launchButton());

    await vi.waitFor(() => {
      expect(onLaunched).toHaveBeenCalled();
    });
    expect(invoke).toHaveBeenCalledWith("agent_launch", {
      kind: "claude",
      name: "alpha",
    });
    // Joins use the LAUNCH RESULT name (daemon may stage a_* identities).
    expect(addThreadMember).toHaveBeenCalledWith("egregore-lens", "alpha");
    expect(addThreadMember).toHaveBeenCalledWith("nexus-project", "alpha");
  });

  it("a daemon rejection surfaces in the modal instead of vanishing", async () => {
    const { ui, invoke } = makeUi();
    invoke.mockRejectedValueOnce(
      new Error(
        "hermes headed launch requires the tmux gateway bridge; relaunch with --backend tmux",
      ),
    );
    const { onLaunched } = renderModal(ui);

    fireEvent.click(screen.getByRole("radio", { name: "hermes" }));
    nameAgent("test-hermes");
    fireEvent.click(launchButton());

    await vi.waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "tmux gateway bridge",
      );
    });
    expect(onLaunched).not.toHaveBeenCalled();
    // The modal stays open for a retry.
    expect(screen.getByRole("heading", { name: "New agent" })).toBeTruthy();
  });

  it("Cancel closes without launching", () => {
    const { ui, invoke } = makeUi();
    const onClose = vi.fn();
    renderModal(ui, vi.fn(), onClose);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });
});
