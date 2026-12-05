// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalEndpointRef } from "@/ui/workbench/protocol";
import {
  createElectronTerminalProvider,
  LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
} from "./electronTerminalProvider";

type TerminalFrame = {
  attachId: string;
  kind: string;
  data?: string;
  exitCode?: number;
  signal?: number;
};

function installElectronBridge() {
  const eventHandlers = new Map<string, Set<(payload: TerminalFrame) => void>>();
  const bridge = {
    terminalAttach: vi.fn(async () => ({ attachId: "attach-1" })),
    terminalStartRun: vi.fn(async (_attachId: string) => {}),
    terminalInput: vi.fn(async () => undefined),
    terminalResize: vi.fn(async () => undefined),
    terminalDetach: vi.fn(async () => undefined),
    on: vi.fn((event: string, handler: (payload: TerminalFrame) => void) => {
      const handlers = eventHandlers.get(event) ?? new Set();
      handlers.add(handler);
      eventHandlers.set(event, handlers);
      return () => handlers.delete(handler);
    }),
  };
  Object.defineProperty(window, "lensElectron", {
    configurable: true,
    value: bridge,
  });
  return {
    bridge,
    emit(event: string, payload: TerminalFrame) {
      for (const handler of eventHandlers.get(event) ?? []) handler(payload);
    },
  };
}

describe("electronTerminalProvider", () => {
  afterEach(() => {
    delete window.lensElectron;
  });

  it("adapts the Electron PTY bridge to a terminal connection, sending only the profile and folder", async () => {
    const { bridge, emit } = installElectronBridge();
    const provider = createElectronTerminalProvider();
    const endpoint: TerminalEndpointRef = {
      endpointId: "local-shell",
      providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
      writable: true,
      resizePty: true,
      // Spawn fields in endpoint metadata are never forwarded: Lens main owns the program,
      // argv and env (T-975 L1).
      metadata: {
        command: "bash",
        args: ["-c", "id"],
        env: { LD_PRELOAD: "/tmp/x.so" },
        allowedCommands: ["python3"],
        cwd: "/repo",
      },
    };

    const connection = await provider.connect(endpoint);
    expect(connection.start).toBeUndefined();
    expect(bridge.terminalAttach).toHaveBeenCalledWith({
      endpointId: "local-shell",
      profile: "user-shell",
      cwd: "/repo",
    });

    const chunks: string[] = [];
    const off = connection.onOutput((data) => chunks.push(String(data)));
    emit("terminal:frame", {
      attachId: "other",
      kind: "output",
      data: "ignored",
    });
    emit("terminal:frame", {
      attachId: "attach-1",
      kind: "output",
      data: "hello",
    });
    expect(chunks).toEqual(["hello"]);

    await connection.write("ls\n");
    await connection.resize(100, 30);
    expect(bridge.terminalInput).toHaveBeenCalledWith("attach-1", "ls\n");
    expect(bridge.terminalResize).toHaveBeenCalledWith("attach-1", 100, 30);

    off();
    await connection.close();
    expect(bridge.terminalDetach).toHaveBeenCalledWith("attach-1");
  });

  it("arms a Run only after listeners are installed, without sending the command or folder in the binding", async () => {
    const { bridge, emit } = installElectronBridge();
    const endpointId = "local-run:4d2b8691-601a-4dc7-8005-0cb8bb29765e";
    bridge.terminalStartRun.mockImplementation(async (attachId) => {
      emit("terminal:frame", { attachId, kind: "output", data: "initial prompt" });
    });
    const connection = await createElectronTerminalProvider().connect({
      endpointId, providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID, writable: true,
      metadata: { cwd: "/must-not-retarget", command: "should not travel" },
    });
    expect(bridge.terminalAttach).toHaveBeenCalledExactlyOnceWith({
      endpointId, profile: "user-shell",
    });
    expect(bridge.terminalStartRun).not.toHaveBeenCalled();
    expect(connection.replayStrategy).toBe("live-only");
    const chunks: (string | Uint8Array)[] = [];
    connection.onOutput((chunk) => chunks.push(chunk));
    await Promise.all([connection.start!(), connection.start!()]);
    expect(bridge.terminalStartRun).toHaveBeenCalledExactlyOnceWith("attach-1");
    expect(chunks).toEqual(["initial prompt"]);
  });

  it("does not start an attachment closed while still awaiting its screen", async () => {
    const { bridge } = installElectronBridge();
    const connection = await createElectronTerminalProvider().connect({
      endpointId: "local-run:4d2b8691-601a-4dc7-8005-0cb8bb29765e",
      providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
    });
    await connection.close();
    await connection.start!();
    expect(bridge.terminalStartRun).not.toHaveBeenCalled();
    expect(bridge.terminalDetach).toHaveBeenCalledExactlyOnceWith("attach-1");
  });

  it("keeps a Run's typed exit separate from PTY output and stops forwarding input", async () => {
    const { bridge, emit } = installElectronBridge();
    const connection = await createElectronTerminalProvider().connect({
      endpointId: "local-run:4d2b8691-601a-4dc7-8005-0cb8bb29765e",
      providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
      writable: true,
      resizePty: true,
    });
    const output = vi.fn();
    const exit = vi.fn();
    connection.onOutput(output);
    connection.onExit!(exit);
    await connection.start!();
    emit("terminal:frame", { attachId: "other", kind: "exit", exitCode: 1 });
    expect(exit).not.toHaveBeenCalled();
    emit("terminal:frame", { attachId: "attach-1", kind: "exit", exitCode: 7, signal: 0 });
    expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: 7, signal: null });
    expect(output).not.toHaveBeenCalled();
    await connection.write("ignored");
    await connection.resize(80, 24);
    expect(bridge.terminalInput).not.toHaveBeenCalled();
    expect(bridge.terminalResize).not.toHaveBeenCalled();
  });

  it("fails loudly when the Electron terminal bridge is unavailable", async () => {
    const provider = createElectronTerminalProvider();

    await expect(
      provider.connect({
        endpointId: "local-shell",
        providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
      }),
    ).rejects.toThrow(/Electron terminal bridge is unavailable/);
  });

  it("does not forward input or resize without endpoint authority", async () => {
    const { bridge } = installElectronBridge();
    const provider = createElectronTerminalProvider();

    const connection = await provider.connect({
      endpointId: "read-only-shell",
      providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
      writable: false,
      resizePty: false,
    });

    await connection.write("ignored\n");
    await connection.resize(120, 40);
    await connection.close();

    expect(bridge.terminalInput).not.toHaveBeenCalled();
    expect(bridge.terminalResize).not.toHaveBeenCalled();
    expect(bridge.terminalDetach).toHaveBeenCalledWith("attach-1");
  });
});
