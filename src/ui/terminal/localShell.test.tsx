// @vitest-environment jsdom
// T-970: "+" (New pane) → Terminal, and the ">_" Shell buttons, open the user's own shell as a
// REAL PTY (login shell, project folder) through the SAME TerminalPane as agent terminals —
// never the static scaffold prompt ("user:~/.nexus/agents/…$") that took no input. While the
// project's folder is still being read they wait; home only when there is truly no folder.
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
import { HeaderBuiltInScaffoldsPill } from "@/ui/workbench/chrome/header/HeaderScaffoldControls";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { agentTerminalEndpoint } from "../../../plugins/lens.nexus/ui/terminalEndpoint";
import { clearTerminalProvidersForTest } from "./provider/terminalProviderRegistry";
import { registerTerminalPane, terminalPaneContribution } from "./register";
import { clearTerminalSessionsForTest } from "./terminalSessionRegistry";

const mocks = vi.hoisted(() => ({
  convertSurface: vi.fn(),
  openFloatingSurface: vi.fn((_input: unknown) => "float-1"),
  getProject: vi.fn(),
  layoutState: null as unknown,
  engines: [] as Array<{ host: HTMLElement; onData: (data: string) => void }>,
}));

// The REAL useLocalShellCwd runs against this layout (its main surface names the project) and
// this runtime (its projects.get is the deferred folder read).
vi.mock("@/stores/workbench/layout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/workbench/layout")>();
  const port = {
    get state() {
      return mocks.layoutState;
    },
    convertSurface: mocks.convertSurface,
    openFloatingSurface: mocks.openFloatingSurface,
    focusFloatingSurface: vi.fn(),
    focusSurface: vi.fn(),
  };
  return { ...actual, useLayoutPort: () => port, useLayoutPortOptional: () => port };
});

vi.mock("@/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime")>();
  const runtime = { projects: { get: (id: string) => mocks.getProject(id) } };
  return { ...actual, useLensRuntimeOptional: () => runtime, useLensRuntime: () => runtime };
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

const PROJECT_LANE = {
  id: "lane-1",
  kind: "extension",
  title: "alpha",
  closePolicy: "locked",
  regionAffinity: "main",
  extensionId: "lens.nexus",
  extensionSurfaceId: "nexus-conversation",
  params: { projectId: "p1", target: "alpha" },
};

function layoutState(main: Record<string, unknown> | null) {
  return {
    surfaces: main ? { [main.id as string]: main } : {},
    floating: [],
    regions: {
      main: { activeSurfaceId: main?.id ?? null },
      right: { mode: "open", activeSurfaceId: null, tree: null },
    },
  };
}

function folder(path: string, extra: Record<string, unknown> = {}) {
  return {
    id: path,
    project_id: "p1",
    kind: "repo",
    label: path,
    uri: `file://${path}`,
    path,
    role: "primary",
    trust_level: "trusted",
    created_at: 0,
    updated_at: 0,
    metadata: {},
    ...extra,
  };
}

function deferredProjectRead() {
  let release!: (detail: unknown) => void;
  mocks.getProject.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
  return (paths: string[]) => act(async () => release({ resources: paths.map((p) => folder(p)) }));
}

async function clickShellCard(): Promise<SurfaceOpenInput> {
  render(<NewPanePicker {...pickerProps()} />);
  const card = screen.getByTestId("newpane-terminal");
  await waitFor(() => expect((card as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(card);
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

describe("Shell tab is a live PTY", () => {
  beforeEach(() => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    clearPanePickerContributionsForTest();
    resetNativePanePickerContributionsForTest();
    clearTerminalProvidersForTest();
    clearTerminalSessionsForTest();
    registerNativePanePickerContributions();
    registerTerminalPane();
    mocks.convertSurface.mockReset();
    mocks.openFloatingSurface.mockClear();
    mocks.getProject.mockReset();
    mocks.getProject.mockResolvedValue({ resources: [folder("/home/u/Projects/acme")] });
    mocks.engines.length = 0;
    mocks.layoutState = layoutState(PROJECT_LANE);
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
    const input = await clickShellCard();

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
    mocks.layoutState = layoutState(null);
    const { bridge } = installBridge();
    const input = await clickShellCard();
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
    const shellPane = surfaceToPane(asSurface(await clickShellCard()), true);
    const agentPane = surfaceToPane(
      asSurface(
        { kind: "terminal", title: "alpha", terminalBinding: { endpoint: agentTerminalEndpoint("alpha") } },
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

  it("a cold Terminal click while the project folder read is pending opens nothing, then opens in the project folder", async () => {
    const { bridge } = installBridge();
    const release = deferredProjectRead();
    render(<NewPanePicker {...pickerProps()} />);
    const card = screen.getByTestId("newpane-terminal") as HTMLButtonElement;
    await waitFor(() => expect(mocks.getProject).toHaveBeenCalledWith("p1"));

    // Pending is not "no project": the card waits instead of opening a home shell.
    expect(card.disabled).toBe(true);
    expect(card.getAttribute("title")).toBe("Finding the project folder…");
    fireEvent.click(card);
    expect(mocks.convertSurface).not.toHaveBeenCalled();

    await release(["/home/u/Projects/acme"]);
    await waitFor(() => expect(card.disabled).toBe(false));
    fireEvent.click(card);
    const input = mocks.convertSurface.mock.calls[0]![1] as SurfaceOpenInput;
    expect(input.terminalBinding?.endpoint.endpointId).toBe("local-shell:/home/u/Projects/acme");

    mountSurface(asSurface(input));
    await waitFor(() => expect(bridge.terminalAttach).toHaveBeenCalledTimes(1));
    expect(bridge.terminalAttach.mock.calls[0]![0]).toMatchObject({
      endpointId: "local-shell:/home/u/Projects/acme",
      cwd: "/home/u/Projects/acme",
    });
    // No home PTY was ever attached.
    expect(bridge.terminalAttach.mock.calls.map(([arg]) => arg.endpointId)).not.toContain("local-shell");
  });

  it("the header >_ Shell button waits for a pending project folder, then opens it there", async () => {
    const release = deferredProjectRead();
    render(<HeaderBuiltInScaffoldsPill />);
    const button = screen.getByRole("button", { name: "Open Shell" }) as HTMLButtonElement;
    await waitFor(() => expect(mocks.getProject).toHaveBeenCalledWith("p1"));
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(mocks.openFloatingSurface).not.toHaveBeenCalled();

    await release(["/home/u/Projects/acme"]);
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    expect(mocks.openFloatingSurface).toHaveBeenCalledTimes(1);
    const input = mocks.openFloatingSurface.mock.calls[0]![0] as SurfaceOpenInput;
    expect(input.kind).toBe("terminal");
    expect(input.terminalBinding?.endpoint).toMatchObject({
      endpointId: "local-shell:/home/u/Projects/acme",
      metadata: { cwd: "/home/u/Projects/acme" },
    });
  });

  it("a change to the project's folders updates the folder the next Terminal opens in", async () => {
    mocks.getProject.mockReset();
    mocks.getProject.mockResolvedValueOnce({ resources: [folder("/home/u/Projects/old")] });
    render(<NewPanePicker {...pickerProps()} />);
    const card = screen.getByTestId("newpane-terminal") as HTMLButtonElement;
    await waitFor(() => expect(card.disabled).toBe(false));
    fireEvent.click(card);
    expect((mocks.convertSurface.mock.calls[0]![1] as SurfaceOpenInput).terminalBinding?.endpoint.endpointId)
      .toBe("local-shell:/home/u/Projects/old");

    // A folder is linked as the new primary: the backend reports projects.changed for p1.
    const release = deferredProjectRead();
    act(() => {
      window.dispatchEvent(
        new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p1", resource_added: "r2" } }),
      );
    });
    expect(card.disabled).toBe(true);
    await release(["/home/u/Projects/new"]);
    await waitFor(() => expect(card.disabled).toBe(false));
    fireEvent.click(card);
    expect((mocks.convertSurface.mock.calls[1]![1] as SurfaceOpenInput).terminalBinding?.endpoint)
      .toMatchObject({ endpointId: "local-shell:/home/u/Projects/new", metadata: { cwd: "/home/u/Projects/new" } });
  });

  it("A→B→A with A's folder changed meanwhile: a click before A's new read opens nothing, then the new folder", async () => {
    const { bridge } = installBridge();
    const laneB = { ...PROJECT_LANE, id: "lane-2", params: { projectId: "p2", target: "beacon" } };
    mocks.getProject.mockReset();
    mocks.getProject.mockResolvedValueOnce({ resources: [folder("/home/u/Projects/a-old")] });
    const view = render(<NewPanePicker {...pickerProps()} />);
    const card = () => screen.getByTestId("newpane-terminal") as HTMLButtonElement;
    await waitFor(() => expect(card().disabled).toBe(false));

    // To B, whose read stays pending; A's folders change while B is shown.
    mocks.getProject.mockReturnValueOnce(new Promise(() => {}));
    mocks.layoutState = layoutState(laneB);
    view.rerender(<NewPanePicker {...pickerProps()} />);
    act(() => {
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p1" } }));
    });

    // Back to A before A's fresh read lands.
    const releaseA = deferredProjectRead();
    mocks.layoutState = layoutState(PROJECT_LANE);
    view.rerender(<NewPanePicker {...pickerProps()} />);
    expect(card().disabled).toBe(true);
    fireEvent.click(card());
    await waitFor(() => expect(mocks.getProject).toHaveBeenCalledTimes(3));
    fireEvent.click(card());
    expect(mocks.convertSurface).not.toHaveBeenCalled();

    await releaseA(["/home/u/Projects/a-new"]);
    await waitFor(() => expect(card().disabled).toBe(false));
    fireEvent.click(card());
    expect(mocks.convertSurface).toHaveBeenCalledTimes(1);
    const input = mocks.convertSurface.mock.calls[0]![1] as SurfaceOpenInput;
    expect(input.terminalBinding?.endpoint).toMatchObject({
      endpointId: "local-shell:/home/u/Projects/a-new",
      metadata: { cwd: "/home/u/Projects/a-new" },
    });
    mountSurface(asSurface(input));
    await waitFor(() => expect(bridge.terminalAttach).toHaveBeenCalledTimes(1));
    const attached = bridge.terminalAttach.mock.calls.map(([arg]) => arg);
    expect(attached).toEqual([
      expect.objectContaining({ endpointId: "local-shell:/home/u/Projects/a-new", cwd: "/home/u/Projects/a-new" }),
    ]);
    expect(attached.some((arg) => String(arg.cwd ?? "").includes("a-old"))).toBe(false);
  });

  it("a failed project folder read still falls back to a home shell", async () => {
    const { bridge } = installBridge();
    mocks.getProject.mockReset();
    mocks.getProject.mockRejectedValue(new Error("backend offline"));
    const input = await clickShellCard();
    expect(input.terminalBinding?.endpoint.endpointId).toBe("local-shell");
    expect(input.terminalBinding?.endpoint).not.toHaveProperty("metadata");
    mountSurface(asSurface(input));
    await waitFor(() => expect(bridge.terminalAttach).toHaveBeenCalledTimes(1));
    expect(bridge.terminalAttach.mock.calls[0]![0]).not.toHaveProperty("cwd");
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
