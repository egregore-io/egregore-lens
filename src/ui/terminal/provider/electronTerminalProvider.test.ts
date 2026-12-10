// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalEndpointRef } from "@/ui/workbench/protocol";
import {
  createElectronTerminalProvider,
  ELECTRON_TERMINAL_BACKLOG_BYTES,
  LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
  utf8ByteLength,
} from "./electronTerminalProvider";

type TerminalFrame = {
  attachId: string;
  endpointId?: string;
  replay?: boolean;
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
    // A deferred source: output reaches listeners once the consumer starts it.
    expect(connection.start).toBeTypeOf("function");
    expect(bridge.terminalAttach).toHaveBeenCalledWith({
      endpointId: "local-shell",
      profile: "user-shell",
      cwd: "/repo",
    });

    const chunks: string[] = [];
    const off = connection.onOutput((data) => chunks.push(String(data)));
    await connection.start!();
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

  it("attaches the exact marked Shell without a command; its output waits for the consumer's start", async () => {
    const { bridge } = installElectronBridge();
    const endpointId = "local-shell:/repo";
    const connection = await createElectronTerminalProvider().connect({
      endpointId, providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID, writable: true,
      metadata: { cwd: "/repo", operatorDrawer: true, command: "should not travel" },
    });
    expect(bridge.terminalAttach).toHaveBeenCalledExactlyOnceWith({
      endpointId, profile: "user-shell", cwd: "/repo", operatorDrawer: true,
    });
    expect(connection.start).toBeTypeOf("function");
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
    })).rejects.toThrow("This old Run pane is retired. Open your Shell instead.");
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

  // T-910 story 3 (the replay fix f6d6d08ab redone on today's provider): a Shell tab that
  // reattaches (tab switch, move, reload) shows its scrollback, painted as history.
  it("shows replay frames that arrive BEFORE the attach reply, as history and in order, then live output; other attaches are ignored", async () => {
    const { bridge, emit } = installElectronBridge();
    // Main's real ordering: the replay is sent inside the attach call, ahead of its reply,
    // and other panes' frames can interleave.
    bridge.terminalAttach.mockImplementationOnce(async () => {
      const frame = (attachId: string, data: string, endpointId = "local-shell:/repo") => ({
        attachId, endpointId, kind: "output", data, replay: true,
      });
      emit("terminal:frame", frame("attach-1", "line 1\r\n"));
      emit("terminal:frame", frame("other-attach", "OTHER PANE\r\n"));
      emit("terminal:frame", frame("attach-x", "OTHER ENDPOINT\r\n", "local-shell:/elsewhere"));
      emit("terminal:frame", frame("attach-1", "line 2\x1b[6n\r\n"));
      return { attachId: "attach-1" };
    });
    const provider = createElectronTerminalProvider();
    const connection = await provider.connect({
      endpointId: "local-shell:/repo",
      providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
      writable: true,
      resizePty: true,
      metadata: { cwd: "/repo" },
    });

    // Live output after the reply but before the consumer starts is held behind the replay.
    emit("terminal:frame", { attachId: "attach-1", endpointId: "local-shell:/repo", kind: "output", data: "live 1" });
    emit("terminal:frame", { attachId: "other-attach", endpointId: "local-shell:/repo", kind: "output", data: "OTHER LIVE" });

    // The consumer contract (terminalSessionRegistry): listeners first, then start().
    const seen: Array<[string, boolean]> = [];
    connection.onOutput((data, meta) => seen.push([String(data), meta?.history === true]));
    expect(seen).toEqual([]);
    await connection.start!();
    expect(seen).toEqual([
      ["line 1\r\nline 2\x1b[6n\r\n", true],
      ["live 1", false],
    ]);

    emit("terminal:frame", { attachId: "attach-1", endpointId: "local-shell:/repo", kind: "output", data: "live 2" });
    emit("terminal:frame", { attachId: "other-attach", endpointId: "local-shell:/repo", kind: "output", data: "OTHER 2" });
    await connection.start!(); // idempotent: nothing is delivered twice
    expect(seen.map(([data]) => data).join("")).toBe("line 1\r\nline 2\x1b[6n\r\nlive 1live 2");
    expect(seen.at(-1)).toEqual(["live 2", false]);

    await connection.close();
    emit("terminal:frame", { attachId: "attach-1", endpointId: "local-shell:/repo", kind: "output", data: "after close" });
    expect(seen.map(([data]) => data)).not.toContain("after close");
  });

  it("a replay-tagged frame after the reply is history too; untagged live frames are not", async () => {
    const { emit } = installElectronBridge();
    const connection = await createElectronTerminalProvider().connect({
      endpointId: "e",
      providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
    });
    const seen: Array<[string, boolean]> = [];
    connection.onOutput((data, meta) => seen.push([String(data), meta?.history === true]));
    await connection.start!();
    emit("terminal:frame", { attachId: "attach-1", endpointId: "e", kind: "output", data: "old", replay: true });
    emit("terminal:frame", { attachId: "attach-1", endpointId: "e", kind: "output", data: "new" });
    expect(seen).toEqual([["old", true], ["new", false]]);
  });

  async function heldThrough(frames: string[], live: string[] = []) {
    const { bridge, emit } = installElectronBridge();
    bridge.terminalAttach.mockImplementationOnce(async () => {
      for (const data of frames) emit("terminal:frame", { attachId: "attach-1", endpointId: "e", kind: "output", data });
      return { attachId: "attach-1" };
    });
    const connection = await createElectronTerminalProvider().connect({
      endpointId: "e",
      providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
    });
    for (const data of live) emit("terminal:frame", { attachId: "attach-1", endpointId: "e", kind: "output", data });
    const chunks: string[] = [];
    connection.onOutput((data) => chunks.push(String(data)));
    await connection.start!();
    return chunks.join("");
  }
  const utf8 = (text: string) => new TextEncoder().encode(text).byteLength;
  const CAP = ELECTRON_TERMINAL_BACKLOG_BYTES;

  it("the cap counts UTF-8 bytes: exactly CAP bytes are kept whole, one byte more drops the oldest", async () => {
    expect(utf8ByteLength("a€😀\ud800")).toBe(utf8("a€😀\ud800"));
    const euro = "€"; // 3 bytes, 1 char
    const exact = euro.repeat((CAP - 2) / 3) + "ab"; // CAP bytes, far fewer chars
    expect(utf8(exact)).toBe(CAP);
    expect(await heldThrough([exact])).toBe(exact);
    const over = await heldThrough([exact], ["Z"]);
    expect(utf8(over)).toBeLessThanOrEqual(CAP);
    expect(over.endsWith("abZ")).toBe(true);
    expect(over.startsWith("€")).toBe(true); // cut on a code point, not inside one
    // A multibyte stream whose char count is under CAP but byte count is over it.
    const chunk = "€".repeat(100_000); // 300 000 bytes, 100 000 chars
    const many = Array.from({ length: 10 }, () => chunk); // 3 000 000 bytes, 1 000 000 chars
    const kept = await heldThrough(many);
    expect(utf8(kept)).toBeLessThanOrEqual(CAP);
    expect(utf8(kept)).toBeGreaterThan(CAP - 3);
  });

  it("a single oversized frame is trimmed to its newest CAP bytes, held early or late", async () => {
    const big = "x".repeat(CAP + 10) + "TAIL";
    for (const kept of [await heldThrough([big]), await heldThrough([], [big]), await heldThrough(["old"], [big])]) {
      expect(utf8(kept)).toBe(CAP);
      expect(kept.endsWith("TAIL")).toBe(true);
      expect(kept).not.toContain("old");
    }
    // Multibyte oversized frame: still at most CAP bytes, never a split code point.
    const wide = "😀".repeat(CAP / 4 + 5);
    const keptWide = await heldThrough([wide]);
    expect(utf8(keptWide)).toBe(CAP);
    expect(keptWide).toBe("😀".repeat(CAP / 4));
  });

  it("bounds held fragment bookkeeping and keeps the newest contiguous tail", async () => {
    const { bridge, emit } = installElectronBridge();
    bridge.terminalAttach.mockImplementationOnce(async () => {
      // 3000 alternating attaches cannot merge: the fragment bound must still hold.
      for (let i = 0; i < 3000; i += 1) {
        emit("terminal:frame", { attachId: i % 2 ? "attach-1" : "other", endpointId: "e", kind: "output", data: `${i},` });
      }
      return { attachId: "attach-1" };
    });
    const connection = await createElectronTerminalProvider().connect({
      endpointId: "e",
      providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
    });
    const chunks: string[] = [];
    connection.onOutput((data) => chunks.push(String(data)));
    await connection.start!();
    const kept = chunks.join("").split(",").filter(Boolean).map(Number);
    expect(kept.length).toBeLessThanOrEqual(512);
    expect(kept.at(-1)).toBe(2999);
    expect(kept).toEqual(kept.map((_, k) => kept[0]! + 2 * k));
  });

  it("unsubscribes when attach is refused", async () => {
    const { bridge } = installElectronBridge();
    const off = vi.fn();
    bridge.on.mockImplementationOnce(() => off);
    bridge.terminalAttach.mockRejectedValueOnce(new Error("Terminal access is limited to the Lens window."));
    await expect(
      createElectronTerminalProvider().connect({
        endpointId: "e",
        providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
      }),
    ).rejects.toThrow(/limited to the Lens window/);
    expect(off).toHaveBeenCalledOnce();
  });


  it("treats the Main shell (the folderless endpoint, started in a folder) as a managed Shell", async () => {
    const { bridge } = installElectronBridge();
    const connection = await createElectronTerminalProvider().connect({
      endpointId: "local-shell", providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
      metadata: { cwd: "/repo", operatorDrawer: true },
    });
    expect(bridge.terminalAttach).toHaveBeenCalledExactlyOnceWith({
      endpointId: "local-shell", profile: "user-shell", cwd: "/repo", operatorDrawer: true,
    });
    expect(connection.onExit).toBeTypeOf("function");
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
