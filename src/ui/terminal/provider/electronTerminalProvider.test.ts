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

  it("attaches the exact marked Shell drawer without a command or a separate start path", async () => {
    const { bridge } = installElectronBridge();
    const endpointId = "local-shell:/repo";
    const connection = await createElectronTerminalProvider().connect({
      endpointId, providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID, writable: true,
      metadata: { cwd: "/repo", operatorDrawer: true, command: "should not travel" },
    });
    expect(bridge.terminalAttach).toHaveBeenCalledExactlyOnceWith({
      endpointId, profile: "user-shell", cwd: "/repo", operatorDrawer: true,
    });
    expect(connection.start).toBeUndefined();
  });

  it("keeps the session key apart from cwd when reattaching a marked operator drawer", async () => {
    const { bridge } = installElectronBridge();
    const endpointId = `local-session-shell:${encodeURIComponent(JSON.stringify(["native", "session-a"]))}`;
    const provider = createElectronTerminalProvider();
    for (const cwd of ["/first-project", "/different-project"]) {
      const connection = await provider.connect({
        endpointId,
        providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
        metadata: { cwd, operatorDrawer: true },
      });
      expect(connection.onExit).toBeTypeOf("function");
      await connection.close();
    }
    expect(bridge.terminalAttach.mock.calls).toEqual([
      [{ endpointId, profile: "user-shell", cwd: "/first-project", operatorDrawer: true }],
      [{ endpointId, profile: "user-shell", cwd: "/different-project", operatorDrawer: true }],
    ]);
  });

  it("fails visibly for a restored old Run endpoint, before opening any terminal", async () => {
    const { bridge } = installElectronBridge();
    await expect(createElectronTerminalProvider().connect({
      endpointId: "local-run:4d2b8691-601a-4dc7-8005-0cb8bb29765e",
      providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
    })).rejects.toThrow("This old Run pane is retired. Open your Shell drawer instead.");
    expect(bridge.terminalAttach).not.toHaveBeenCalled();
  });

  it.each([
    ["other-endpoint", "/repo", true],
    ["local-shell:/repo", "/other", true],
    ["local-shell:/repo", "/repo", "true"],
  ])("does not grant the Shell marker to a nonmatching binding: %s", async (endpointId, cwd, operatorDrawer) => {
    const { bridge } = installElectronBridge();
    const connection = await createElectronTerminalProvider().connect({
      endpointId,
      providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
      metadata: { cwd, operatorDrawer },
    });
    expect(bridge.terminalAttach).toHaveBeenCalledExactlyOnceWith({ endpointId, profile: "user-shell", cwd });
    expect(connection.onExit).toBeUndefined();
  });

  it("keeps the drawer Shell's typed exit separate from PTY output and stops forwarding input", async () => {
    const { bridge, emit } = installElectronBridge();
    const connection = await createElectronTerminalProvider().connect({
      endpointId: "local-shell",
      providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
      writable: true,
      resizePty: true,
      metadata: { operatorDrawer: true },
    });
    const output = vi.fn();
    const exit = vi.fn();
    connection.onOutput(output);
    connection.onExit!(exit);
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
