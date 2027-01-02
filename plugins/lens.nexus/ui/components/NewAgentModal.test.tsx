// @vitest-environment jsdom
// Operator protocol: separate tests for EVERY harness and every
// scenario the wire modal offers. A failure here is a Lens bug by definition;
// daemon-side rejections (e.g. headed pi) are asserted to SURFACE, loudly.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { NewAgentModal } from "./NewAgentModal";
import { addBaseSkill, addRoleSkill, resetProjectRolesStoreForTest } from "@/stores/roles";

// R-012: every launch's first prompt starts with the one boot line naming the
// skills; a typed prompt follows it in the same launch.
const BOOT = "Load skills: lens-projects, nexus-bus, lens-commands";

afterEach(() => {
  cleanup();
  resetProjectRolesStoreForTest();
});

const snapshot: NexusSnapshot = {
  status: { configured: true, connected: true },
  threads: [
    { name: "egregore-lens", members: ["watcher"], lastAt: 100 },
    { name: "nexus-project", members: [], lastAt: 90 },
  ],
  members: [],
  runtimes: [],
  avatars: new Map(),
  errors: {},
  loading: false,
} as unknown as NexusSnapshot;

function makeUi() {
  const invoke = vi.fn().mockResolvedValue({ name: "sender", sessionId: "s_sender" });
  const addThreadMember = vi.fn().mockResolvedValue(undefined);
  const refresh = vi.fn();
  const send = vi.fn().mockResolvedValue(undefined);
  const ui = {
    readHarnessAvailability: async () => null,
    store: { getSnapshot: () => snapshot, subscribe: () => () => {}, refresh },
    ctx: { backend: { invoke }, fail: vi.fn() },
    archivedThreadNames: () => new Set<string>(),
    addThreadMember,
    send,
  } as unknown as NexusUi;
  return { ui, invoke, addThreadMember, refresh, send };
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
    "agy",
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
        expect(onLaunched).toHaveBeenCalledWith("sender");
      });
      expect(invoke).toHaveBeenCalledWith("agent_launch", {
        kind: harness,
        name: `test-${harness}`,
        headless: true,
        initialPrompt: BOOT,
      });
    });
  }
});

describe("NewAgentModal — launch option contract", () => {
  it("keeps OpenCode on ACP in first chat Advanced", async () => {
    const { ui, invoke } = makeUi();
    render(<NewAgentModal ui={ui} onLaunched={vi.fn()} onClose={vi.fn()}
      availability={[{kind: "opencode", launchable: { headed: false, headless: true }}]}
      initialRole={null} initialName="sender" initialKind="opencode" initialPrompt="Hello" />);
    expect(screen.queryByRole("button", { name: /Headed PTY/ })).toBeNull();
    expect(screen.getByText(/OpenCode 2 cannot run in a terminal here yet\./)).toBeTruthy();
    fireEvent.click(launchButton());
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("agent_launch", {
      kind: "opencode", name: "sender", initialPrompt: "Hello", headless: true,
    }));
  });

  it("carries the draft into advanced setup and submits the edited instruction once", async () => {
    const { ui, invoke } = makeUi();
    render(<NewAgentModal ui={ui} onLaunched={vi.fn()} onClose={vi.fn()}
      initialRole={null} initialName="sender" initialKind="agy" initialPrompt="Read the plan" />);
    const selected = screen.getByRole("radio", { name: "agy" });
    expect(selected.getAttribute("aria-checked")).toBe("true");
    expect(selected.querySelector('[data-harness="agy"] img')).not.toBeNull();
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("sender");
    const prompt = screen.getByLabelText("Initial prompt") as HTMLTextAreaElement;
    expect(prompt.value).toBe("Read the plan");
    fireEvent.change(prompt, { target: { value: "Revise the plan" } });
    fireEvent.click(launchButton());
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    expect(invoke).toHaveBeenCalledWith("agent_launch", {
      kind: "agy", name: "sender", headless: true, initialPrompt: "Revise the plan",
    });
  });

  for (const kind of ["claude", "codex", "agy", "opencode", "hermes"] as const) {
    for (const headless of [false, true]) {
      for (const withPrompt of [false, true]) {
        it(`${kind} headless=${headless} prompt=${withPrompt} submits once`, async () => {
          const { ui, invoke, send } = makeUi();
          let finish!: (value: { name: string; sessionId: string }) => void;
          invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
          const { onLaunched } = renderModal(ui);
          nameAgent("launch-contract-agent");
          fireEvent.click(screen.getByRole("radio", { name: kind }));
          if (!headless) fireEvent.click(screen.getByRole("button", { name: /Headed PTY/ }));
          if (withPrompt) {
            fireEvent.click(screen.getByRole("button", { name: "+ Add initial prompt" }));
            fireEvent.change(screen.getByLabelText("Initial prompt"), {
              target: { value: "Read <var.cwd>.\nKeep Unicode: λ" },
            });
          }
          const button = launchButton();
          fireEvent.click(button);
          expect(button.disabled).toBe(true);
          fireEvent.click(button);
          expect(invoke).toHaveBeenCalledTimes(1);
          const expected = {
            kind,
            name: "launch-contract-agent",
            initialPrompt: withPrompt ? `${BOOT}\n\nRead <var.cwd>.\nKeep Unicode: λ` : BOOT,
            ...(headless ? { headless: true } : {}),
          };
          expect(invoke).toHaveBeenCalledWith("agent_launch", expected);
          expect(onLaunched).not.toHaveBeenCalled();
          finish({ name: "launch-contract-agent", sessionId: "s_launch_probe" });
          await vi.waitFor(() => expect(onLaunched).toHaveBeenCalledExactlyOnceWith("launch-contract-agent"));
          // The operator's prompt rides the same exact launch: no second send.
          expect(send).not.toHaveBeenCalled();

          // The optional composed gate consumes actual modal output, not a
          // second hand-written request that could drift from this component.
          const exportDir = process.env.LENS_LAUNCH_CONTRACT_DIR;
          if (exportDir) {
            appendFileSync(join(exportDir, "modal.jsonl"), JSON.stringify(invoke.mock.calls[0]![1]) + "\n");
          }
        });
      }
    }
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
    nameAgent("runner");
    expect(launchButton().disabled).toBe(false);
  });

  it("uses the only supported mode when the home launcher has no preloaded programs", async () => {
    const { ui, invoke } = makeUi();
    ui.readHarnessAvailability = vi.fn().mockResolvedValue({ harnesses: [
      { kind: "claude", launchable: { headed: true, headless: false } },
    ] });
    renderModal(ui);
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: /Headless/ })).toBeNull());
    nameAgent("sender");
    fireEvent.click(launchButton());
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("agent_launch", {
      kind: "claude", name: "sender", initialPrompt: BOOT,
    }));
  });

  it("project and working directory ride the launch body; no role is sent", async () => {
    const { ui, invoke } = makeUi();
    renderModal(ui);

    // Nexus is unopinionated: roles live in Lens, so the launcher has no Role.
    expect(screen.queryByLabelText(/Role/)).toBeNull();
    nameAgent("sender");
    fireEvent.change(screen.getByLabelText(/Project/), {
      target: { value: "lens" },
    });
    fireEvent.change(screen.getByLabelText(/Working directory/), {
      target: { value: "/repo" },
    });
    fireEvent.click(launchButton());

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("agent_launch", {
        kind: "claude",
        name: "sender",
        cwd: "/repo",
        project: "lens",
        headless: true,
        initialPrompt: BOOT,
      });
    });
    expect(invoke.mock.calls[0]![1]).not.toHaveProperty("role");
  });

  it("initial prompt is progressive disclosure and rides the launch after the boot line", async () => {
    const { ui, invoke, send } = makeUi();
    renderModal(ui);

    expect(screen.queryByLabelText("Initial prompt")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "+ Add initial prompt" }),
    );
    nameAgent("sender");
    fireEvent.change(screen.getByLabelText("Initial prompt"), {
      target: { value: "Read the plan." },
    });
    fireEvent.click(launchButton());

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("agent_launch", {
        kind: "claude",
        name: "sender",
        headless: true,
        initialPrompt: `${BOOT}\n\nRead the plan.`,
      });
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("join-on-boot adds the launched agent to each selected channel", async () => {
    const { ui, invoke, addThreadMember } = makeUi();
    const { onLaunched } = renderModal(ui);

    fireEvent.click(
      screen.getByRole("button", { name: "+ Join channels on boot" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "#egregore-lens" }));
    fireEvent.click(screen.getByRole("button", { name: "#nexus-project" }));
    nameAgent("sender");
    fireEvent.click(launchButton());

    await vi.waitFor(() => {
      expect(onLaunched).toHaveBeenCalled();
    });
    expect(invoke).toHaveBeenCalledWith("agent_launch", {
      kind: "claude",
      name: "sender",
      headless: true,
      initialPrompt: BOOT,
    });
    // Joins use the LAUNCH RESULT name (daemon may stage a_* identities).
    expect(addThreadMember).toHaveBeenCalledWith("egregore-lens", "sender");
    expect(addThreadMember).toHaveBeenCalledWith("nexus-project", "sender");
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

  it("the boot line carries the project's preloads for that project (R-012)", async () => {
    addBaseSkill("lens", "code-review");
    addRoleSkill("lens", "pm", "board-pm");
    const { ui, invoke } = makeUi();
    renderModal(ui);
    nameAgent("sender");
    fireEvent.change(screen.getByLabelText(/Project/), { target: { value: "lens" } });
    fireEvent.click(launchButton());
    await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
    const body = invoke.mock.calls[0]![1] as { initialPrompt: string };
    // No role is chosen at launch, so no role skills; one line, names only.
    expect(body.initialPrompt).toBe(`${BOOT}, code-review`);
    expect(body.initialPrompt.split("\n")).toHaveLength(1);
  });

  it("Cancel closes without launching", () => {
    const { ui, invoke } = makeUi();
    const onClose = vi.fn();
    renderModal(ui, vi.fn(), onClose);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("moves harness selection with arrow keys and exposes pressed state on channels and launch modes", () => {
    const { ui } = makeUi();
    renderModal(ui);

    const claude = screen.getByRole("radio", { name: "claude" });
    const codex = screen.getByRole("radio", { name: "codex" });
    const hermes = screen.getByRole("radio", { name: "hermes" });
    expect(claude.tabIndex).toBe(0);
    expect(codex.tabIndex).toBe(-1);

    claude.focus();
    fireEvent.keyDown(claude, { key: "ArrowRight" });
    expect(codex.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(codex);

    fireEvent.keyDown(codex, { key: "End" });
    expect(hermes.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(hermes);

    fireEvent.click(screen.getByRole("button", { name: "+ Join channels on boot" }));
    const channelBtn = screen.getByRole("button", { name: "#egregore-lens" });
    expect(channelBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(channelBtn);
    expect(channelBtn.getAttribute("aria-pressed")).toBe("true");

    const headlessBtn = screen.getByRole("button", { name: /Headless/ });
    expect(headlessBtn.getAttribute("aria-pressed")).toBe("true");
  });
});
