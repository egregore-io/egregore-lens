// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { bottomPaneLeaf, leafTabIds, type WorkbenchPane } from "@/ui/workbench/protocol";
import { createWtermGhosttyAdapter } from "./engine/wtermGhosttyAdapter";
import {
  clearTerminalProvidersForTest,
  registerTerminalProvider,
} from "./provider/terminalProviderRegistry";
import { TerminalPane } from "./TerminalPane";
import { localShellTerminalBinding, sessionShellOpenInput } from "./localShell";
import { captureOperatorShellFocus, clearTerminalSessionsForTest, operatorShellAttachmentId, resetTerminalConnectionAfterPrepare, setTerminalAttachTimeoutForTest } from "./terminalSessionRegistry";

const terminalMockState = vi.hoisted(() => ({
  engines: [] as Array<{
    write: (data: string | Uint8Array) => void;
    resize: ReturnType<typeof vi.fn>;
    resizeToFit: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    snapshotText: () => string;
  }>,
}));

// Fake engine. The real Ghostty/WASM engine is proven separately in
// wtermGhosttyAdapter.test.tsx; here we assert the renderer WIRING (provider output ->
// engine.write -> host DOM, and input/resize/dispose plumbing) with a fake engine that
// echoes writes into its host element.
vi.mock("./engine/wtermGhosttyAdapter", () => ({
  createWtermGhosttyAdapter: vi.fn(
    async (
      host: HTMLElement,
      options: Parameters<typeof createWtermGhosttyAdapter>[1],
    ) => {
      const engine = {
      write(data: string | Uint8Array) {
        const text =
          typeof data === "string" ? data : new TextDecoder().decode(data);
        host.append(document.createTextNode(text));
      },
      resize: vi.fn(),
      resizeToFit: vi.fn((size: { width: number; height: number }) => {
        const cols = Math.max(1, Math.floor(size.width / 8));
        const rows = Math.max(1, Math.floor(size.height / 16));
        options.onResize?.(cols, rows);
        return { cols, rows };
      }),
      focus: vi.fn(),
      dispose: vi.fn(),
      snapshotText: () => host.textContent ?? "",
      };
      terminalMockState.engines.push(engine);
      return engine;
    },
  ),
}));

describe("TerminalPane", () => {
  let hasFocusSpy: ReturnType<typeof vi.spyOn> | null = null;

  beforeEach(() => {
    // An active window, as a browser reports it (jsdom's hasFocus() returns false until an
    // element holds focus); unfocused-window tests override this spy.
    hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });

  it("identifies the drawer Shell by its Nexus session ID rather than its route or folder", () => {
    const sessionId = "s_exact-nexus";
    const sessionKey = encodeURIComponent(JSON.stringify(["linked", "http://gateway", "peer", "a_exact", sessionId]));
    const terminalBinding = localShellTerminalBinding("/ignored", "Shell", { operatorDrawer: true, sessionKey });
    registerTerminalProvider(terminalBinding.endpoint.providerId, { connect: () => new Promise(() => {}) });
    render(<TerminalPane pane={{ ...pane, terminalBinding }} />);
    const terminal = screen.getByTestId("terminal-pane");
    expect(terminal.getAttribute("title")).toBe(`Session ID: ${sessionId}`);
    expect(terminal.getAttribute("data-lens-session-id")).toBe(sessionId);
  });

  // T-910 story 3: a session's Shell is a tab in the work area's bottom split (it was the
  // bottom drawer). The pane renders only its shown tab, as TiledRegion does.
  function mountOperatorDrawer() {
    installLensRuntime(createTestRuntime());
    let layout!: LayoutPort;
    function Capture() {
      layout = useLayoutPort();
      const main = layout.state.regions.main;
      const leaf = bottomPaneLeaf(main.tree);
      const shown = leaf
        ? main.activeSurfaceId && leafTabIds(leaf).includes(main.activeSurfaceId) ? main.activeSurfaceId : leaf.surfaceId
        : undefined;
      const surface = shown ? layout.state.surfaces[shown] : undefined;
      return surface?.terminalBinding
        ? <TerminalPane key={surface.id} pane={{ ...pane, id: surface.id, surfaceId: surface.id, terminalBinding: surface.terminalBinding }} />
        : null;
    }
    render(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral>
          <Capture />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );
    function open(sessionId: string) {
      const input = sessionShellOpenInput(encodeURIComponent(JSON.stringify(["native", sessionId])));
      let surfaceId!: string;
      act(() => { surfaceId = layout.openTab!(input); });
      return {
        endpointId: input.terminalBinding!.endpoint.endpointId,
        surfaceId,
      };
    }
    // Closing a Shell tab closes the view only.
    function close(surfaceId: string) {
      act(() => layout.closeSurface(surfaceId));
    }
    // The work area's chat, captured before any Shell tab opens.
    const chat = layout.state.regions.main.activeSurfaceId!;
    return { open, close, layout: () => layout, chat: () => chat };
  }

  it.each(["close", "switch"] as const)(
    "retires the exact mounted Shell tab immediately on %s while the first prompt is held",
    async (action) => {
      const { createElectronTerminalProvider } = await import("./provider/electronTerminalProvider");
      const attached = new Set<string>();
      let handle = 0;
      const bridge = {
        terminalAttach: vi.fn(async () => {
          const id = `attach-${++handle}`;
          attached.add(id);
          return { attachId: id };
        }),
        terminalInput: vi.fn(),
        terminalResize: vi.fn(),
        terminalDetach: vi.fn(async (id: string) => { attached.delete(id); }),
        on: vi.fn(() => () => {}),
      };
      vi.stubGlobal("lensElectron", bridge);
      registerTerminalProvider("lens.plugins.local.terminal", createElectronTerminalProvider());
      const drawer = mountOperatorDrawer();
      const a = drawer.open("session-a");
      await waitFor(() => expect(operatorShellAttachmentId(a.endpointId, a.surfaceId)).toBe("attach-1"));
      expect(operatorShellAttachmentId(a.endpointId, "unequal-surface")).toBeUndefined();
      expect(terminalMockState.engines[0]!.focus).not.toHaveBeenCalled(); // Passive opens never get an intent.
      const heldId = operatorShellAttachmentId(a.endpointId, a.surfaceId)!;
      act(() => drawer.layout().focusSurface(drawer.chat()));
      expect(operatorShellAttachmentId(a.endpointId, a.surfaceId)).toBeUndefined();
      expect(attached.has(heldId)).toBe(true); // Visible but passive can still display output.
      act(() => drawer.layout().focusSurface(a.surfaceId));
      expect(operatorShellAttachmentId(a.endpointId, a.surfaceId)).toBe(heldId);
      const submit = vi.fn();
      let firstPrompt!: () => void;
      const pending = new Promise<void>((resolve) => { firstPrompt = resolve; }).then(() => {
        if (operatorShellAttachmentId(a.endpointId, a.surfaceId) === heldId && attached.has(heldId)) submit();
      });
      const switched = action === "close" ? (drawer.close(a.surfaceId), null) : drawer.open("session-b");
      expect(bridge.terminalDetach).toHaveBeenCalledExactlyOnceWith(heldId);
      expect(operatorShellAttachmentId(a.endpointId, a.surfaceId)).toBeUndefined();
      firstPrompt();
      await pending;
      expect(submit).not.toHaveBeenCalled();
      if (switched) {
        await waitFor(() => expect(operatorShellAttachmentId(switched.endpointId, switched.surfaceId)).toBe("attach-2"));
      }

      // PTY stays alive; going back attaches a new handle, never reviving the retired one.
      const returned = drawer.open("session-a");
      await waitFor(() => expect(operatorShellAttachmentId(returned.endpointId, returned.surfaceId))
        .toBe(action === "close" ? "attach-2" : "attach-3"));
      expect(attached.has(heldId)).toBe(false);
    },
  );

  it("detaches a native reply that arrives after the mounted Shell tab has closed", async () => {
    const { createElectronTerminalProvider } = await import("./provider/electronTerminalProvider");
    let attached!: (result: { attachId: string }) => void;
    const bridge = {
      terminalAttach: vi.fn(() => new Promise<{ attachId: string }>((resolve) => { attached = resolve; })),
      terminalInput: vi.fn(),
      terminalResize: vi.fn(),
      terminalDetach: vi.fn(),
      on: vi.fn(() => () => {}),
    };
    vi.stubGlobal("lensElectron", bridge);
    registerTerminalProvider("lens.plugins.local.terminal", createElectronTerminalProvider());
    const drawer = mountOperatorDrawer();
    const a = drawer.open("session-a");
    await waitFor(() => expect(bridge.terminalAttach).toHaveBeenCalledOnce());
    drawer.close(a.surfaceId);
    await act(async () => attached({ attachId: "retired" }));
    expect(bridge.terminalDetach).toHaveBeenCalledExactlyOnceWith("retired");
    expect(operatorShellAttachmentId(a.endpointId, a.surfaceId)).toBeUndefined();
  });

  it.each([
    "unchanged", "source unmounted", "source blurred", "moved before handoff",
    "moved during mount", "moved and returned", "replaced view",
  ] as const)(
    "hands cold Shell focus to just one exact mounted attachment when the intent is %s",
    async (mode) => {
      const { createElectronTerminalProvider } = await import("./provider/electronTerminalProvider");
      let attachId = 0;
      const bridge = {
        terminalAttach: vi.fn(async () => ({ attachId: `attach-${++attachId}` })),
        terminalInput: vi.fn(),
        terminalResize: vi.fn(),
        terminalDetach: vi.fn(),
        on: vi.fn(() => () => {}),
      };
      vi.stubGlobal("lensElectron", bridge);
      registerTerminalProvider("lens.plugins.local.terminal", createElectronTerminalProvider());

      const factory = vi.mocked(createWtermGhosttyAdapter);
      const createEngine = factory.getMockImplementation()!;
      let ready!: () => void;
      const loading = new Promise<void>((resolve) => { ready = resolve; });
      factory.mockImplementationOnce(async (host, options) => {
        await loading;
        const engine = await createEngine(host, options);
        const input = host.ownerDocument.createElement("textarea");
        host.append(input);
        vi.mocked(engine.focus).mockImplementation(() => { input.focus(); });
        return engine;
      });

      const controls = render(<><button key="old">Shell</button><button>Next control</button></>);
      const source = controls.getByRole("button", { name: "Shell" });
      const next = controls.getByRole("button", { name: "Next control" });
      const drawer = mountOperatorDrawer();
      source.focus();
      const intent = captureOperatorShellFocus(document);
      let target = drawer.open("focus-a");
      if (mode === "moved before handoff") next.focus();
      // Handoff is delayed by prepare, but the source was captured at the click.
      intent.handoff(target, () => true);
      if (mode === "source unmounted") {
        controls.rerender(<><button key="new">Focus Shell</button><button>Next control</button></>);
        expect(source.isConnected).toBe(false);
        expect(document.activeElement).toBe(document.body);
        document.body.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      }
      if (mode === "source blurred") {
        source.blur();
        expect(source.isConnected).toBe(true);
        expect(document.activeElement).toBe(document.body);
      }
      if (mode === "moved during mount" || mode === "moved and returned") next.focus();
      if (mode === "moved and returned") source.focus();
      if (mode === "replaced view") {
        drawer.open("focus-b"); // Retire A's exact mounting view.
        target = drawer.open("focus-a"); // Layout-active, but no new click intent.
      }

      await act(async () => { ready(); });
      await waitFor(() => expect(operatorShellAttachmentId(target.endpointId, target.surfaceId)).toBeDefined());
      expect(factory).toHaveBeenCalledWith(expect.any(HTMLElement), expect.objectContaining({ preventInitialFocus: true }));
      const focuses = () => terminalMockState.engines.reduce((sum, engine) => sum + engine.focus.mock.calls.length, 0);
      const shouldFocus = mode === "unchanged" || mode === "source unmounted";
      expect(focuses()).toBe(shouldFocus ? 1 : 0);
      if (shouldFocus) {
        expect(document.activeElement).toBe(screen.getByRole("textbox"));
        drawer.close(target.surfaceId);
        target = drawer.open("focus-a"); // No second focus handoff on passive reattach.
        await waitFor(() => expect(operatorShellAttachmentId(target.endpointId, target.surfaceId)).toBeDefined());
        expect(focuses()).toBe(1);
      } else {
        const stayedElsewhere = mode === "moved before handoff" || mode === "moved during mount";
        expect(document.activeElement).toBe(stayedElsewhere ? next : mode === "source blurred" ? document.body : source);
      }
    },
  );

  it.each(["ended", "never attached"])("reattaches a mounted %s Shell only after explicit native preparation", async (kind) => {
    let exit!: (value: { exitCode: number | null; signal: number | null }) => void;
    let live = kind === "ended";
    const close = vi.fn();
    const connect = vi.fn(async () => {
      if (!live) throw new Error("Shell is not running.");
      return {
        onExit(fn: typeof exit) { exit = fn; return () => {}; },
        onOutput(fn: (data: string) => void) { fn("CONNECTED"); return () => {}; },
        write: vi.fn(), resize: vi.fn(), close,
      };
    });
    registerTerminalProvider(pane.terminalBinding.endpoint.providerId, { connect });
    const first = render(<TerminalPane pane={pane} />);
    if (kind === "ended") {
      await first.findByText("CONNECTED");
      live = false;
      act(() => exit({ exitCode: 0, signal: null }));
      expect(first.getByRole("status").textContent).toBe("Shell exited (0).");
    } else {
      await first.findByRole("alert");
    }
    first.unmount();
    const returned = render(<TerminalPane pane={pane} />);
    await waitFor(() => expect(returned.queryByRole("status") ?? returned.queryByRole("alert")).not.toBeNull());
    expect(connect).toHaveBeenCalledOnce();
    live = true; // The trusted native prepare reply is the only replacement signal.
    act(() => resetTerminalConnectionAfterPrepare(pane.terminalBinding.endpoint, true));
    await returned.findByText("CONNECTED");
    expect(connect).toHaveBeenCalledTimes(2);
    expect(returned.queryByRole("alert")).toBeNull();
    expect(returned.queryByRole("status")).toBeNull();
    if (kind === "ended") expect(close).toHaveBeenCalledOnce();
  });

  it("review: an eager Electron source cannot lose first-pane bytes behind a joining engine", async () => {
    const {createElectronTerminalProvider} = await import("./provider/electronTerminalProvider");
    const factory = vi.mocked(createWtermGhosttyAdapter);
    const original = factory.getMockImplementation()!;
    let releaseAttach!: () => void, releaseEngine!: () => void;
    const attachGate = new Promise<void>(r => {releaseAttach=r;});
    const engineGate = new Promise<void>(r => {releaseEngine=r;});
    let frame!: (f: {attachId:string;kind:string;data:string})=>void;
    const bridge = {
      terminalAttach: vi.fn(async () => {await attachGate; return {attachId:"local"};}),
      terminalInput:vi.fn(),terminalResize:vi.fn(),terminalDetach:vi.fn(),
      on:vi.fn((_e:string, cb:typeof frame) => {frame=cb; return () => {};}),
    };
    const old = Object.getOwnPropertyDescriptor(window,"lensElectron");
    Object.defineProperty(window,"lensElectron",{configurable:true,value:bridge});
    try {
      registerTerminalProvider(pane.terminalBinding.endpoint.providerId, createElectronTerminalProvider());
      render(<TerminalPane pane={pane} />);
      await waitFor(() => expect(bridge.terminalAttach).toHaveBeenCalledOnce());
      factory.mockImplementationOnce(async (...args) => {await engineGate; return original(...args);});
      render(<TerminalPane pane={{...pane,id:"second"}} />);
      await act(async () => {releaseAttach();});
      expect(bridge.on).toHaveBeenCalledOnce();
      act(() => frame({attachId:"local",kind:"output",data:"LOCAL READY"}));
      await act(async () => {releaseEngine();});
      expect(terminalMockState.engines).toHaveLength(2);
      expect(terminalMockState.engines.map(e => e.snapshotText())).toEqual(["LOCAL READY","LOCAL READY"]);
    } finally {
      releaseEngine();
      if (old) Object.defineProperty(window,"lensElectron",old);
      else Reflect.deleteProperty(window,"lensElectron");
    }
  });
  it("review: fresh screen survives output while the first engine is still loading", async () => {
    const factory = vi.mocked(createWtermGhosttyAdapter);
    const original = factory.getMockImplementation()!;
    let ready!: () => void;
    const loading = new Promise<void>(r => { ready = r; });
    factory.mockImplementationOnce(async (...args) => {
      await loading;
      return original(...args);
    });
    let subscribed = false;
    let output!: (bytes: string | Uint8Array) => void;
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          replayStrategy: "fresh-connection" as const,
          onSize: () => () => {},
          onOutput(fn) { subscribed = true; output = fn; return () => {}; },
          async start() {
            output("INITIAL-HEADER");
            for (let i = 0; i < 10; i++) output(new Uint8Array(32_768));
            output("FOOTER");
          },
          write: vi.fn(), resize: vi.fn(), close: vi.fn(),
        };
      },
    });
    render(<TerminalPane pane={pane} />);
    await act(async () => {});
    // Permit a corrected implementation to wait to subscribe/start until engine readiness.
    expect(factory).toHaveBeenCalled();
    await act(async () => { ready(); });
    await waitFor(() => expect(terminalMockState.engines[0]?.snapshotText().endsWith("FOOTER")).toBe(true));
    expect(subscribed).toBe(true);
    expect(terminalMockState.engines[0]!.snapshotText().includes("INITIAL-HEADER")).toBe(true);
  });
  afterEach(() => {
    setTerminalAttachTimeoutForTest(null);
    cleanup();
    clearTerminalSessionsForTest();
    clearTerminalProvidersForTest();
    terminalMockState.engines = [];
    hasFocusSpy?.mockRestore();
    hasFocusSpy = null;
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  const pane = {
    id: "terminal-1",
    slot: "main",
    chrome: "main",
    kind: "terminal",
    title: "harbor terminal",
    active: true,
    terminalBinding: {
      endpoint: {
        providerId: "lens.plugins.nexus.terminal",
        endpointId: "agent:harbor",
        title: "harbor",
        writable: true,
      },
    },
  } satisfies WorkbenchPane;

  it("paints live-only output without replaying it or attempting renderer recovery", async () => {
    let output!: (bytes: string | Uint8Array) => void;
    const start = vi.fn(async () => output("RUN OUTPUT"));
    const connect = vi.fn(async () => ({
      replayStrategy: "live-only" as const,
      onOutput(fn: typeof output) { output = fn; return () => {}; },
      start, write: vi.fn(), resize: vi.fn(), close: vi.fn(),
    }));
    registerTerminalProvider(pane.terminalBinding.endpoint.providerId, { connect });
    const first = render(<TerminalPane pane={pane} />);
    await waitFor(() => expect(first.container.textContent).toContain("RUN OUTPUT"));
    const second = render(<TerminalPane pane={{ ...pane, id: "late-view" }} />);
    await waitFor(() => expect(terminalMockState.engines).toHaveLength(2));
    expect(second.container.textContent).not.toContain("RUN OUTPUT");
    await act(async () => {
      vi.mocked(createWtermGhosttyAdapter).mock.calls[0]![1].onError?.(new Error("test fault"));
    });
    await waitFor(() => expect(first.container.textContent).toContain("Terminal screen recovery failed"));
    expect(terminalMockState.engines).toHaveLength(2);
    expect(connect).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
  });

  it("closes a live-only attachment resolved after its last pane closed without starting it", async () => {
    let finishConnect!: () => void;
    const held = new Promise<void>((resolve) => { finishConnect = resolve; });
    const start = vi.fn(async () => {});
    const close = vi.fn();
    const connect = vi.fn(async () => {
      await held;
      return {
        replayStrategy: "live-only" as const,
        onOutput: () => () => {},
        start, write: vi.fn(), resize: vi.fn(), close,
      };
    });
    registerTerminalProvider(pane.terminalBinding.endpoint.providerId, { connect });
    const mounted = render(<TerminalPane pane={pane} />);
    await waitFor(() => expect(connect).toHaveBeenCalledOnce());
    mounted.unmount();
    await act(async () => finishConnect());
    expect(close).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
  });

  it("shows a one-shot terminal's exit status without replacing its output", async () => {
    let output!: (bytes: string | Uint8Array) => void;
    let exit!: (value: { exitCode: number | null; signal: number | null }) => void;
    const connect = vi.fn(async () => ({
      replayStrategy: "live-only" as const,
      onOutput(fn: typeof output) { output = fn; return () => {}; },
      onExit(fn: typeof exit) { exit = fn; return () => {}; },
      start: async () => {
        output("retained on screen");
        exit({ exitCode: 7, signal: null });
      },
      write: vi.fn(), resize: vi.fn(), close: vi.fn(),
    }));
    registerTerminalProvider(pane.terminalBinding.endpoint.providerId, { connect });
    const mounted = render(<TerminalPane pane={pane} />);
    await waitFor(() => expect(mounted.getByRole("status").textContent).toBe("Shell exited (7)."));
    expect(mounted.container.textContent).toContain("retained on screen");
  });

  it("waits for a joining engine before releasing a shared initial screen", async () => {
    const factory = vi.mocked(createWtermGhosttyAdapter);
    const original = factory.getMockImplementation()!;
    let finishConnect!: () => void;
    let finishMount!: () => void;
    const connecting = new Promise<void>((resolve) => { finishConnect = resolve; });
    const mounting = new Promise<void>((resolve) => { finishMount = resolve; });
    const start = vi.fn();
    let output!: (bytes: string | Uint8Array) => void;
    const connect = vi.fn(async () => {
      await connecting;
      return {
        replayStrategy: "fresh-connection" as const,
        onSize: () => () => {},
        onOutput(fn: typeof output) { output = fn; return () => {}; },
        start: async () => { start(); output("WHOLE-SCREEN"); for (let i = 0; i < 10; i++) output(new Uint8Array(32_768)); output("TAIL"); },
        write: vi.fn(), resize: vi.fn(), close: vi.fn(),
      };
    });
    registerTerminalProvider("lens.plugins.nexus.terminal", { connect });
    render(<TerminalPane pane={pane} />);
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
    factory.mockImplementationOnce(async (...args) => { await mounting; return original(...args); });
    render(<TerminalPane pane={{ ...pane, id: "joining-pane" }} />);
    await act(async () => { finishConnect(); });
    expect(start).not.toHaveBeenCalled();
    await act(async () => { finishMount(); });
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(terminalMockState.engines).toHaveLength(2);
    expect(terminalMockState.engines.every((engine) => engine.snapshotText().includes("WHOLE-SCREEN"))).toBe(true);
  });

  it("does not reserve a stream for an engine that was retired while loading", async () => {
    const factory = vi.mocked(createWtermGhosttyAdapter);
    const original = factory.getMockImplementation()!;
    let finishMount!: () => void;
    const mounting = new Promise<void>((resolve) => { finishMount = resolve; });
    factory.mockImplementationOnce(async (...args) => { await mounting; return original(...args); });
    const connect = vi.fn(async () => ({ onOutput: () => () => {}, write: vi.fn(), resize: vi.fn(), close: vi.fn() }));
    registerTerminalProvider("lens.plugins.nexus.terminal", { connect });
    const view = render(<TerminalPane pane={pane} />);
    await waitFor(() => expect(factory).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => { finishMount(); });
    expect(connect).not.toHaveBeenCalled();
    expect(terminalMockState.engines[0]?.dispose).toHaveBeenCalledTimes(1);
  });

  it("connects to the endpoint and renders provider output", async () => {
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onOutput(listener) {
            listener("PTY READY\r\n");
            return () => undefined;
          },
          write: vi.fn(),
          resize: vi.fn(),
          close: vi.fn(),
        };
      },
    });

    render(<TerminalPane pane={pane} />);

    await waitFor(() => {
      expect(screen.getByTestId("terminal-pane").textContent).toContain(
        "PTY READY",
      );
    });
  });

  it("keeps the terminal session alive across pane remounts for the same endpoint", async () => {
    const close = vi.fn();
    const connect = vi.fn(async () => ({
      onOutput(listener: (data: string | Uint8Array) => void) {
        listener("SESSION SCROLLBACK\r\n");
        return () => undefined;
      },
      write: vi.fn(),
      resize: vi.fn(),
      close,
    }));
    registerTerminalProvider("lens.plugins.nexus.terminal", { connect });

    const first = render(<TerminalPane pane={pane} />);
    await waitFor(() => {
      expect(screen.getByTestId("terminal-pane").textContent).toContain(
        "SESSION SCROLLBACK",
      );
    });

    first.unmount();
    expect(close).not.toHaveBeenCalled();

    render(<TerminalPane pane={pane} />);
    await waitFor(() => {
      expect(screen.getByTestId("terminal-pane").textContent).toContain(
        "SESSION SCROLLBACK",
      );
    });

    expect(connect).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it("does not reconnect when the binding object changes but endpoint identity is unchanged", async () => {
    const connect = vi.fn(async () => ({
      onOutput(listener: (data: string | Uint8Array) => void) {
        listener("same endpoint\r\n");
        return () => undefined;
      },
      write: vi.fn(),
      resize: vi.fn(),
      close: vi.fn(),
    }));
    registerTerminalProvider("lens.plugins.nexus.terminal", { connect });

    const { rerender } = render(<TerminalPane pane={pane} />);
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(1));

    rerender(
      <TerminalPane
        pane={{
          ...pane,
          terminalBinding: {
            endpoint: {
              ...pane.terminalBinding.endpoint,
              title: "renamed harbor",
              metadata: { rebuilt: true },
            },
          },
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("terminal-pane").textContent).toContain(
        "same endpoint",
      );
    });
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("fits the grid once at mount and installs no resize observer (pane resize is viewport-only)", async () => {
    const resizeObservers: ResizeObserverCallback[] = [];
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeObservers.push(callback);
      }
      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", TestResizeObserver);
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onOutput() {
            return () => undefined;
          },
          write: vi.fn(),
          resize: vi.fn(),
          close: vi.fn(),
        };
      },
    });

    render(<TerminalPane pane={pane} />);

    await waitFor(() => {
      expect(createWtermGhosttyAdapter).toHaveBeenCalledWith(
        expect.any(HTMLElement),
        expect.objectContaining({ autoResize: false }),
      );
    });
    const engine = terminalMockState.engines.at(-1);
    expect(engine).toBeTruthy();
    // The grid is fit exactly once, at mount. There is no ongoing observer, so resizing
    // the pane never reflows the grid — it scrolls the viewport instead.
    await waitFor(() => {
      expect(engine?.resizeToFit).toHaveBeenCalledTimes(1);
    });
    expect(resizeObservers.length).toBe(0);
  });

  it("keeps viewport resize local while still allowing input by default", async () => {
    const write = vi.fn();
    const resize = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onOutput() {
            return () => undefined;
          },
          write,
          resize,
          close: vi.fn(),
        };
      },
    });

    render(<TerminalPane pane={pane} />);

    await waitFor(() => {
      expect(createWtermGhosttyAdapter).toHaveBeenCalled();
    });

    const options = vi.mocked(createWtermGhosttyAdapter).mock.calls.at(-1)?.[1];
    expect(options?.writable).toBe(true);
    expect(options?.onResize).toBeUndefined();

    options?.onData("echo hi\r");
    expect(write).toHaveBeenCalledWith("echo hi\r");
    expect(resize).not.toHaveBeenCalled();
  });

  it("drives the pty from the initial fit when resizePty is granted", async () => {
    const resize = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onOutput() {
            return () => undefined;
          },
          write: vi.fn(),
          resize,
          close: vi.fn(),
        };
      },
    });

    render(
      <TerminalPane
        pane={{
          ...pane,
          terminalBinding: {
            endpoint: {
              ...pane.terminalBinding.endpoint,
              resizePty: true,
            },
          },
        }}
      />,
    );

    await waitFor(() => {
      expect(createWtermGhosttyAdapter).toHaveBeenCalled();
    });

    // The engine never auto-resizes itself (no onResize wiring); the SESSION drives the
    // pty: once at mount from the first view's fit, then on debounced pane resizes.
    const options = vi.mocked(createWtermGhosttyAdapter).mock.calls.at(-1)?.[1];
    expect(options?.onResize).toBeUndefined();
    await waitFor(() => {
      expect(resize).toHaveBeenCalledTimes(1);
    });
  });

  it("pane resize drives the pty (debounced) on resizePty endpoints — tmux-client semantics", async () => {
    const observed: Array<{ callback: ResizeObserverCallback; target: Element | null }> = [];
    class TestResizeObserver {
      private entry: { callback: ResizeObserverCallback; target: Element | null };
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, target: null };
        observed.push(this.entry);
      }
      observe = vi.fn((target: Element) => {
        this.entry.target = target;
      });
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", TestResizeObserver);

    const resize = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onOutput() {
            return () => undefined;
          },
          write: vi.fn(),
          resize,
          close: vi.fn(),
        };
      },
    });

    render(
      <TerminalPane
        pane={{
          ...pane,
          terminalBinding: {
            endpoint: {
              ...pane.terminalBinding.endpoint,
              resizePty: true,
            },
          },
        }}
      />,
    );

    await waitFor(() => {
      expect(observed.length).toBe(1);
    });
    await waitFor(() => {
      expect(resize).toHaveBeenCalledTimes(1); // initial fit
    });

    // The pane expands: the observed container reports a new geometry and the observer fires.
    const container = observed[0]!.target as HTMLElement;
    expect(container).toBeTruthy();
    Object.defineProperty(container, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(container, "clientHeight", { value: 480, configurable: true });
    observed[0]!.callback([], new TestResizeObserver(() => undefined) as never);

    // Debounced (~250ms), then the pty is driven to the new fit (800/8 x 480/16).
    await waitFor(
      () => {
        expect(resize).toHaveBeenCalledTimes(2);
      },
      { timeout: 2000 },
    );
    expect(resize).toHaveBeenLastCalledWith(100, 30);
  });

  it("adopts the endpoint-declared pty size as the cell dimensions for pure-viewer endpoints", async () => {
    // The nexus daemon declares the pty's authoritative size on attach (before the screen
    // snapshot). A viewer (resizePty absent/false) must render at THAT grid, not its pane
    // fit — fitted dimensions against a differently-sized pty is the mid-life-attach garble.
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onOutput(listener: (data: string | Uint8Array) => void) {
            listener("SNAPSHOT\r\n");
            return () => undefined;
          },
          onSize(listener: (size: { cols: number; rows: number }) => void) {
            listener({ cols: 123, rows: 41 });
            return () => undefined;
          },
          write: vi.fn(),
          resize: vi.fn(),
          close: vi.fn(),
        };
      },
    });

    render(<TerminalPane pane={pane} />);

    await waitFor(() => {
      const engine = terminalMockState.engines.at(0);
      expect(engine).toBeDefined();
      expect(engine!.resize.mock.calls.at(-1)).toEqual([123, 41]);
    });
    const host = document.querySelector<HTMLElement>(".terminal-pane-host")!;
    expect(host.hasAttribute("data-viewer-state")).toBe(false);
  });

  it("gives each pane its own engine over one shared connection (de-share)", async () => {
    const connect = vi.fn(async () => ({
      onOutput(listener: (data: string | Uint8Array) => void) {
        listener("SHARED\r\n");
        return () => undefined;
      },
      write: vi.fn(),
      resize: vi.fn(),
      close: vi.fn(),
    }));
    registerTerminalProvider("lens.plugins.nexus.terminal", { connect });

    render(
      <div>
        <TerminalPane pane={{ ...pane, id: "term-a" }} />
        <TerminalPane pane={{ ...pane, id: "term-b" }} />
      </div>,
    );

    // Two panes on the same endpoint => two independent engines (own render + input),
    // but a single shared connection.
    await waitFor(() => {
      expect(terminalMockState.engines.length).toBe(2);
    });
    expect(connect).toHaveBeenCalledTimes(1);
    for (const host of screen.getAllByTestId("terminal-pane")) {
      expect(host.textContent).toContain("SHARED");
    }
  });

  it("renders a loud unsupported endpoint when no provider is registered", async () => {
    // The registry now waits PROVIDER_WAIT_MS for late-registering plugins
    // (boot-restore race) before failing loudly.
    vi.useFakeTimers();
    try {
      render(<TerminalPane pane={pane} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "No terminal provider registered",
      );
    });
  });
  it("starts the initial screen only after size/output listeners exist, without input or resize", async () => {
    const order: string[] = [];
    let output: ((data: string | Uint8Array) => void) | undefined;
    let size: ((value: { cols: number; rows: number }) => void) | undefined;
    const write = vi.fn(); const resize = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onSize(listener: typeof size) { order.push("size"); size = listener; return vi.fn(); },
          onOutput(listener: typeof output) { order.push("output"); output = listener; return vi.fn(); },
          async start() {
            order.push("start");
            size?.({ cols: 120, rows: 38 });
            output?.("AGENT HEADER\nCURRENT BODY\n? for shortcuts");
          },
          write, resize, close: vi.fn(),
        };
      },
    });
    const view = render(<TerminalPane pane={pane} />);
    await waitFor(() => expect(view.container.textContent).toContain("AGENT HEADER\nCURRENT BODY"));
    expect(order).toEqual(["size", "output", "start"]);
    expect(terminalMockState.engines[0]?.resize).toHaveBeenLastCalledWith(120, 38);
    expect(write).not.toHaveBeenCalled();
    expect(resize).not.toHaveBeenCalled();
  });

  it("reports failed initial screen readiness and closes its own connection", async () => {
    const close = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onSize: vi.fn(() => vi.fn()), onOutput: vi.fn(() => vi.fn()),
          start: vi.fn(async () => { throw new Error("Current terminal screen is unavailable."); }),
          write: vi.fn(), resize: vi.fn(), close,
        };
      },
    });
    render(<TerminalPane pane={pane} />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Current terminal screen is unavailable."));
    expect(close).toHaveBeenCalledOnce();
  });

  it("gives a late native view a fresh screen after bounded byte replay evicted its initial frame", async () => {
    const outputs: Array<(data: string | Uint8Array) => void> = [];
    const closes: Array<ReturnType<typeof vi.fn>> = [];
    const connect = vi.fn(async () => {
      const close=vi.fn(); closes.push(close);
      return {
        replayStrategy: "fresh-connection" as const,
        onOutput(listener: (data: string | Uint8Array) => void) {
          outputs.push(listener); listener("CURRENT SCREEN"); return vi.fn();
        },
        write:vi.fn(),resize:vi.fn(),close,
      };
    });
    registerTerminalProvider("lens.plugins.nexus.terminal", {connect});
    const first=render(<TerminalPane pane={pane} />);
    await waitFor(()=>expect(terminalMockState.engines).toHaveLength(1));
    await waitFor(()=>expect(terminalMockState.engines[0]?.snapshotText().includes("CURRENT SCREEN")).toBe(true));
    act(()=>outputs[0]?.(new Uint8Array(300_000))); // valid VT no-op bytes evict the initial byte window
    const second=render(<TerminalPane pane={{...pane,id:"late-native-view"}} />);
    await waitFor(()=>expect(terminalMockState.engines).toHaveLength(2));
    expect(terminalMockState.engines[1]?.snapshotText().includes("CURRENT SCREEN")).toBe(true);
    expect(connect).toHaveBeenCalledTimes(2);
    second.unmount();
    expect(closes[1]).toHaveBeenCalledOnce();
    expect(closes[0]).not.toHaveBeenCalled();
    expect(first.container.textContent?.includes("CURRENT SCREEN")).toBe(true);
  });

  it("replays complete history and its grid changes without reattaching by name", async () => {
    let output!: (data: string) => void;
    let size!: (value: { cols: number; rows: number }) => void;
    const connect = vi.fn(async () => ({
      onOutput(listener: typeof output) { output = listener; return vi.fn(); },
      onSize(listener: typeof size) { size = listener; return vi.fn(); },
      write: vi.fn(), resize: vi.fn(), close: vi.fn(),
    }));
    registerTerminalProvider(pane.terminalBinding.endpoint.providerId, { connect });
    const view = render(<TerminalPane pane={pane} />);
    await waitFor(() => expect(output).toBeDefined());
    act(() => {
      size({ cols: 80, rows: 24 });
      output("FIRST");
      size({ cols: 100, rows: 30 });
      output("SECOND");
    });

    const factory = vi.mocked(createWtermGhosttyAdapter);
    const original = factory.getMockImplementation()!;
    const events: Array<string | [number, number]> = [];
    factory.mockImplementationOnce(async (...args) => {
      const engine = await original(...args);
      return {
        ...engine,
        write(data) { events.push(String(data)); engine.write(data); },
        resize(cols, rows) { events.push([cols, rows]); engine.resize(cols, rows); },
      };
    });
    act(() => {
      factory.mock.calls[0]![1].onError?.(new WebAssembly.RuntimeError("unreachable"));
      output("DURING RECOVERY");
    });

    await waitFor(() => expect(events).toEqual([[80, 24], "FIRST", [100, 30], "SECOND", "DURING RECOVERY"]));
    expect(view.getByTestId("terminal-pane").textContent).toBe("FIRSTSECONDDURING RECOVERY");
    expect(terminalMockState.engines[0]?.dispose).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledOnce();
  });

  it("Worker: a replacement still restoring must stop on its first failure, even after the cooldown", async () => {
    let now = 100;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const factory = vi.mocked(createWtermGhosttyAdapter);
    let failReplacement!: (error: Error) => void;
    const connect = vi.fn(async () => ({
      onOutput(listener: (data: string) => void) { listener("initial"); return vi.fn(); },
      write: vi.fn(), resize: vi.fn(), close: vi.fn(),
    }));
    registerTerminalProvider(pane.terminalBinding.endpoint.providerId, { connect });
    const view = render(<TerminalPane pane={pane} />);
    try {
      await waitFor(() => expect(view.getByTestId("terminal-pane").textContent).toBe("initial"));
      factory.mockImplementationOnce(() => new Promise((_resolve, reject) => { failReplacement = reject; }));
      await act(async () => factory.mock.calls[0]![1].onError?.(new Error("first fault")));
      expect(factory).toHaveBeenCalledTimes(2);
      now += 6_000;
      await act(async () => failReplacement(new Error("replacement init failed")));
      expect(factory).toHaveBeenCalledTimes(2);
      expect(view.getByRole("alert").textContent).toContain("replacement init failed");
    } finally {
      clock.mockRestore();
    }
  });

  it("escalates once to safe-redraw on a repeated write/integrity fault, then fails closed if safe-redraw also faults", async () => {
    const factory = vi.mocked(createWtermGhosttyAdapter);
    const pendingStarts: Array<() => void> = [];
    const connect = vi.fn(async () => {
      const attempt = connect.mock.calls.length;
      return {
        replayStrategy: "fresh-connection" as const,
        onOutput(listener: (data: string) => void) { listener("live"); return vi.fn(); },
        onSize() { return vi.fn(); },
        start: attempt === 1
          ? async () => undefined
          : () => new Promise<void>((resolve) => { pendingStarts.push(resolve); }),
        write: vi.fn(), resize: vi.fn(), close: vi.fn(),
      };
    });
    registerTerminalProvider(pane.terminalBinding.endpoint.providerId, { connect });
    const view = render(<TerminalPane pane={pane} />);
    try {
      await waitFor(() => expect(factory).toHaveBeenCalledTimes(1));

      // 1st fault -> standard recovery
      await act(async () => factory.mock.calls[0]![1].onError?.(new Error("page integrity violation y=1 x=2 row not marked as styled")));
      await waitFor(() => expect(factory).toHaveBeenCalledTimes(2));
      expect(factory.mock.calls[1]![1].streamMode).toBeUndefined();

      // 2nd fault while standard recovery is still restoring -> escalates ONCE to safe-redraw
      await act(async () => factory.mock.calls[1]![1].onError?.(new Error("page integrity violation y=1 x=2 row not marked as styled")));
      await waitFor(() => expect(factory).toHaveBeenCalledTimes(3));
      expect(factory.mock.calls[2]![1].streamMode).toBe("safe-redraw");

      // 3rd fault while safe-redraw is restoring -> fails closed, never creates a 4th engine
      await act(async () => factory.mock.calls[2]![1].onError?.(new Error("safe-redraw fault")));
      await waitFor(() => expect(view.getByRole("alert").textContent).toContain("Terminal screen recovery failed: safe-redraw fault"));
      expect(factory).toHaveBeenCalledTimes(3);
    } finally {
      for (const resolve of pendingStarts) resolve();
      view.unmount();
    }
  });

  it("removes a failed view when a complete replay is unavailable", async () => {
    let output!: (data: string | Uint8Array) => void;
    const connect = vi.fn(async () => ({
      onOutput(listener: typeof output) { output = listener; return vi.fn(); },
      write: vi.fn(), resize: vi.fn(), close: vi.fn(),
    }));
    registerTerminalProvider(pane.terminalBinding.endpoint.providerId, { connect });
    const view = render(<TerminalPane pane={pane} />);
    await waitFor(() => expect(output).toBeDefined());
    act(() => {
      output("INITIAL SCREEN");
      output(new Uint8Array(300_000));
      vi.mocked(createWtermGhosttyAdapter).mock.calls[0]![1].onError?.(new WebAssembly.RuntimeError("unreachable"));
    });
    await waitFor(() => expect(view.getByRole("alert").textContent).toContain("Terminal screen recovery failed"));
    expect(view.queryByTestId("terminal-pane")).toBeNull();
    expect(terminalMockState.engines[0]?.dispose).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledOnce();
  });

  it("drops the active size claim when rebuilding the renderer and reclaims on a later gesture", async () => {
    const factory = vi.mocked(createWtermGhosttyAdapter);
    const resize = vi.fn();
    const write = vi.fn();
    registerTerminalProvider(pane.terminalBinding.endpoint.providerId, {
      async connect() {
        return {
          onOutput(listener) { listener("current screen"); return vi.fn(); },
          write, resize, close: vi.fn(),
        };
      },
    });
    const endpoint = { ...pane.terminalBinding.endpoint, resizePty: true };
    const view = render(<TerminalPane pane={{ ...pane, terminalBinding: { endpoint } }} />);
    const host = view.container.querySelector<HTMLElement>(".terminal-pane-host")!;
    await waitFor(() => expect(host.textContent).toBe("current screen"));
    expect(host.dataset.viewerState).toBe("active");
    expect(resize).toHaveBeenCalledOnce();

    await act(async () => factory.mock.calls[0]![1].onError?.(new Error("renderer failed")));
    await waitFor(() => expect(host.textContent).toBe("current screen"));
    expect(factory).toHaveBeenCalledTimes(2);
    expect(host.dataset.viewerState).toBe("passive");
    expect(resize).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();

    act(() => { host.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(host.dataset.viewerState).toBe("active");
    expect(resize).toHaveBeenCalledTimes(2);
  });

  it("ignores output and start rejection from the retired exact attachment", async () => {
    const factory = vi.mocked(createWtermGhosttyAdapter);
    let staleOutput!: (data: string) => void;
    let rejectStart!: (error: Error) => void;
    const oldStart = new Promise<void>((_resolve, reject) => { rejectStart = reject; });
    const close = vi.fn();
    const connect = vi.fn()
      .mockImplementationOnce(async () => ({
        replayStrategy: "fresh-connection",
        onOutput(listener: typeof staleOutput) { staleOutput = listener; return vi.fn(); },
        start() {
          factory.mock.calls[0]![1].onError?.(new WebAssembly.RuntimeError("unreachable"));
          return oldStart;
        },
        write: vi.fn(), resize: vi.fn(), close,
      }))
      .mockImplementationOnce(async () => ({
        replayStrategy: "fresh-connection",
        onOutput(listener: typeof staleOutput) { listener("CURRENT SCREEN"); return vi.fn(); },
        write: vi.fn(), resize: vi.fn(), close: vi.fn(),
      }));
    registerTerminalProvider(pane.terminalBinding.endpoint.providerId, { connect });
    const view = render(<TerminalPane pane={pane} />);
    await waitFor(() => expect(view.getByTestId("terminal-pane").textContent).toBe("CURRENT SCREEN"));
    await act(async () => {
      staleOutput("STALE SCREEN");
      rejectStart(new Error("Retired terminal attach"));
    });
    expect(view.getByTestId("terminal-pane").textContent).toBe("CURRENT SCREEN");
    expect(view.queryByRole("alert")).toBeNull();
    expect(connect).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledOnce();
  });

  it("adopts external viewer onSize as passive and blocks passive ResizeObserver from stealing PTY", async () => {
    const observed: Array<{ callback: ResizeObserverCallback; target: Element | null }> = [];
    class TestResizeObserver {
      private entry: { callback: ResizeObserverCallback; target: Element | null };
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, target: null };
        observed.push(this.entry);
      }
      observe = vi.fn((target: Element) => {
        this.entry.target = target;
      });
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", TestResizeObserver);

    let emitSize: ((size: { cols: number; rows: number }) => void) | undefined;
    const resize = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onSize(listener) {
            emitSize = listener;
            return () => undefined;
          },
          onOutput() {
            return () => undefined;
          },
          write: vi.fn(),
          resize,
          close: vi.fn(),
        };
      },
    });

    const view = render(
      <TerminalPane
        pane={{
          ...pane,
          terminalBinding: {
            endpoint: {
              ...pane.terminalBinding.endpoint,
              resizePty: true,
            },
          },
        }}
      />,
    );

    await waitFor(() => expect(observed).toHaveLength(1));
    await waitFor(() => expect(resize).toHaveBeenCalledTimes(1));

    const container = observed[0]!.target as HTMLElement;
    const host = container.querySelector<HTMLElement>(".terminal-pane-host")!;
    expect(host.dataset.viewerState).toBe("active");

    act(() => {
      emitSize?.({ cols: 118, rows: 39 });
    });

    expect(host.dataset.viewerState).toBe("passive");
    expect(terminalMockState.engines[0]?.resize).toHaveBeenLastCalledWith(118, 39);

    const fitCallsBeforeResize = terminalMockState.engines[0]!.resizeToFit.mock.calls.length;
    Object.defineProperty(container, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(container, "clientHeight", { value: 480, configurable: true });
    observed[0]!.callback([], new TestResizeObserver(() => undefined) as never);

    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(resize).toHaveBeenCalledTimes(1);
    expect(terminalMockState.engines[0]!.resizeToFit).toHaveBeenCalledTimes(fitCallsBeforeResize);
    expect(host.dataset.viewerState).toBe("passive");
    view.unmount();
  });

  it("re-claims active size on pointerdown, focusin, onData, and window focus when activeElement is inside", async () => {
    let emitSize: ((size: { cols: number; rows: number }) => void) | undefined;
    const resize = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onSize(listener) {
            emitSize = listener;
            return () => undefined;
          },
          onOutput() {
            return () => undefined;
          },
          write: vi.fn(),
          resize,
          close: vi.fn(),
        };
      },
    });

    const view = render(
      <TerminalPane
        pane={{
          ...pane,
          terminalBinding: {
            endpoint: {
              ...pane.terminalBinding.endpoint,
              resizePty: true,
            },
          },
        }}
      />,
    );

    await waitFor(() => expect(resize).toHaveBeenCalledTimes(1));
    const slot = view.container.querySelector<HTMLElement>(".terminal-pane-host-slot")!;
    const host = slot.querySelector<HTMLElement>(".terminal-pane-host")!;
    Object.defineProperty(slot, "clientWidth", { value: 640, configurable: true });
    Object.defineProperty(slot, "clientHeight", { value: 384, configurable: true });
    host.tabIndex = -1;

    // 1. pointerdown re-claims active
    act(() => emitSize?.({ cols: 118, rows: 39 }));
    expect(host.dataset.viewerState).toBe("passive");
    act(() => {
      host.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(host.dataset.viewerState).toBe("active");
    expect(resize).toHaveBeenLastCalledWith(80, 24);
    expect(terminalMockState.engines[0]?.resize).toHaveBeenLastCalledWith(118, 39);
    act(() => emitSize?.({ cols: 80, rows: 24 }));
    expect(host.dataset.viewerState).toBe("active");
    expect(terminalMockState.engines[0]?.resize).toHaveBeenLastCalledWith(80, 24);

    // 2. focusin re-claims active
    act(() => emitSize?.({ cols: 118, rows: 39 }));
    expect(host.dataset.viewerState).toBe("passive");
    act(() => {
      host.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    expect(host.dataset.viewerState).toBe("active");
    expect(resize).toHaveBeenLastCalledWith(80, 24);

    // 3. Real typing (onData) in a focused-but-passive pane re-claims active
    host.focus();
    act(() => emitSize?.({ cols: 118, rows: 39 }));
    expect(host.dataset.viewerState).toBe("passive");
    const options = vi.mocked(createWtermGhosttyAdapter).mock.calls.at(-1)?.[1];
    act(() => {
      options?.onData("ls\r");
    });
    expect(host.dataset.viewerState).toBe("active");
    expect(resize).toHaveBeenLastCalledWith(80, 24);

    // 4. window focus re-claims active only when activeElement is inside the pane
    act(() => emitSize?.({ cols: 118, rows: 39 }));
    expect(host.dataset.viewerState).toBe("passive");
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(host.dataset.viewerState).toBe("passive");

    host.focus();
    expect(document.activeElement).toBe(host);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(host.dataset.viewerState).toBe("active");
    expect(resize).toHaveBeenLastCalledWith(80, 24);
    outside.remove();
  });

  it("does not steal PTY size on unfocused mount or unfocused ResizeObserver", async () => {
    const observed: Array<{ callback: ResizeObserverCallback; target: Element | null }> = [];
    class TestResizeObserver {
      private entry: { callback: ResizeObserverCallback; target: Element | null };
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, target: null };
        observed.push(this.entry);
      }
      observe = vi.fn((target: Element) => {
        this.entry.target = target;
      });
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", TestResizeObserver);

    let hasFocus = false;
    vi.mocked(document.hasFocus).mockImplementation(() => hasFocus);
    const resize = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onSize(listener) {
            listener({ cols: 118, rows: 39 });
            return () => undefined;
          },
          onOutput() {
            return () => undefined;
          },
          write: vi.fn(),
          resize,
          close: vi.fn(),
        };
      },
    });

    const view = render(
      <TerminalPane
        pane={{
          ...pane,
          terminalBinding: {
            endpoint: {
              ...pane.terminalBinding.endpoint,
              resizePty: true,
            },
          },
        }}
      />,
    );

    await waitFor(() => expect(observed).toHaveLength(1));
    await waitFor(() =>
      expect(terminalMockState.engines[0]?.resize).toHaveBeenLastCalledWith(118, 39),
    );

    const container = observed[0]!.target as HTMLElement;
    const host = container.querySelector<HTMLElement>(".terminal-pane-host")!;
    expect(resize).not.toHaveBeenCalled();
    expect(terminalMockState.engines[0]?.resizeToFit).not.toHaveBeenCalled();
    expect(host.dataset.viewerState).toBe("passive");

    // Regain focus via pointerdown -> becomes active and resizes to container fit
    hasFocus = true;
    Object.defineProperty(container, "clientWidth", { value: 640, configurable: true });
    Object.defineProperty(container, "clientHeight", { value: 384, configurable: true });
    act(() => {
      host.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(host.dataset.viewerState).toBe("active");
    expect(resize).toHaveBeenCalledTimes(1);
    expect(resize).toHaveBeenLastCalledWith(80, 24);

    // Lose OS focus, fire ResizeObserver -> must NOT steal PTY while unfocused
    hasFocus = false;
    Object.defineProperty(container, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(container, "clientHeight", { value: 480, configurable: true });
    observed[0]!.callback([], new TestResizeObserver(() => undefined) as never);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(resize).toHaveBeenCalledTimes(1);

    // Regain OS focus while activeElement is inside -> applies the deferred resize
    hasFocus = true;
    host.tabIndex = -1;
    host.focus();
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(resize).toHaveBeenCalledTimes(2);
    expect(resize).toHaveBeenLastCalledWith(100, 30);
    view.unmount();
  });

  it("coordinates active/passive ownership across two panes sharing a resizePty connection", async () => {
    const observed: Array<{ callback: ResizeObserverCallback; target: Element | null }> = [];
    class TestResizeObserver {
      private entry: { callback: ResizeObserverCallback; target: Element | null };
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, target: null };
        observed.push(this.entry);
      }
      observe = vi.fn((target: Element) => {
        this.entry.target = target;
      });
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", TestResizeObserver);

    const resize = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onOutput() {
            return () => undefined;
          },
          write: vi.fn(),
          resize,
          close: vi.fn(),
        };
      },
    });

    const resizeEndpoint = {
      ...pane.terminalBinding.endpoint,
      resizePty: true,
    };
    render(
      <div>
        <TerminalPane pane={{ ...pane, id: "pane-a", terminalBinding: { endpoint: resizeEndpoint } }} />
        <TerminalPane pane={{ ...pane, id: "pane-b", terminalBinding: { endpoint: resizeEndpoint } }} />
      </div>,
    );

    await waitFor(() => expect(observed).toHaveLength(2));
    await waitFor(() => expect(resize).toHaveBeenCalled());

    const slotA = observed[0]!.target as HTMLElement;
    const slotB = observed[1]!.target as HTMLElement;
    const hostA = slotA.querySelector<HTMLElement>(".terminal-pane-host")!;
    const hostB = slotB.querySelector<HTMLElement>(".terminal-pane-host")!;

    Object.defineProperty(slotA, "clientWidth", { value: 640, configurable: true });
    Object.defineProperty(slotA, "clientHeight", { value: 384, configurable: true });
    Object.defineProperty(slotB, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(slotB, "clientHeight", { value: 480, configurable: true });

    // Click Pane B -> Pane B becomes active (100x30), Pane A becomes passive
    act(() => {
      hostB.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(hostB.dataset.viewerState).toBe("active");
    expect(hostA.dataset.viewerState).toBe("passive");
    expect(resize).toHaveBeenLastCalledWith(100, 30);

    // Passive Pane A's ResizeObserver must NOT steal size from Pane B
    const callsAfterB = resize.mock.calls.length;
    observed[0]!.callback([], new TestResizeObserver(() => undefined) as never);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(resize).toHaveBeenCalledTimes(callsAfterB);
    expect(hostB.dataset.viewerState).toBe("active");
    expect(hostA.dataset.viewerState).toBe("passive");

    // Focusing and typing in Pane A claims active for Pane A (80x24) and demotes Pane B
    hostA.tabIndex = -1;
    hostA.focus();
    const optionsA = vi.mocked(createWtermGhosttyAdapter).mock.calls[0]?.[1];
    act(() => {
      optionsA?.onData("pwd\r");
    });
    expect(hostA.dataset.viewerState).toBe("active");
    expect(hostB.dataset.viewerState).toBe("passive");
    expect(resize).toHaveBeenLastCalledWith(80, 24);
  });

  it("coordinates active/passive ownership across two fresh-connection panes on the same endpoint", async () => {
    const observed: Array<{ callback: ResizeObserverCallback; target: Element | null }> = [];
    class TestResizeObserver {
      private entry: { callback: ResizeObserverCallback; target: Element | null };
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, target: null };
        observed.push(this.entry);
      }
      observe = vi.fn((target: Element) => {
        this.entry.target = target;
      });
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", TestResizeObserver);

    const resizes: Array<ReturnType<typeof vi.fn>> = [];
    const sizeListeners: Array<(size: { cols: number; rows: number }) => void> = [];
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        const resize = vi.fn();
        resizes.push(resize);
        return {
          replayStrategy: "fresh-connection" as const,
          onSize(listener) {
            sizeListeners.push(listener);
            return () => undefined;
          },
          onOutput() {
            return () => undefined;
          },
          write: vi.fn(),
          resize,
          close: vi.fn(),
        };
      },
    });

    const resizeEndpoint = {
      ...pane.terminalBinding.endpoint,
      resizePty: true,
    };
    render(<TerminalPane pane={{ ...pane, id: "fresh-a", terminalBinding: { endpoint: resizeEndpoint } }} />);
    await waitFor(() => expect(resizes).toHaveLength(1));
    await waitFor(() => expect(resizes[0]).toHaveBeenCalledTimes(1));

    render(<TerminalPane pane={{ ...pane, id: "fresh-b", terminalBinding: { endpoint: resizeEndpoint } }} />);
    await waitFor(() => expect(resizes).toHaveLength(2));
    await waitFor(() => expect(observed).toHaveLength(2));
    await waitFor(() => expect(resizes[1]).toHaveBeenCalledTimes(1));

    const slotA = observed[0]!.target as HTMLElement;
    const slotB = observed[1]!.target as HTMLElement;
    const hostA = slotA.querySelector<HTMLElement>(".terminal-pane-host")!;
    const hostB = slotB.querySelector<HTMLElement>(".terminal-pane-host")!;

    Object.defineProperty(slotA, "clientWidth", { value: 640, configurable: true });
    Object.defineProperty(slotA, "clientHeight", { value: 384, configurable: true });
    Object.defineProperty(slotB, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(slotB, "clientHeight", { value: 480, configurable: true });

    // Focusing Pane B drives Pane B's size on connection 2 and demotes Pane A
    act(() => {
      hostB.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    expect(hostB.dataset.viewerState).toBe("active");
    expect(hostA.dataset.viewerState).toBe("passive");
    expect(resizes[1]).toHaveBeenLastCalledWith(100, 30);

    // Daemon broadcasts Pane B's size to connection 1 -> Pane A adopts 100x30 and stays passive
    act(() => {
      sizeListeners[0]?.({ cols: 100, rows: 30 });
    });
    expect(terminalMockState.engines[0]?.resize).toHaveBeenLastCalledWith(100, 30);
    expect(hostA.dataset.viewerState).toBe("passive");

    // Passive Pane A ResizeObserver must NOT steal PTY back
    const callsA = resizes[0]!.mock.calls.length;
    observed[0]!.callback([], new TestResizeObserver(() => undefined) as never);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(resizes[0]).toHaveBeenCalledTimes(callsA);

    // Clicking Pane A re-claims active for Pane A and demotes Pane B
    act(() => {
      hostA.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(hostA.dataset.viewerState).toBe("active");
    expect(hostB.dataset.viewerState).toBe("passive");
    expect(resizes[0]).toHaveBeenLastCalledWith(80, 24);
  });

  it("keeps active ownership on own resize echo and preserves initial pendingPtySize across pre-flush onSize", async () => {
    let emitSize: ((size: { cols: number; rows: number }) => void) | undefined;
    const resize = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onSize(listener) {
            emitSize = listener;
            return () => undefined;
          },
          onOutput() {
            return () => undefined;
          },
          async start() {
            // Daemon declares previous PTY size before flushPendingPtyResize runs.
            emitSize?.({ cols: 120, rows: 40 });
          },
          write: vi.fn(),
          resize,
          close: vi.fn(),
        };
      },
    });

    const view = render(
      <TerminalPane
        pane={{
          ...pane,
          terminalBinding: {
            endpoint: {
              ...pane.terminalBinding.endpoint,
              resizePty: true,
            },
          },
        }}
      />,
    );

    await waitFor(() => expect(resize).toHaveBeenCalledTimes(1));
    const host = view.container.querySelector<HTMLElement>(".terminal-pane-host")!;
    const [sentCols, sentRows] = resize.mock.calls[0] as [number, number];
    expect(host.dataset.viewerState).toBe("active");
    // T-589: while remoteSized is active, flushPendingPtyResize must NOT prematurely resize
    // the engine to (sentCols, sentRows) before the daemon echoes onSize(sentCols, sentRows).
    expect(terminalMockState.engines[0]?.resize).toHaveBeenLastCalledWith(120, 40);

    // Own resize echo keeps active ownership and applies the new grid size in lockstep.
    act(() => {
      emitSize?.({ cols: sentCols, rows: sentRows });
    });
    expect(host.dataset.viewerState).toBe("active");
    expect(terminalMockState.engines[0]?.resize).toHaveBeenLastCalledWith(sentCols, sentRows);
    view.unmount();
  });

  it("does not self-demote when an earlier in-flight resize echo arrives after a newer resize", async () => {
    let emitSize: ((size: { cols: number; rows: number }) => void) | undefined;
    const resize = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onSize(listener) {
            emitSize = listener;
            return () => undefined;
          },
          onOutput() {
            return () => undefined;
          },
          write: vi.fn(),
          resize,
          close: vi.fn(),
        };
      },
    });

    const view = render(
      <TerminalPane
        pane={{
          ...pane,
          terminalBinding: {
            endpoint: {
              ...pane.terminalBinding.endpoint,
              resizePty: true,
            },
          },
        }}
      />,
    );

    await waitFor(() => expect(resize).toHaveBeenCalledTimes(1));
    const slot = view.container.querySelector<HTMLElement>(".terminal-pane-host-slot")!;
    const host = view.container.querySelector<HTMLElement>(".terminal-pane-host")!;
    const [firstCols, firstRows] = resize.mock.calls[0] as [number, number];

    // Before the first echo returns, pane grows and sends a second resize.
    Object.defineProperty(slot, "clientWidth", { value: 960, configurable: true });
    Object.defineProperty(slot, "clientHeight", { value: 512, configurable: true });
    act(() => {
      host.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(resize).toHaveBeenCalledTimes(2);
    expect(resize).toHaveBeenLastCalledWith(120, 32);

    // Earlier echo arrives first, then the newer echo: pane must stay active throughout.
    act(() => {
      emitSize?.({ cols: firstCols, rows: firstRows });
    });
    expect(host.dataset.viewerState).toBe("active");

    act(() => {
      emitSize?.({ cols: 120, rows: 32 });
    });
    expect(host.dataset.viewerState).toBe("active");
    expect(terminalMockState.engines[0]?.resize).toHaveBeenLastCalledWith(120, 32);
    view.unmount();
  });

  it("does not demote an active sibling when a zero-size pane attempts to claim", async () => {
    const resize = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onOutput() {
            return () => undefined;
          },
          write: vi.fn(),
          resize,
          close: vi.fn(),
        };
      },
    });

    const resizeEndpoint = {
      ...pane.terminalBinding.endpoint,
      resizePty: true,
    };
    const view = render(
      <div>
        <TerminalPane pane={{ ...pane, id: "pane-a", terminalBinding: { endpoint: resizeEndpoint } }} />
        <TerminalPane pane={{ ...pane, id: "pane-b", terminalBinding: { endpoint: resizeEndpoint } }} />
      </div>,
    );

    await waitFor(() => expect(terminalMockState.engines).toHaveLength(2));
    const slots = view.container.querySelectorAll<HTMLElement>(".terminal-pane-host-slot");
    const hosts = view.container.querySelectorAll<HTMLElement>(".terminal-pane-host");
    const [slotA, slotB] = [slots[0]!, slots[1]!];
    const [hostA, hostB] = [hosts[0]!, hosts[1]!];

    Object.defineProperty(slotA, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(slotA, "clientHeight", { value: 480, configurable: true });
    act(() => {
      hostA.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(hostA.dataset.viewerState).toBe("active");
    expect(hostB.dataset.viewerState).toBe("passive");

    // Pane B collapses to 0x0 (unmeasurable); clicking it must not strip Pane A's ownership.
    terminalMockState.engines[1]!.resizeToFit.mockReturnValueOnce(null);
    Object.defineProperty(slotB, "clientWidth", { value: 0, configurable: true });
    Object.defineProperty(slotB, "clientHeight", { value: 0, configurable: true });
    const callsBefore = resize.mock.calls.length;
    act(() => {
      hostB.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(hostA.dataset.viewerState).toBe("active");
    expect(hostB.dataset.viewerState).toBe("passive");
    expect(resize).toHaveBeenCalledTimes(callsBefore);
    view.unmount();
  });

  it("review: passive engine protocol response reaches write without stealing resize ownership", async () => {
    const write = vi.fn();
    const resize = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onOutput() {
            return () => undefined;
          },
          write,
          resize,
          close: vi.fn(),
        };
      },
    });

    const resizeEndpoint = {
      ...pane.terminalBinding.endpoint,
      resizePty: true,
    };
    const view = render(
      <div>
        <TerminalPane pane={{ ...pane, id: "pane-a", terminalBinding: { endpoint: resizeEndpoint } }} />
        <TerminalPane pane={{ ...pane, id: "pane-b", terminalBinding: { endpoint: resizeEndpoint } }} />
      </div>,
    );

    await waitFor(() => expect(terminalMockState.engines).toHaveLength(2));
    const slots = view.container.querySelectorAll<HTMLElement>(".terminal-pane-host-slot");
    const hosts = view.container.querySelectorAll<HTMLElement>(".terminal-pane-host");
    const [slotA, slotB] = [slots[0]!, slots[1]!];
    const [hostA, hostB] = [hosts[0]!, hosts[1]!];

    Object.defineProperty(slotA, "clientWidth", { value: 640, configurable: true });
    Object.defineProperty(slotA, "clientHeight", { value: 384, configurable: true });
    Object.defineProperty(slotB, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(slotB, "clientHeight", { value: 480, configurable: true });

    // Activate Pane B (100x30) so Pane A (80x24) is passive.
    hostB.tabIndex = -1;
    hostB.focus();
    act(() => {
      hostB.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(hostB.dataset.viewerState).toBe("active");
    expect(hostA.dataset.viewerState).toBe("passive");
    const callsAfterB = resize.mock.calls.length;

    // Passive Pane A emits a VT DSR response ("\x1b[0n"): transport write succeeds unchanged,
    // but Pane A must NOT reclaim ownership or resize the shared PTY to 80x24.
    const optionsA = vi.mocked(createWtermGhosttyAdapter).mock.calls[0]?.[1];
    act(() => {
      optionsA?.onData("\x1b[0n");
    });
    expect(write).toHaveBeenCalledWith("\x1b[0n");
    expect(resize).toHaveBeenCalledTimes(callsAfterB);
    expect(hostB.dataset.viewerState).toBe("active");
    expect(hostA.dataset.viewerState).toBe("passive");

    // Even if Pane A held DOM focus while passive, single, coalesced (CPR+DA), and chunk-split
    // automatic query replies must forward unchanged without reclaiming Pane A's geometry.
    hostA.tabIndex = -1;
    hostA.focus();
    act(() => {
      hostB.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    const callsBeforeReplies = resize.mock.calls.length;
    act(() => {
      optionsA?.onData("\x1b[?1;2c");
      optionsA?.onData("\x1b[1;1R\x1b[?1;2c");
      optionsA?.onData("\x1b[1;");
      optionsA?.onData("1R\x1b[?2026;2$y");
    });
    expect(write).toHaveBeenCalledWith("\x1b[?1;2c");
    expect(write).toHaveBeenCalledWith("\x1b[1;1R\x1b[?1;2c");
    expect(write).toHaveBeenCalledWith("\x1b[1;");
    expect(write).toHaveBeenCalledWith("1R\x1b[?2026;2$y");
    expect(resize).toHaveBeenCalledTimes(callsBeforeReplies);
    expect(hostA.dataset.viewerState).toBe("passive");
    expect(hostB.dataset.viewerState).toBe("active");

    // Paired positive: an actual keystroke on focused-but-passive Pane A DOES reclaim 80x24.
    act(() => {
      optionsA?.onData("x");
    });
    expect(write).toHaveBeenCalledWith("x");
    expect(resize).toHaveBeenCalledTimes(callsBeforeReplies + 1);
    expect(resize).toHaveBeenLastCalledWith(80, 24);
    expect(hostA.dataset.viewerState).toBe("active");
    expect(hostB.dataset.viewerState).toBe("passive");
    view.unmount();
  });

  it("review: a pending mount claim cannot steal PTY resize after focus loss or superseding focus", async () => {
    const factory = vi.mocked(createWtermGhosttyAdapter);
    const original = factory.getMockImplementation()!;
    let releaseEngine!: () => void;
    const engineGate = new Promise<void>((resolve) => {
      releaseEngine = resolve;
    });
    factory.mockImplementationOnce(async (host, options) => {
      await engineGate;
      return original(host, options);
    });

    const resize = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onOutput() {
            return () => undefined;
          },
          write: vi.fn(),
          resize,
          close: vi.fn(),
        };
      },
    });

    const resizeEndpoint = {
      ...pane.terminalBinding.endpoint,
      resizePty: true,
    };
    const view = render(
      <TerminalPane pane={{ ...pane, id: "deferred-a", terminalBinding: { endpoint: resizeEndpoint } }} />,
    );
    const host = view.container.querySelector<HTMLElement>(".terminal-pane-host")!;

    // User clicks A before its WASM engine finishes loading, then window loses focus.
    act(() => {
      host.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    hasFocusSpy?.mockReturnValue(false);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });

    await act(async () => {
      releaseEngine();
      await Promise.resolve();
    });
    await waitFor(() => expect(terminalMockState.engines).toHaveLength(1));
    expect(host.dataset.viewerState).toBe("passive");
    expect(resize).not.toHaveBeenCalled();
    view.unmount();

    // Second check: focus moves to an outside control while window stays focused.
    let releaseEngine2!: () => void;
    const engineGate2 = new Promise<void>((resolve) => {
      releaseEngine2 = resolve;
    });
    factory.mockImplementationOnce(async (host2, options2) => {
      await engineGate2;
      return original(host2, options2);
    });
    hasFocusSpy?.mockReturnValue(true);
    const outside = document.createElement("button");
    document.body.append(outside);
    const view2 = render(
      <TerminalPane pane={{ ...pane, id: "deferred-b", terminalBinding: { endpoint: resizeEndpoint } }} />,
    );
    const host2 = view2.container.querySelector<HTMLElement>(".terminal-pane-host")!;
    act(() => {
      host2.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      outside.focus();
    });
    await act(async () => {
      releaseEngine2();
      await Promise.resolve();
    });
    await waitFor(() => expect(terminalMockState.engines).toHaveLength(2));
    expect(host2.dataset.viewerState).toBe("passive");
    expect(resize).not.toHaveBeenCalled();
    outside.remove();
    view2.unmount();
  });

  it("review: equal-size foreign broadcast revokes Lens ownership so passive ResizeObserver cannot steal", async () => {
    const observed: Array<{ callback: ResizeObserverCallback; target: Element | null }> = [];
    class TestResizeObserver {
      private entry: { callback: ResizeObserverCallback; target: Element | null };
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, target: null };
        observed.push(this.entry);
      }
      observe = vi.fn((target: Element) => {
        this.entry.target = target;
      });
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", TestResizeObserver);

    let emitSize: ((size: { cols: number; rows: number }) => void) | undefined;
    const resize = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onSize(listener) {
            emitSize = listener;
            return () => undefined;
          },
          onOutput() {
            return () => undefined;
          },
          write: vi.fn(),
          resize,
          close: vi.fn(),
        };
      },
    });

    const view = render(
      <TerminalPane
        pane={{
          ...pane,
          terminalBinding: {
            endpoint: {
              ...pane.terminalBinding.endpoint,
              resizePty: true,
            },
          },
        }}
      />,
    );

    await waitFor(() => expect(resize).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(observed).toHaveLength(1));
    const slot = observed[0]!.target as HTMLElement;
    const host = slot.querySelector<HTMLElement>(".terminal-pane-host")!;
    const [initialCols, initialRows] = resize.mock.calls[0] as [number, number];

    // Confirm our own initial resize echo -> in-flight queue is now empty, still active.
    act(() => emitSize?.({ cols: initialCols, rows: initialRows }));
    expect(host.dataset.viewerState).toBe("active");

    // Another viewer at the EXACT SAME dimensions claims the PTY -> unmatched equal-size
    // broadcast must revoke Lens ownership.
    act(() => emitSize?.({ cols: initialCols, rows: initialRows }));
    expect(host.dataset.viewerState).toBe("passive");

    // A passive ResizeObserver firing must NOT steal the PTY back.
    Object.defineProperty(slot, "clientWidth", { value: 960, configurable: true });
    Object.defineProperty(slot, "clientHeight", { value: 512, configurable: true });
    observed[0]!.callback([], new TestResizeObserver(() => undefined) as never);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(resize).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it("keeps attach-time grid at daemon size for in-flight 80x24 bytes until onSize echoes, and handles shrink-back + rejected resize", async () => {
    const observed: Array<{ callback: ResizeObserverCallback; target: Element | null }> = [];
    class TestResizeObserver {
      private entry: { callback: ResizeObserverCallback; target: Element | null };
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, target: null };
        observed.push(this.entry);
      }
      observe = vi.fn((target: Element) => {
        this.entry.target = target;
      });
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", TestResizeObserver);

    let emitSize: ((size: { cols: number; rows: number }) => void) | undefined;
    let emitOutput: ((data: string | Uint8Array) => void) | undefined;
    let rejectNextResize = false;
    const resize = vi.fn((_cols: number, _rows: number) => {
      if (rejectNextResize) {
        rejectNextResize = false;
        return Promise.reject(new Error("resize failed"));
      }
      return Promise.resolve();
    });

    const factory = vi.mocked(createWtermGhosttyAdapter);
    const originalFactory = factory.getMockImplementation()!;
    const gridAtWrite: Array<{ text: string; size: [number, number] | undefined }> = [];
    let currentSize: [number, number] | undefined;
    let fitOverride: ((size: { width: number; height: number }) => { cols: number; rows: number }) | null =
      () => ({ cols: 110, rows: 30 });
    factory.mockImplementationOnce(async (host, options) => {
      const engine = await originalFactory(host, options);
      currentSize = [options.cols, options.rows];
      const origWrite = engine.write;
      const origResizeToFit = engine.resizeToFit;
      engine.resize = vi.fn((cols: number, rows: number) => {
        currentSize = [cols, rows];
      });
      engine.resizeToFit = vi.fn((size: { width: number; height: number }) =>
        fitOverride ? fitOverride(size) : origResizeToFit(size),
      );
      engine.write = (data: string | Uint8Array) => {
        gridAtWrite.push({
          text: typeof data === "string" ? data : new TextDecoder().decode(data),
          size: currentSize ? [currentSize[0], currentSize[1]] : undefined,
        });
        origWrite(data);
      };
      return engine;
    });

    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          replayStrategy: "fresh-connection" as const,
          onSize(listener) {
            emitSize = listener;
            return () => undefined;
          },
          onOutput(listener) {
            emitOutput = listener;
            return () => undefined;
          },
          async start() {
            emitSize?.({ cols: 80, rows: 24 });
            emitOutput?.("SNAPSHOT-80x24\r\n");
          },
          write: vi.fn(),
          resize,
          close: vi.fn(),
        };
      },
    });

    const view = render(
      <TerminalPane
        pane={{
          ...pane,
          terminalBinding: {
            endpoint: {
              ...pane.terminalBinding.endpoint,
              resizePty: true,
            },
          },
        }}
      />,
    );

    await waitFor(() => expect(resize).toHaveBeenCalledWith(110, 30));
    const slot = observed[0]!.target as HTMLElement;
    const host = slot.querySelector<HTMLElement>(".terminal-pane-host")!;

    // Before onSize(110, 30) arrives, the grid must still be at 80x24 so in-flight 80x24
    // updates ("Sending message…") apply without premature reflow.
    expect(currentSize).toEqual([80, 24]);
    act(() => {
      emitOutput?.("Sending message…");
    });
    expect(gridAtWrite).toEqual([
      { text: "SNAPSHOT-80x24\r\n", size: [80, 24] },
      { text: "Sending message…", size: [80, 24] },
    ]);

    // Edge case: before onSize(110, 30) arrives, pane shrinks back to 80x24 (640x384).
    // Even though current grid is 80x24, 110x30 is in-flight so 80x24 MUST still be sent.
    fitOverride = null;
    Object.defineProperty(slot, "clientWidth", { value: 640, configurable: true });
    Object.defineProperty(slot, "clientHeight", { value: 384, configurable: true });
    observed[0]!.callback([], new TestResizeObserver(() => undefined) as never);
    await waitFor(() => expect(resize).toHaveBeenCalledWith(80, 24), { timeout: 2000 });

    // Echo 110x30 then 80x24: stays active and transitions in lockstep.
    act(() => {
      emitSize?.({ cols: 110, rows: 30 });
    });
    expect(host.dataset.viewerState).toBe("active");
    expect(currentSize).toEqual([110, 30]);

    act(() => {
      emitSize?.({ cols: 80, rows: 24 });
    });
    expect(host.dataset.viewerState).toBe("active");
    expect(currentSize).toEqual([80, 24]);

    // Edge case: a rejected resize must NOT stay in inFlightRequestedSizes.
    rejectNextResize = true;
    Object.defineProperty(slot, "clientWidth", { value: 960, configurable: true });
    Object.defineProperty(slot, "clientHeight", { value: 512, configurable: true });
    act(() => {
      host.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(resize).toHaveBeenLastCalledWith(120, 32);
    await act(async () => {
      await Promise.resolve();
    });
    // A later external broadcast at 120x32 must demote because our 120x32 request failed.
    act(() => {
      emitSize?.({ cols: 120, rows: 32 });
    });
    expect(host.dataset.viewerState).toBe("passive");
    view.unmount();
  });

  it("keeps live-resize grid at old size while in-flight old-size bytes arrive, then transitions on onSize echo", async () => {
    const observed: Array<{ callback: ResizeObserverCallback; target: Element | null }> = [];
    class TestResizeObserver {
      private entry: { callback: ResizeObserverCallback; target: Element | null };
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, target: null };
        observed.push(this.entry);
      }
      observe = vi.fn((target: Element) => {
        this.entry.target = target;
      });
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", TestResizeObserver);

    let emitSize: ((size: { cols: number; rows: number }) => void) | undefined;
    let emitOutput: ((data: string | Uint8Array) => void) | undefined;
    const resize = vi.fn();

    const factory = vi.mocked(createWtermGhosttyAdapter);
    const originalFactory = factory.getMockImplementation()!;
    const gridAtWrite: Array<{ text: string; size: [number, number] | undefined }> = [];
    let currentSize: [number, number] | undefined;
    let fitOverride: ((size: { width: number; height: number }) => { cols: number; rows: number }) | null =
      () => ({ cols: 80, rows: 24 });
    factory.mockImplementationOnce(async (host, options) => {
      const engine = await originalFactory(host, options);
      currentSize = [options.cols, options.rows];
      const origWrite = engine.write;
      const origResizeToFit = engine.resizeToFit;
      engine.resize = vi.fn((cols: number, rows: number) => {
        currentSize = [cols, rows];
      });
      engine.resizeToFit = vi.fn((size: { width: number; height: number }) =>
        fitOverride ? fitOverride(size) : origResizeToFit(size),
      );
      engine.write = (data: string | Uint8Array) => {
        gridAtWrite.push({
          text: typeof data === "string" ? data : new TextDecoder().decode(data),
          size: currentSize ? [currentSize[0], currentSize[1]] : undefined,
        });
        origWrite(data);
      };
      return engine;
    });

    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          replayStrategy: "fresh-connection" as const,
          onSize(listener) {
            emitSize = listener;
            return () => undefined;
          },
          onOutput(listener) {
            emitOutput = listener;
            return () => undefined;
          },
          async start() {
            emitSize?.({ cols: 80, rows: 24 });
            emitOutput?.("INIT-80x24\r\n");
          },
          write: vi.fn(),
          resize,
          close: vi.fn(),
        };
      },
    });

    const view = render(
      <TerminalPane
        pane={{
          ...pane,
          terminalBinding: {
            endpoint: {
              ...pane.terminalBinding.endpoint,
              resizePty: true,
            },
          },
        }}
      />,
    );

    await waitFor(() => expect(observed).toHaveLength(1));
    await waitFor(() => expect(resize).toHaveBeenCalledWith(80, 24));
    act(() => {
      emitSize?.({ cols: 80, rows: 24 });
    });

    const slot = observed[0]!.target as HTMLElement;
    const host = slot.querySelector<HTMLElement>(".terminal-pane-host")!;
    expect(host.dataset.viewerState).toBe("active");
    expect(currentSize).toEqual([80, 24]);

    // Pane expands to 100x30 (800x480); debounced driveResizeFrom sends resize(100, 30)
    // on an already remoteSized session.
    fitOverride = null;
    Object.defineProperty(slot, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(slot, "clientHeight", { value: 480, configurable: true });
    observed[0]!.callback([], new TestResizeObserver(() => undefined) as never);

    await waitFor(() => expect(resize).toHaveBeenLastCalledWith(100, 30), { timeout: 2000 });
    expect(host.dataset.viewerState).toBe("active");
    // Grid must remain at 80x24 while in-flight old-size PTY bytes still arrive.
    expect(currentSize).toEqual([80, 24]);
    act(() => {
      emitOutput?.("IN-FLIGHT-80x24\r\n");
    });

    // Daemon echoes onSize(100, 30): ownership stays active and grid transitions in lockstep.
    act(() => {
      emitSize?.({ cols: 100, rows: 30 });
      emitOutput?.("AFTER-100x30\r\n");
    });
    expect(host.dataset.viewerState).toBe("active");
    expect(currentSize).toEqual([100, 30]);
    expect(gridAtWrite).toEqual([
      { text: "INIT-80x24\r\n", size: [80, 24] },
      { text: "IN-FLIGHT-80x24\r\n", size: [80, 24] },
      { text: "AFTER-100x30\r\n", size: [100, 30] },
    ]);
    view.unmount();
  });

  it("shows Attaching status, times out a hung attach with a Retry button, and recovers on Retry", async () => {
    setTerminalAttachTimeoutForTest(50);
    let attempt = 0;
    const connect = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise<never>(() => undefined);
      }
      return {
        onOutput(listener: (data: string | Uint8Array) => void) {
          listener("RECOVERED AFTER RETRY\r\n");
          return () => undefined;
        },
        write: vi.fn(),
        resize: vi.fn(),
        close: vi.fn(),
      };
    });
    registerTerminalProvider("lens.plugins.nexus.terminal", { connect });

    render(<TerminalPane pane={pane} />);
    expect(screen.getByTestId("terminal-pane-attaching").textContent).toContain("Attaching");

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Timed out attaching to terminal");
    });
    const retryBtn = screen.getByTestId("terminal-pane-retry");
    act(() => {
      retryBtn.click();
    });

    await waitFor(() => {
      expect(screen.getByTestId("terminal-pane").textContent).toContain("RECOVERED AFTER RETRY");
    });
    expect(screen.queryByTestId("terminal-pane-attaching")).toBeNull();
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("surfaces mid-session provider error with Retry button", async () => {
    let emitErr: ((msg: string) => void) | null = null;
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onOutput(listener: (data: string | Uint8Array) => void) {
            listener("LIVE\r\n");
            return () => undefined;
          },
          onError(listener: (msg: string) => void) {
            emitErr = listener;
            return () => undefined;
          },
          write: vi.fn(),
          resize: vi.fn(),
          close: vi.fn(),
        };
      },
    });

    render(<TerminalPane pane={pane} />);
    await waitFor(() => expect(emitErr).not.toBeNull());
    act(() => {
      emitErr?.("daemon restarted mid-session");
    });
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("daemon restarted mid-session");
      expect(screen.getByTestId("terminal-pane-retry")).toBeTruthy();
    });
  });

  it("closes late-resolving connection after attach timeout and skips start on buffered early onError", async () => {
    setTerminalAttachTimeoutForTest(40);
    let resolveLate!: (conn: {
      onOutput: (l: (d: string | Uint8Array) => void) => () => void;
      write: (data: string) => void;
      resize: (cols: number, rows: number) => void;
      close: () => void;
    }) => void;
    const lateClose = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      connect() {
        return new Promise((resolve) => {
          resolveLate = resolve;
        });
      },
    });

    const first = render(<TerminalPane pane={pane} />);
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Timed out attaching to terminal");
    });
    resolveLate({
      onOutput: () => () => undefined,
      write: vi.fn(),
      resize: vi.fn(),
      close: lateClose,
    });
    await waitFor(() => expect(lateClose).toHaveBeenCalledOnce());
    first.unmount();
    clearTerminalSessionsForTest();
    clearTerminalProvidersForTest();

    setTerminalAttachTimeoutForTest(null);
    const earlyClose = vi.fn();
    const startSpy = vi.fn(async () => undefined);
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onOutput: () => () => undefined,
          onSize: () => () => undefined,
          onError(listener: (msg: string) => void) {
            listener("buffered early daemon error");
            return () => undefined;
          },
          start: startSpy,
          write: vi.fn(),
          resize: vi.fn(),
          close: earlyClose,
        };
      },
    });
    render(<TerminalPane pane={pane} />);
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("buffered early daemon error");
    });
    expect(startSpy).not.toHaveBeenCalled();
    expect(earlyClose).toHaveBeenCalledOnce();
  });

});
