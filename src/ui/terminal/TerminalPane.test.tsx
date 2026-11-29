// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import { createWtermGhosttyAdapter } from "./engine/wtermGhosttyAdapter";
import {
  clearTerminalProvidersForTest,
  registerTerminalProvider,
} from "./provider/terminalProviderRegistry";
import { TerminalPane } from "./TerminalPane";
import { clearTerminalSessionsForTest } from "./terminalSessionRegistry";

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
    cleanup();
    clearTerminalSessionsForTest();
    clearTerminalProvidersForTest();
    terminalMockState.engines = [];
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  const pane = {
    id: "terminal-1",
    slot: "main",
    chrome: "main",
    kind: "terminal",
    title: "hugo terminal",
    active: true,
    terminalBinding: {
      endpoint: {
        providerId: "lens.plugins.nexus.terminal",
        endpointId: "agent:hugo",
        title: "hugo",
        writable: true,
      },
    },
  } satisfies WorkbenchPane;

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
              title: "renamed hugo",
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

  it("Bob: a replacement still restoring must stop on its first failure, even after the cooldown", async () => {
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
});
