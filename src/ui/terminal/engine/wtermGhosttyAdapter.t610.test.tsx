// @vitest-environment jsdom
import { readFile } from "node:fs/promises";
import path from "node:path";
import { GhosttyCore } from "@wterm/ghostty";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createWtermGhosttyAdapter,
  resetGhosttyCoreForTest,
} from "./wtermGhosttyAdapter";

vi.mock("../../../../node_modules/@wterm/ghostty/wasm/ghostty-vt.wasm?import&url", () => ({
  default: "/ghostty-vt.wasm",
}));

let wasmFetchCount = 0;

beforeAll(() => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : String((input as { url?: string })?.url ?? input);
    if (url.split("?")[0].endsWith(".wasm")) {
      wasmFetchCount += 1;
      const wasmOnDisk = path.join(
        process.cwd(),
        "node_modules/@wterm/ghostty/wasm/ghostty-vt.wasm",
      );
      const bytes = await readFile(wasmOnDisk);
      return new Response(bytes, {
        headers: { "content-type": "application/wasm" },
      });
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;

  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 640,
    height: 320,
    top: 0,
    left: 0,
    right: 640,
    bottom: 320,
    x: 0,
    y: 0,
    toJSON() {},
  } as DOMRect);
});

describe("wtermGhosttyAdapter T-610 WASM module caching & disposal", () => {
  afterEach(() => {
    resetGhosttyCoreForTest();
    vi.restoreAllMocks();
  });

  it("compiles Ghostty WASM once across multiple panes, isolates grids, disables debug, and releases WASM state on dispose", async () => {
    resetGhosttyCoreForTest();
    wasmFetchCount = 0;
    const compileSpy = vi.spyOn(WebAssembly, "compile");

    const cores: GhosttyCore[] = [];
    const origInit = GhosttyCore.prototype.init;
    vi.spyOn(GhosttyCore.prototype, "init").mockImplementation(function (
      this: GhosttyCore,
      cols,
      rows,
    ) {
      cores.push(this);
      return origInit.call(this, cols, rows);
    });

    const hostA = document.createElement("div");
    const hostB = document.createElement("div");
    document.body.append(hostA, hostB);

    const adapterA = await createWtermGhosttyAdapter(hostA, {
      cols: 40,
      rows: 8,
      writable: true,
      onData: vi.fn(),
      onTitle: vi.fn(),
    });
    const adapterB = await createWtermGhosttyAdapter(hostB, {
      cols: 40,
      rows: 8,
      writable: true,
      onData: vi.fn(),
      onTitle: vi.fn(),
    });

    try {
      expect(wasmFetchCount).toBe(1);
      expect(compileSpy).toHaveBeenCalledTimes(1);
      expect(cores).toHaveLength(2);
      expect(cores[0]).not.toBe(cores[1]);
      expect((globalThis as Record<string, unknown>).__wterm).toBeUndefined();

      adapterA.write("pane-alpha");
      adapterB.write("pane-beta");
      expect(adapterA.snapshotText()).toContain("pane-alpha");
      expect(adapterA.snapshotText()).not.toContain("pane-beta");
      expect(adapterB.snapshotText()).toContain("pane-beta");
      expect(adapterB.snapshotText()).not.toContain("pane-alpha");

      const coreAInternal = cores[0] as unknown as {
        wasm?: { exports: { deinit?: (ptr: number) => void; free_buffer?: (p: number, s: number) => void } };
        termPtr?: number;
      };
      expect(coreAInternal.wasm).toBeDefined();
      expect(coreAInternal.termPtr).not.toBe(0);

      adapterA.dispose();
      expect(coreAInternal.termPtr).toBe(0);
      expect(coreAInternal.wasm).toBeUndefined();

      // Disposing pane A must not affect pane B's isolated WASM instance.
      adapterB.write("\r\nstill-alive");
      expect(adapterB.snapshotText()).toContain("pane-beta");
      expect(adapterB.snapshotText()).toContain("still-alive");
    } finally {
      adapterA.dispose();
      adapterB.dispose();
      hostA.remove();
      hostB.remove();
    }
  });
});
