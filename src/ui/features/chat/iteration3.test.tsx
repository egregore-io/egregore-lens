// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import {
  resetSurfaceHeadersForTest,
  useSurfaceHeader,
  type SurfaceHeaderDeclaration,
} from "@/ui/workbench/frame/surfaceHeader";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatContractProvider } from "./chatContractContext";
import { AuxiliaryChatBar } from "./composer/AuxiliaryChatBar";
import { ComposerInput } from "./composer/ComposerInput";
import { ToolCallRow } from "./rows/ToolCallRow";
import { ChatCodeBlock } from "./rendering/ChatCodeBlock";
import { openFloatingShell } from "@/ui/scaffolds/shell/openFloatingShell";
import { ShellSurface, resetShellLocalStateForTest } from "@/ui/scaffolds/shell/ShellSurface";

const requestExplorerFileOpen = vi.fn();

vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => null }));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: vi.fn().mockResolvedValue({ groups: [] }) }),
}));
vi.mock("@/stores/userActions", () => ({
  fireUserAction: (action: () => unknown) => action(),
  surfaceUserActionError: vi.fn(),
}));
vi.mock("@/stores/ai/scaffolds", () => ({
  useScaffoldPortForSurface: () => ({
    getScaffold: () => ({
      status: "ready",
      state: { command_history: [], current_directory: null },
    }),
    invoke: vi.fn(),
    scaffolds: [],
  }),
}));

const mockReadFile = vi.fn();
const mockRuntime = {
  workspace: {
    readFile: (...args: unknown[]) => mockReadFile(...args),
  },
};
const requestPaneActivation = vi.fn();

vi.mock("@/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime")>();
  return {
    ...actual,
    useLensRuntimeOptional: () => mockRuntime,
  };
});

vi.mock("@/ui/workbench/routing", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ui/workbench/routing")>();
  return {
    ...actual,
    requestPaneActivation: (...args: unknown[]) => requestPaneActivation(...args),
  };
});

vi.mock("@/stores/workbench/explorer", () => ({
  requestExplorerFileOpen: (...args: unknown[]) => requestExplorerFileOpen(...args),
}));
vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => ({
    selectedId: null,
    sessions: [],
    select: vi.fn(),
    create: vi.fn(),
  }),
  useSessionStore: (selector?: (s: Record<string, unknown>) => unknown) => {
    const state = {
      selectedId: null,
      sessions: [],
      selectedWorkspaceId: null,
      sessionsById: {},
    };
    return typeof selector === "function" ? selector(state) : state;
  },
}));

const openFloatingSurface = vi.fn(() => "float-shell-new");
const dockFloatingSurface = vi.fn();
const focusFloatingSurface = vi.fn();
const focusSurface = vi.fn();

const mockLayoutPort = {
  state: {
    surfaces: {
      "float-shell": { id: "float-shell", kind: "shell", title: "Shell" },
    },
    floating: [
      { id: "overlay-shell", ref: { surfaceId: "float-shell" } },
    ],
    regions: {
      main: { activeSurfaceId: null, tree: null },
      left: { mode: "closed", tree: null },
      right: { mode: "closed", tree: null },
      bottom: { mode: "closed", tree: null },
    },
  },
  openFloatingSurface,
  dockFloatingSurface,
  focusFloatingSurface,
  focusSurface,
};

vi.mock("@/stores/workbench/layout/layoutStore", () => ({
  useLayout: () => mockLayoutPort,
  useLayoutPort: () => mockLayoutPort,
  useLayoutPortOptional: () => mockLayoutPort,
}));

afterEach(() => {
  cleanup();
  resetSurfaceHeadersForTest();
  resetShellLocalStateForTest();
  requestExplorerFileOpen.mockReset();
  requestPaneActivation.mockReset();
  mockReadFile.mockReset();
  openFloatingSurface.mockReset();
  dockFloatingSurface.mockReset();
  focusFloatingSurface.mockReset();
  focusSurface.mockReset();
});

function HeaderDeclarer({ decl }: { decl: SurfaceHeaderDeclaration }) {
  useSurfaceHeader(decl);
  return <div data-testid="body">body</div>;
}

describe("Iteration 3 header centered seat and floating Shell (A-020..A-031, B-114..B-117)", () => {
  it("keeps distinct Shell drafts separate with the production contribution ID", () => {
    const first = render(<ShellSurface paneId="shell" pane={{ id: "first-shell", kind: "shell" } as never} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "echo first draft" } });
    first.unmount();
    render(<ShellSurface paneId="shell" pane={{ id: "second-shell", kind: "shell" } as never} />);
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("");
  });

  it("keeps an unsent Shell command across floating-to-right dock", () => {
    const shell = (placement: "overlay" | "rail") => (
      <SurfaceFrame
        frameKey="float-shell"
        placement={placement}
        title="Shell"
        policy={() => ({ placement, title: "Shell", handlers: {} })}
      >
        <ShellSurface pane={{ id: "float-shell", kind: "shell", title: "Shell" } as never} />
      </SurfaceFrame>
    );
    // Real docking moves the same surface ID between these separate React trees.
    const layout = (docked: boolean) => (
      <>
        <section data-seat="floating">{!docked && shell("overlay")}</section>
        <section data-seat="right">{docked && shell("rail")}</section>
      </>
    );
    const view = render(layout(false));
    const input = screen.getByRole("textbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "echo unsent" } });
    expect(input.value).toBe("echo unsent");
    fireEvent.click(screen.getByRole("button", { name: "Dock to right rail" }));
    expect(dockFloatingSurface).toHaveBeenCalledWith("overlay-shell", "right");
    view.rerender(layout(true));
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("echo unsent");
  });

  it("renders centered kind:'center' items in split placement and omits them in rail placement", () => {
    const decl: SurfaceHeaderDeclaration = {
      identity: {
        title: "trisha",
        leading: <button type="button">← Chat</button>,
      },
      items: [
        {
          id: "chat-tools",
          label: "Chat tools",
          kind: "center",
          content: <div data-testid="centered-pair">shell+inbox</div>,
        },
      ],
    };

    const split = render(
      <SurfaceFrame
        frameKey="split-1"
        placement="split"
        title="trisha"
        policy={() => ({ placement: "split", title: "trisha", handlers: {} })}
      >
        <HeaderDeclarer decl={decl} />
      </SurfaceFrame>,
    );
    expect(screen.getByTestId("centered-pair")).toBeTruthy();
    expect(screen.getByRole("button", { name: "← Chat" })).toBeTruthy();
    split.unmount();

    render(
      <SurfaceFrame
        frameKey="rail-1"
        placement="rail"
        title="trisha"
        policy={() => ({ placement: "rail", title: "trisha", handlers: {} })}
      >
        <HeaderDeclarer decl={decl} />
      </SurfaceFrame>,
    );
    expect(screen.queryByTestId("centered-pair")).toBeNull();
  });

  it("routes openFloatingShell to openFloatingSurface with shell kind and cwd", () => {
    openFloatingShell(
      {
        state: {
          surfaces: {},
          floating: [],
          regions: { right: { mode: "closed", tree: null } },
        },
        openFloatingSurface,
        focusFloatingSurface,
        focusSurface,
      } as never,
      { cwd: "/workspace/egregore-lens", title: "Shell · egregore-lens" },
    );
    expect(openFloatingSurface).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "shell",
        title: "Shell · egregore-lens",
        params: {
          contributionId: "shell",
          cwd: "/workspace/egregore-lens",
        },
      }),
      expect.any(Object),
    );
  });

  it("renders floating Shell with cwd header, Clear, Dock to right rail, honest Run button, and footer copy", () => {
    render(
      <SurfaceFrame
        frameKey="float-shell"
        placement="overlay"
        title="Shell"
        policy={() => ({ placement: "overlay", title: "Shell", handlers: {} })}
      >
        <ShellSurface
          pane={{ id: "float-shell", kind: "shell", title: "Shell", params: { cwd: "/home/user/Projects/egregore-lens" } } as never}
        />
      </SurfaceFrame>,
    );

    expect(screen.getAllByText(/egregore-lens/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Your own shell, not the agent's terminal")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Clear" })).toBeTruthy();

    const runBtn = screen.getByRole("button", { name: "Run command" });
    expect(runBtn.hasAttribute("disabled")).toBe(true);

    const dockBtn = screen.getByRole("button", { name: "Dock to right rail" });
    fireEvent.click(dockBtn);
    expect(dockFloatingSurface).toHaveBeenCalledWith("overlay-shell", "right");
  });
});

describe("Iteration 3 composer controls, compact rail, and channel footer (A-032..A-055, A-171)", () => {
  it("supports dedicated /, Context popover Compact (draft-preserving) + Open Brief, Monitor door, and project/folder/branch scope", () => {
    const runCompact = vi.fn();
    const inspectBrief = vi.fn();
    const openTerminal = vi.fn();
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "agent-1", scope: "primary" },
      transcript: { rows: [], messages: [] },
      composer: {
        inFlight: false,
        submit: vi.fn(),
        compactAction: { label: "Compact", run: runCompact },
        inspectBrief,
        terminalDoor: { label: "Open trisha's terminal", onOpen: openTerminal },
        workingDirectory: {
          status: "reported",
          project: "Egregore",
          path: "/home/user/Projects/egregore-lens",
          branch: "feat/lens-redesign-i3",
        },
      },
      addOns: {
        commands: {
          items: [
            {
              name: "compact",
              description: "Compact session history",
            },
          ],
        },
        telemetry: {
          context: {
            state: "Live",
            remainingPercent: 68,
            summary: "64k / 200k tokens used",
          },
          usage: {
            state: "Live",
            windows: [],
          },
        },
      },
    });

    render(
      <ChatContractProvider contract={contract}>
        <AuxiliaryChatBar>
          <ComposerInput />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    // Dedicated / button opens the slash command palette when commands are wired.
    fireEvent.click(screen.getByTestId("composer-slash-button"));
    expect(screen.getByText("Compact session history")).toBeTruthy();

    // Keep user draft text and invoke Compact from the Context popover -> draft preserved.
    fireEvent.change(textarea, { target: { value: "keep my unsent draft" } });
    const ring = document.querySelector(".lens-composer-usage-ring") as HTMLElement;
    expect(ring).not.toBeNull();
    fireEvent.click(ring);
    expect(screen.getByTestId("composer-context-summary").textContent).toContain(
      "64k / 200k tokens used",
    );
    fireEvent.click(screen.getByTestId("composer-context-compact-btn"));
    expect(runCompact).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe("keep my unsent draft");

    // Open Brief from Context popover.
    fireEvent.click(ring);
    fireEvent.click(screen.getByTestId("composer-context-open-brief-btn"));
    expect(inspectBrief).toHaveBeenCalledTimes(1);

    // Monitor door invokes terminal door callback.
    fireEvent.click(screen.getByTestId("composer-terminal-door"));
    expect(openTerminal).toHaveBeenCalledTimes(1);

    // Scope footer shows project, folder, and branch.
    const footer = document.querySelector(".lens-composer-scope-bar") as HTMLElement;
    expect(footer).not.toBeNull();
    expect(footer.textContent).toContain("Egregore");
    expect(footer.textContent).toContain("egregore-lens");
    expect(footer.textContent).toContain("feat/lens-redesign-i3");
  });

  it("renders compact rail composer omitting monitor door, context ring, and project label (A-055)", () => {
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "agent-rail", scope: "primary" },
      transcript: { rows: [], messages: [] },
      composer: {
        inFlight: false,
        submit: vi.fn(),
        terminalDoor: { label: "Open trisha's terminal", onOpen: vi.fn() },
        workingDirectory: {
          status: "reported",
          project: "Egregore",
          path: "/home/user/Projects/egregore-lens",
        },
      },
      addOns: {
        telemetry: {
          context: { state: "Live", remainingPercent: 70 },
          usage: { state: "Live", windows: [] },
        },
      },
    });

    render(
      <SurfaceFrame
        frameKey="rail-composer"
        placement="rail"
        title="trisha"
        policy={() => ({ placement: "rail", title: "trisha", handlers: {} })}
      >
        <ChatContractProvider contract={contract}>
          <AuxiliaryChatBar>
            <ComposerInput />
          </AuxiliaryChatBar>
        </ChatContractProvider>
      </SurfaceFrame>,
    );

    expect(screen.queryByTestId("composer-terminal-door")).toBeNull();
    expect(document.querySelector(".lens-composer-usage-ring")).toBeNull();
    const footer = document.querySelector(".lens-composer-scope-bar") as HTMLElement;
    expect(footer).not.toBeNull();
    expect(footer.textContent).toContain("egregore-lens");
    expect(footer.textContent).not.toContain("Egregore");
  });

  it("renders channel scope footer with member count (A-171)", () => {
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "ch-1", scope: "primary" },
      transcript: { rows: [], messages: [] },
      composer: {
        inFlight: false,
        submit: vi.fn(),
        channelFooter: {
          name: "core-leads",
          description: "Release coordination",
        },
      },
    });

    render(
      <ChatContractProvider contract={contract}>
        <AuxiliaryChatBar>
          <ComposerInput />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    const chFooter = screen.getByTestId("composer-channel-footer");
    expect(chFooter.textContent).toContain("core-leads");
    expect(chFooter.textContent).toContain("Release coordination");
  });
});

describe("Iteration 3 transcript tool raw payload & code card Open (A-087, A-093..A-094)", () => {
  it("toggles Raw payload directly on an expanded ToolCallRow (A-087)", () => {
    render(
      <ToolCallRow
        chip={{
          id: "tc-1",
          kind: "tool_call",
          name: "read_file",
          status: "done",
          timestamp: 1,
          params: { path: "src/app.tsx" },
          result: { lines: 42 },
        }}
      />,
    );

    // Expand tool card first.
    const summaryTrigger = document.querySelector(".lens-tool-row-expand") as HTMLElement;
    fireEvent.click(summaryTrigger);
    const rawToggle = screen.getByRole("button", { name: "Raw payload" });
    expect(rawToggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(rawToggle);
    expect(rawToggle.getAttribute("aria-pressed")).toBe("true");
    const rawCode = document.querySelector(".lens-raw-code");
    expect(rawCode?.textContent).toContain('"path": "src/app.tsx"');
  });

  it("shows code card filename and <> Open button only for a proved file, opening via Files pane reveal (A-093..A-094)", async () => {
    mockReadFile.mockResolvedValueOnce({
      path: "src/ui/App.tsx",
      contents: "const x = 1;\n",
      size: 13,
      binary: false,
      truncated: false,
    });
    render(
      <ChatCodeBlock className="language-ts:src/ui/App.tsx">
        {"const x = 1;\n"}
      </ChatCodeBlock>,
    );

    expect(screen.getByText("src/ui/App.tsx")).toBeTruthy();
    const openBtn = await screen.findByTestId("chat-code-open-file");
    fireEvent.click(openBtn);
    expect(requestPaneActivation).toHaveBeenCalledWith("files", { reveal: true });
    expect(requestExplorerFileOpen).toHaveBeenCalledWith("src/ui/App.tsx");
  });

  it("withholds <> Open button when a fence filename is not proved by workspace read", async () => {
    mockReadFile.mockRejectedValueOnce(new Error("ENOENT"));
    render(
      <ChatCodeBlock className="language-ts:does/not/exist.ts">
        {"const y = 2;\n"}
      </ChatCodeBlock>,
    );

    expect(screen.getByText("does/not/exist.ts")).toBeTruthy();
    await waitFor(() => expect(mockReadFile).toHaveBeenCalled());
    expect(screen.queryByTestId("chat-code-open-file")).toBeNull();
  });

  it("opens the backend-proved file rather than resolving its relative name again", async () => {
    mockReadFile.mockResolvedValueOnce({
      path: "/repo-a/src/app.ts",
      contents: "",
      size: 1,
      binary: false,
      truncated: false,
    });
    render(<ChatCodeBlock className="language-ts:src/app.ts">{"const x = 1;"}</ChatCodeBlock>);
    fireEvent.click(await screen.findByTestId("chat-code-open-file"));
    expect(requestExplorerFileOpen).toHaveBeenCalledWith("/repo-a/src/app.ts");
  });

  it("explicitly reveals an already-selected Files rail instead of only focusing it", async () => {
    const previousRight = mockLayoutPort.state.regions.right;
    Object.assign(mockLayoutPort.state.regions, {
      right: {
        mode: "open",
        activeSurfaceId: "right-files",
        tree: { type: "leaf", id: "files-leaf", surfaceId: "right-files" },
      },
    });
    const surfaces = mockLayoutPort.state.surfaces as Record<string, unknown>;
    surfaces["right-files"] = { id: "right-files", kind: "files", title: "Files" };
    const revealCue = vi.fn();
    window.addEventListener("lens:workbench-surface-open-requested", revealCue);
    try {
      mockReadFile.mockResolvedValueOnce({
        path: "/repo/src/reveal.ts",
        contents: "",
        size: 1,
        binary: false,
        truncated: false,
      });
      render(<ChatCodeBlock className="language-ts:src/reveal.ts">{"const x = 1;"}</ChatCodeBlock>);
      fireEvent.click(await screen.findByTestId("chat-code-open-file"));
      expect(requestExplorerFileOpen).toHaveBeenCalledWith("/repo/src/reveal.ts", { targetSurfaceId: "right-files" });
      const explicitlyRevealed =
        requestPaneActivation.mock.calls.some(([, options]) => (options as { reveal?: boolean } | undefined)?.reveal === true) ||
        revealCue.mock.calls.some(([event]) => (event as CustomEvent<{ surfaceId?: string; regionId?: string }>).detail.surfaceId === "right-files" || (event as CustomEvent<{ surfaceId?: string; regionId?: string }>).detail.regionId === "right");
      expect(explicitlyRevealed).toBe(true);
    } finally {
      window.removeEventListener("lens:workbench-surface-open-requested", revealCue);
      Object.assign(mockLayoutPort.state.regions, { right: previousRight });
      delete surfaces["right-files"];
    }
  });
});
