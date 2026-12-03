// @vitest-environment jsdom
// T-970: "+" (New pane) → Terminal, and the ">_" Shell buttons, open the user's own shell as a
// REAL PTY (login shell, project folder) through the SAME TerminalPane as agent terminals —
// never the static scaffold prompt ("user:~/.nexus/agents/…$") that took no input.
import { createRequire } from "node:module";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import type {
  PaneContributionRenderProps,
  SurfaceInstance,
  SurfaceOpenInput,
} from "@/ui/workbench/protocol";
import { resolvePaneContribution } from "@/ui/workbench/protocol/paneContributions";
import { clearPanePickerContributionsForTest } from "@/ui/workbench/protocol/panePickerContribution";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { NewPanePicker } from "@/ui/workbench/surfaces/NewPanePicker";
import {
  registerNativePanePickerContributions,
  resetNativePanePickerContributionsForTest,
} from "@/ui/workbench/surfaces/nativePanePickerContributions";
import { isShellSurfaceOpen, openFloatingShell } from "@/ui/scaffolds/shell/openFloatingShell";
import { agentTerminalEndpoint } from "../../../plugins/lens.nexus/ui/terminalEndpoint";
import { clearTerminalProvidersForTest } from "./provider/terminalProviderRegistry";
import { registerTerminalPane, terminalPaneContribution } from "./register";
import { clearTerminalSessionsForTest } from "./terminalSessionRegistry";

const mocks = vi.hoisted(() => ({
  shellCwd: null as string | null,
  convertSurface: vi.fn(),
  engines: [] as Array<{ host: HTMLElement; onData: (data: string) => void }>,
}));

vi.mock("@/ui/terminal/useLocalShellCwd", () => ({
  useLocalShellCwd: () => mocks.shellCwd,
  useLocalShellCwdFor: () => mocks.shellCwd,
}));

vi.mock("@/stores/workbench/layout", () => {
  const port = { convertSurface: mocks.convertSurface };
  return { useLayoutPort: () => port, useLayoutPortOptional: () => port };
});

// Fake VT engine: the Ghostty/WASM engine is proven in wtermGhosttyAdapter tests; here we
// assert the wiring from the Shell card to a PTY attach and back.
vi.mock("./engine/wtermGhosttyAdapter", () => ({
  createWtermGhosttyAdapter: vi.fn(
    async (host: HTMLElement, options: { onData(data: string): void }) => {
      mocks.engines.push({ host, onData: options.onData });
      return {
        write(data: string | Uint8Array) {
          host.append(
            document.createTextNode(
              typeof data === "string" ? data : new TextDecoder().decode(data),
            ),
          );
        },
        resize: vi.fn(),
        resizeToFit: vi.fn(() => ({ cols: 80, rows: 24 })),
        focus: vi.fn(),
        dispose: vi.fn(),
        snapshotText: () => host.textContent ?? "",
      };
    },
  ),
}));

type Frame = { attachId: string; kind: string; data?: string };

function installBridge() {
  let emit: (frame: Frame) => void = () => {};
  const bridge = {
    terminalAttach: vi.fn(async (_input: Record<string, unknown>) => ({ attachId: "pty-1" })),
    terminalInput: vi.fn(async () => {}),
    terminalResize: vi.fn(async () => {}),
    terminalDetach: vi.fn(async () => {}),
    on: vi.fn((_event: string, listener: (frame: Frame) => void) => {
      emit = listener;
      return () => {};
    }),
  };
  Object.defineProperty(window, "lensElectron", { configurable: true, value: bridge });
  return { bridge, emit: (frame: Frame) => emit(frame) };
}

function pickerProps(): PaneContributionRenderProps {
  return {
    paneId: "new_pane",
    slot: "right",
    pane: {
      id: "pane-picker",
      kind: "picker",
      slot: "right",
      chrome: "inspector",
      active: true,
      surfaceId: "surface-picker",
      title: "New pane",
    },
  };
}

function asSurface(input: SurfaceOpenInput, id = "surface-shell"): SurfaceInstance {
  return {
    id,
    kind: input.kind,
    title: input.title ?? "Terminal",
    closePolicy: "close-leaf",
    regionAffinity: "right",
    ...(input.terminalBinding ? { terminalBinding: input.terminalBinding } : {}),
  } as SurfaceInstance;
}

function clickShellCard(): SurfaceOpenInput {
  render(<NewPanePicker {...pickerProps()} />);
  fireEvent.click(screen.getByTestId("newpane-terminal"));
  expect(mocks.convertSurface).toHaveBeenCalledTimes(1);
  const [sourceId, input] = mocks.convertSurface.mock.calls[0] as [string, SurfaceOpenInput];
  expect(sourceId).toBe("surface-picker");
  return input;
}

function mountSurface(surface: SurfaceInstance) {
  const pane = surfaceToPane(surface, true);
  const contribution = resolvePaneContribution(pane);
  const Render = contribution!.Render;
  render(<Render paneId={pane.componentId ?? pane.id} slot="right" pane={pane} />);
  return contribution;
}

function expectNoStaticPrompt() {
  expect(document.querySelector(".lens-scaffold-shell-prompt-label")).toBeNull();
  expect(document.querySelector("[data-testid='lens-shell-surface']")).toBeNull();
  expect(screen.queryByPlaceholderText(/native session shell/i)).toBeNull();
  expect(document.body.textContent ?? "").not.toMatch(/user:\s*~/);
}

describe("T-970 Shell tab is a live PTY", () => {
  beforeEach(() => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    clearPanePickerContributionsForTest();
    resetNativePanePickerContributionsForTest();
    clearTerminalProvidersForTest();
    clearTerminalSessionsForTest();
    registerNativePanePickerContributions();
    registerTerminalPane();
    mocks.convertSurface.mockReset();
    mocks.engines.length = 0;
    mocks.shellCwd = "/home/u/Projects/acme";
  });

  afterEach(() => {
    cleanup();
    clearTerminalSessionsForTest();
    clearTerminalProvidersForTest();
    Reflect.deleteProperty(window, "lensElectron");
    vi.restoreAllMocks();
  });

  it("the Shell card opens the terminal surface wired to a login-shell PTY spawn in the project folder", async () => {
    const { bridge, emit } = installBridge();
    const input = clickShellCard();

    expect(input).toMatchObject({
      kind: "terminal",
      terminalBinding: {
        endpoint: {
          providerId: "lens.plugins.local.terminal",
          endpointId: "local-shell:/home/u/Projects/acme",
          writable: true,
          resizePty: true,
          metadata: { cwd: "/home/u/Projects/acme" },
        },
      },
    });

    mountSurface(asSurface(input));
    await waitFor(() => expect(bridge.terminalAttach).toHaveBeenCalledTimes(1));
    const attach = bridge.terminalAttach.mock.calls[0]![0];
    expect(attach).toEqual({
      endpointId: "local-shell:/home/u/Projects/acme",
      writable: true,
      resizePty: true,
      cwd: "/home/u/Projects/acme",
    });
    // No command: the host resolves the user's login shell ($SHELL) through its allowlist.
    expect(attach).not.toHaveProperty("command");
    expect(attach).not.toHaveProperty("args");
    expect(attach).not.toHaveProperty("allowedCommands");

    // Live both ways: PTY output reaches the screen, keystrokes reach the PTY.
    await waitFor(() => expect(mocks.engines).toHaveLength(1));
    act(() => emit({ attachId: "pty-1", kind: "output", data: "acme % " }));
    await waitFor(() => expect(screen.getByTestId("terminal-pane").textContent).toContain("acme % "));
    await act(async () => mocks.engines[0]!.onData("ls\r"));
    await waitFor(() => expect(bridge.terminalInput).toHaveBeenCalledWith("pty-1", "ls\r"));
    expectNoStaticPrompt();
  });

  it("with no project the shell starts in the home folder (no cwd sent, host default)", async () => {
    mocks.shellCwd = null;
    const { bridge } = installBridge();
    const input = clickShellCard();
    expect(input.terminalBinding?.endpoint).toEqual({
      providerId: "lens.plugins.local.terminal",
      endpointId: "local-shell",
      title: "Terminal",
      writable: true,
      resizePty: true,
    });
    mountSurface(asSurface(input));
    await waitFor(() => expect(bridge.terminalAttach).toHaveBeenCalledTimes(1));
    expect(bridge.terminalAttach.mock.calls[0]![0]).toEqual({
      endpointId: "local-shell",
      writable: true,
      resizePty: true,
    });
  });

  it("is rendered by the same terminal component as an agent terminal", async () => {
    installBridge();
    const shellPane = surfaceToPane(asSurface(clickShellCard()), true);
    const agentPane = surfaceToPane(
      asSurface(
        { kind: "terminal", title: "ada", terminalBinding: { endpoint: agentTerminalEndpoint("ada") } },
        "surface-agent",
      ),
      true,
    );
    expect(resolvePaneContribution(shellPane)).toBe(terminalPaneContribution);
    expect(resolvePaneContribution(agentPane)).toBe(terminalPaneContribution);
    expect(resolvePaneContribution(shellPane)?.id).toBe("terminal");
  });

  it("the >_ Shell button opens the same live terminal in the project folder, not the scaffold prompt", async () => {
    const { bridge } = installBridge();
    const openFloatingSurface = vi.fn((_input: SurfaceOpenInput) => "float-1");
    const layout = {
      state: {
        surfaces: {},
        floating: [],
        regions: { right: { mode: "closed", tree: null } },
      },
      openFloatingSurface,
      focusFloatingSurface: vi.fn(),
      focusSurface: vi.fn(),
    } as unknown as LayoutPort;

    openFloatingShell(layout, { cwd: "/home/u/Projects/acme" });
    const input = openFloatingSurface.mock.calls[0]![0];
    expect(input.kind).toBe("terminal");
    expect(input.params?.contributionId).toBeUndefined();
    expect(input.terminalBinding?.endpoint).toMatchObject({
      providerId: "lens.plugins.local.terminal",
      endpointId: "local-shell:/home/u/Projects/acme",
      metadata: { cwd: "/home/u/Projects/acme" },
    });

    const surface = asSurface(input, "float-1");
    const opened = {
      ...layout,
      state: {
        surfaces: { "float-1": surface },
        floating: [{ id: "overlay-1", ref: { surfaceId: "float-1" } }],
        regions: { right: { mode: "closed", tree: null } },
      },
    } as unknown as LayoutPort;
    expect(isShellSurfaceOpen(opened)).toBe(true);

    expect(mountSurface(surface)).toBe(terminalPaneContribution);
    await waitFor(() =>
      expect(bridge.terminalAttach.mock.calls[0]![0]).toMatchObject({ cwd: "/home/u/Projects/acme" }),
    );
    expect(screen.getByTestId("terminal-pane")).toBeTruthy();
    expectNoStaticPrompt();
  });

  it("the PTY host spawns the login shell ($SHELL) in the requested folder through its unchanged allowlist", () => {
    const require = createRequire(import.meta.url);
    const { createTerminalPtyHost } = require("../../../electron/terminalPtyHost.cjs");
    const spawn = vi.fn(() => ({
      onData: () => ({ dispose() {} }),
      onExit: () => ({ dispose() {} }),
      write() {},
      resize() {},
      kill() {},
    }));
    const previousShell = process.env.SHELL;
    process.env.SHELL = "/usr/bin/zsh";
    try {
      const host = createTerminalPtyHost({ ptyFactory: { spawn } });
      host.attach({
        endpointId: "local-shell:/home/u/Projects/acme",
        writable: true,
        resizePty: true,
        cwd: "/home/u/Projects/acme",
      });
      expect(spawn).toHaveBeenCalledWith(
        "/usr/bin/zsh",
        [],
        expect.objectContaining({ cwd: "/home/u/Projects/acme" }),
      );
    } finally {
      if (previousShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = previousShell;
    }
  });
});
