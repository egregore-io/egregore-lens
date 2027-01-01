// @vitest-environment jsdom
// "+" (New pane) → Terminal, and the ">_" Shell buttons, open the user's own shell as a
// REAL PTY (login shell, project folder) through the SAME TerminalPane as agent terminals —
// never the static scaffold prompt ("user:~/.nexus/agents/…$") that took no input. While the
// project's folder is still being read they wait; home only when there is truly no folder.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import type {
  PaneContributionRenderProps,
  SurfaceInstance,
  SurfaceOpenInput,
} from "@/ui/workbench/protocol";
import { createDefaultLayout, createIdFactory, openTab as openTabOp, bottomPaneLeaf, leafTabIds } from "@/ui/workbench/protocol";
import { resolvePaneContribution } from "@/ui/workbench/protocol/paneContributions";
import { clearPanePickerContributionsForTest } from "@/ui/workbench/protocol/panePickerContribution";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { NewPanePicker } from "@/ui/workbench/surfaces/NewPanePicker";
import {
  registerNativePanePickerContributions,
  resetNativePanePickerContributionsForTest,
} from "@/ui/workbench/surfaces/nativePanePickerContributions";
import { isShellTabOpen, openMainShellTab } from "./shellTabs";
import { HeaderBuiltInScaffoldsPill } from "@/ui/workbench/chrome/header/HeaderScaffoldControls";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { agentTerminalEndpoint } from "../../../plugins/lens.nexus/ui/terminalEndpoint";
import { clearTerminalProvidersForTest } from "./provider/terminalProviderRegistry";
import { registerTerminalPane, terminalPaneContribution } from "./register";
import { clearTerminalSessionsForTest } from "./terminalSessionRegistry";

const mocks = vi.hoisted(() => ({
  convertSurface: vi.fn(),
  openSurface: vi.fn((_input: unknown) => "surface-shell"),
  openTab: vi.fn((_input: unknown) => "surface-shell"),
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
    openSurface: mocks.openSurface,
    openTab: mocks.openTab,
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
    regionAffinity: input.regionAffinity ?? "right",
    ...(input.terminalBinding ? { terminalBinding: input.terminalBinding } : {}),
  } as SurfaceInstance;
}

const PROJECT_LANE = {
  id: "lane-1",
  kind: "extension",
  title: "ace",
  closePolicy: "locked",
  regionAffinity: "main",
  extensionId: "lens.nexus",
  extensionSurfaceId: "nexus-conversation",
  params: { projectId: "p1", target: "ace" },
};

function layoutState(main: Record<string, unknown> | null) {
  const initial = createDefaultLayout(createIdFactory());
  return {
    ...initial,
    surfaces: main ? { [main.id as string]: main } : {},
    regions: {
      ...initial.regions,
      main: { ...initial.regions.main, activeSurfaceId: main?.id ?? null, tree: null },
      right: { ...initial.regions.right, mode: "open" },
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

const terminalFolder = () => screen.getByRole<HTMLButtonElement>("button", { name: "Terminal" });
/** To the front, unless it is there already, and open. */
const pressTerminal = () => {
  if (terminalFolder().getAttribute("aria-expanded") === "false") fireEvent.click(terminalFolder());
  fireEvent.click(terminalFolder());
};

async function clickShellCard(): Promise<SurfaceOpenInput> {
  render(<NewPanePicker {...pickerProps()} />);
  const card = terminalFolder();
  await waitFor(() => expect(card.disabled).toBe(false));
  pressTerminal();
  expect(mocks.convertSurface).toHaveBeenCalledTimes(1);
  const [sourceId, input] = mocks.convertSurface.mock.calls[0] as [string, SurfaceOpenInput];
  expect(sourceId).toBe("surface-picker");
  return input;
}

function mountSurface(surface: SurfaceInstance) {
  const pane = surfaceToPane(surface, true);
  const contribution = resolvePaneContribution(pane);
  const Render = contribution!.Render;
  render(<Render paneId={pane.componentId ?? pane.id} slot={pane.slot} pane={pane} />);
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
    mocks.openSurface.mockClear();
    mocks.openTab.mockClear();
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
    // Only the profile and folder: Lens main resolves the login shell, argv and env (L1).
    expect(attach).toEqual({
      endpointId: "local-shell:/home/u/Projects/acme",
      profile: "user-shell",
      cwd: "/home/u/Projects/acme",
    });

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
      profile: "user-shell",
    });
  });

  it("is rendered by the same terminal component as an agent terminal", async () => {
    installBridge();
    const shellPane = surfaceToPane(asSurface(await clickShellCard()), true);
    const agentPane = surfaceToPane(
      asSurface(
        { kind: "terminal", title: "ace", terminalBinding: { endpoint: agentTerminalEndpoint("ace") } },
        "surface-agent",
      ),
      true,
    );
    expect(resolvePaneContribution(shellPane)).toBe(terminalPaneContribution);
    expect(resolvePaneContribution(agentPane)).toBe(terminalPaneContribution);
    expect(resolvePaneContribution(shellPane)?.id).toBe("terminal");
  });

  // story 3: replaces "the >_ Shell button opens the live project terminal in the
  // World drawer": the drawer is retired; the no-session Shell is the window's Main shell tab.
  it("the >_ Shell button opens the live project terminal as the Main shell tab in the bottom split, not the scaffold prompt", async () => {
    const { bridge } = installBridge();
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    const openTab = vi.fn((input: SurfaceOpenInput) => {
      const result = openTabOp(state, input, ids);
      state = result.state;
      return result.surfaceId;
    });
    const getState = () => state;
    const layout = {
      get state() { return state; },
      getState,
      openTab,
      openSurface: vi.fn(),
      focusSurface: vi.fn(),
    } as unknown as LayoutPort;

    const opened = openMainShellTab(layout, { cwd: "/home/u/Projects/acme" });
    expect(opened?.endpointId).toBe("local-shell");
    expect(openTab).toHaveBeenCalledTimes(1);
    const input = openTab.mock.calls[0]![0];
    expect(input.kind).toBe("terminal");
    expect(input.title).toBe("Main shell");
    expect(input.params?.contributionId).toBeUndefined();
    expect(input.terminalBinding?.endpoint).toMatchObject({
      providerId: "lens.plugins.local.terminal",
      endpointId: "local-shell",
      metadata: { cwd: "/home/u/Projects/acme", operatorDrawer: true },
    });
    expect(leafTabIds(bottomPaneLeaf(state.regions.main.tree)!)).toEqual([opened!.surfaceId]);
    expect(isShellTabOpen(layout)).toBe(true);

    const surface = state.surfaces[opened!.surfaceId]!;
    expect(mountSurface(surface)).toBe(terminalPaneContribution);
    await waitFor(() =>
      expect(bridge.terminalAttach.mock.calls[0]![0]).toMatchObject({ endpointId: "local-shell", cwd: "/home/u/Projects/acme" }),
    );
    expect(screen.getByTestId("terminal-pane")).toBeTruthy();
    expectNoStaticPrompt();
    // One Main shell: opening it again from another project jumps to it (same endpoint).
    expect(openMainShellTab(layout, { cwd: "/another-project" })).toEqual(opened);
    expect(openTab).toHaveBeenCalledTimes(2);
    expect(leafTabIds(bottomPaneLeaf(state.regions.main.tree)!)).toEqual([opened!.surfaceId]);
  });

  it("a cold Terminal click while the project folder read is pending opens nothing, then opens in the project folder", async () => {
    const { bridge } = installBridge();
    const release = deferredProjectRead();
    render(<NewPanePicker {...pickerProps()} />);
    const card = terminalFolder();
    await waitFor(() => expect(mocks.getProject).toHaveBeenCalledWith("p1"));

    // Pending is not "no project": the card waits instead of opening a home shell.
    expect(card.disabled).toBe(true);
    expect(card.getAttribute("title")).toBe("Finding the project folder…");
    pressTerminal();
    expect(mocks.convertSurface).not.toHaveBeenCalled();

    await release(["/home/u/Projects/acme"]);
    await waitFor(() => expect(card.disabled).toBe(false));
    pressTerminal();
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

  it("the header has no Shell button where Lens cannot start a shell", () => {
    Object.defineProperty(window, "lensElectron", { configurable: true, value: { localShells: false } });
    render(<HeaderBuiltInScaffoldsPill />);
    expect(screen.queryByRole("button", { name: "Open Shell" })).toBeNull();
  });

  it("the header >_ Shell button waits for a pending project folder, then opens the Main shell there", async () => {
    // A work area to open the Main shell tab into.
    const state = mocks.layoutState as ReturnType<typeof layoutState>;
    mocks.layoutState = {
      ...state,
      regions: { ...state.regions, main: { ...state.regions.main, tree: { type: "leaf", id: "leaf-lane", surfaceId: "lane-1" } } },
    };
    const release = deferredProjectRead();
    render(<HeaderBuiltInScaffoldsPill />);
    const button = screen.getByRole("button", { name: "Open Shell" }) as HTMLButtonElement;
    await waitFor(() => expect(mocks.getProject).toHaveBeenCalledWith("p1"));
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(mocks.openTab).not.toHaveBeenCalled();

    await release(["/home/u/Projects/acme"]);
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    expect(mocks.openSurface).not.toHaveBeenCalled();
    expect(mocks.openTab).toHaveBeenCalledTimes(1);
    const input = mocks.openTab.mock.calls[0]![0] as SurfaceOpenInput;
    expect(input.kind).toBe("terminal");
    expect(input.title).toBe("Main shell");
    expect(input.terminalBinding?.endpoint).toMatchObject({
      endpointId: "local-shell",
      metadata: { cwd: "/home/u/Projects/acme", operatorDrawer: true },
    });
  });

  it("a change to the project's folders updates the folder the next Terminal opens in", async () => {
    mocks.getProject.mockReset();
    mocks.getProject.mockResolvedValueOnce({ resources: [folder("/home/u/Projects/old")] });
    render(<NewPanePicker {...pickerProps()} />);
    const card = terminalFolder();
    await waitFor(() => expect(card.disabled).toBe(false));
    pressTerminal();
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
    pressTerminal();
    expect((mocks.convertSurface.mock.calls[1]![1] as SurfaceOpenInput).terminalBinding?.endpoint)
      .toMatchObject({ endpointId: "local-shell:/home/u/Projects/new", metadata: { cwd: "/home/u/Projects/new" } });
  });

  it("A→B→A with A's folder changed meanwhile: a click before A's new read opens nothing, then the new folder", async () => {
    const { bridge } = installBridge();
    const laneB = { ...PROJECT_LANE, id: "lane-2", params: { projectId: "p2", target: "builder" } };
    mocks.getProject.mockReset();
    mocks.getProject.mockResolvedValueOnce({ resources: [folder("/home/u/Projects/a-old")] });
    const view = render(<NewPanePicker {...pickerProps()} />);
    const card = () => terminalFolder();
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
    pressTerminal();
    await waitFor(() => expect(mocks.getProject).toHaveBeenCalledTimes(3));
    pressTerminal();
    expect(mocks.convertSurface).not.toHaveBeenCalled();

    await releaseA(["/home/u/Projects/a-new"]);
    await waitFor(() => expect(card().disabled).toBe(false));
    pressTerminal();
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
});
