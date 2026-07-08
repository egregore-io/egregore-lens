import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { createTerminalPtyHost } = require("../../electron/terminalPtyHost.cjs");

function createFakePtyFactory() {
  const ptys: Array<{
    command: string;
    args: string[];
    options: { cwd?: string };
    writes: string[];
    resizes: Array<[number, number]>;
    killed: boolean;
    onData(listener: (data: string) => void): { dispose(): void };
    onExit(listener: (event: { exitCode: number; signal: number }) => void): {
      dispose(): void;
    };
    write(data: string): void;
    resize(cols: number, rows: number): void;
    kill(): void;
    emitData(data: string): void;
    emitExit(exitCode?: number, signal?: number): void;
  }> = [];
  const factory = {
    spawn: vi.fn((command: string, args: string[], options: { cwd?: string }) => {
      const dataListeners = new Set<(data: string) => void>();
      const exitListeners = new Set<(event: { exitCode: number; signal: number }) => void>();
      const pty = {
        command,
        args,
        options,
        writes: [] as string[],
        resizes: [] as Array<[number, number]>,
        killed: false,
        onData(listener: (data: string) => void) {
          dataListeners.add(listener);
          return { dispose: () => dataListeners.delete(listener) };
        },
        onExit(listener: (event: { exitCode: number; signal: number }) => void) {
          exitListeners.add(listener);
          return { dispose: () => exitListeners.delete(listener) };
        },
        write(data: string) {
          this.writes.push(data);
        },
        resize(cols: number, rows: number) {
          this.resizes.push([cols, rows]);
        },
        kill() {
          this.killed = true;
        },
        emitData(data: string) {
          for (const listener of dataListeners) listener(data);
        },
        emitExit(exitCode = 0, signal = 0) {
          for (const listener of exitListeners) listener({ exitCode, signal });
        },
      };
      ptys.push(pty);
      return pty;
    }),
    ptys,
  };
  return factory;
}

describe("terminalPtyHost", () => {
  it("keeps one pty per endpoint, replays output, fans out live data, and detaches without killing", () => {
    const ptyFactory = createFakePtyFactory();
    const host = createTerminalPtyHost({ ptyFactory, maxRingBytes: 1024 });
    const firstFrames: unknown[] = [];

    const first = host.attach({
      endpointId: "term-1",
      writable: true,
      resizePty: true,
      command: "bash",
      args: ["-l"],
      cwd: "/repo",
      cols: 100,
      rows: 30,
      onFrame: (frame: unknown) => firstFrames.push(frame),
    });

    expect(ptyFactory.spawn).toHaveBeenCalledTimes(1);
    expect(ptyFactory.ptys[0]?.command).toBe("bash");
    expect(ptyFactory.ptys[0]?.args).toEqual(["-l"]);
    expect(ptyFactory.ptys[0]?.options.cwd).toBe("/repo");

    ptyFactory.ptys[0]?.emitData("hello");
    expect(firstFrames).toContainEqual({
      endpointId: "term-1",
      kind: "output",
      seq: 1,
      data: "hello",
    });

    const secondFrames: unknown[] = [];
    const second = host.attach({
      endpointId: "term-1",
      writable: true,
      resizePty: true,
      onFrame: (frame: unknown) => secondFrames.push(frame),
    });

    expect(ptyFactory.spawn).toHaveBeenCalledTimes(1);
    expect(secondFrames).toContainEqual({
      endpointId: "term-1",
      kind: "output",
      seq: 1,
      data: "hello",
      replay: true,
    });

    ptyFactory.ptys[0]?.emitData(" world");
    expect(firstFrames.at(-1)).toEqual({
      endpointId: "term-1",
      kind: "output",
      seq: 2,
      data: " world",
    });
    expect(secondFrames.at(-1)).toEqual({
      endpointId: "term-1",
      kind: "output",
      seq: 2,
      data: " world",
    });

    first.write("ls\n");
    first.resize(120, 40);
    expect(ptyFactory.ptys[0]?.writes).toEqual(["ls\n"]);
    expect(ptyFactory.ptys[0]?.resizes).toEqual([[120, 40]]);

    first.detach();
    expect(ptyFactory.ptys[0]?.killed).toBe(false);
    second.close();
    expect(ptyFactory.ptys[0]?.killed).toBe(true);
  });

  it("rejects non-allowlisted commands before spawning", () => {
    const ptyFactory = createFakePtyFactory();
    const host = createTerminalPtyHost({ ptyFactory, maxRingBytes: 1024 });

    expect(() =>
      host.attach({
        endpointId: "term-unsafe",
        command: "rm",
        args: ["-rf", "/"],
        onFrame: vi.fn(),
      }),
    ).toThrow(/not allowed/);
    expect(ptyFactory.spawn).not.toHaveBeenCalled();
  });
});
