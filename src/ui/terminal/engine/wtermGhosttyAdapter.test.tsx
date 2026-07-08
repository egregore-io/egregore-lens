// @vitest-environment jsdom
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createWtermGhosttyAdapter,
  resetGhosttyCoreForTest,
} from "./wtermGhosttyAdapter";

beforeAll(() => {
  // Ghostty loads its VT WASM via `fetch(new URL("...ghostty-vt.wasm", import.meta.url))`.
  // In Electron/Vite that resolves to a real HTTP(S)/asset URL the browser can fetch; in the
  // headless test runtime it resolves to a file:// URL that node's fetch cannot read. Serve
  // the REAL committed wasm from disk for file:// URLs only. The WASM binary and the VT parse
  // are unmodified — this adapts byte delivery for the runtime, it does not mock the engine.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : String((input as { url?: string })?.url ?? input);
    if (url.startsWith("file:") && url.endsWith(".wasm")) {
      const bytes = await readFile(fileURLToPath(url));
      return new Response(bytes, {
        headers: { "content-type": "application/wasm" },
      });
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;

  // jsdom performs no layout, so measured boxes are 0. Give any measured element a nonzero
  // box so WTerm.init can construct its DOM grid. The parsed VT grid asserted below comes from
  // the engine core (via the debug adapter), not from these pixel measurements.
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

describe("wtermGhosttyAdapter", () => {
  afterEach(() => {
    resetGhosttyCoreForTest();
  });

  it("loads real Ghostty VT WASM in the test runtime and parses PTY bytes into the grid", async () => {
    const host = document.createElement("div");
    host.style.width = "640px";
    host.style.height = "320px";
    document.body.appendChild(host);

    // GhosttyCore.load() + WTerm.init() both succeed inside createWtermGhosttyAdapter.
    const adapter = await createWtermGhosttyAdapter(host, {
      cols: 80,
      rows: 24,
      writable: true,
      onData: vi.fn(),
      onResize: vi.fn(),
      onTitle: vi.fn(),
    });

    // Real fixture PTY bytes accepted by the real engine (no mock).
    adapter.write(new TextEncoder().encode("hello from ghostty\r\n"));

    // Real render signal: the engine parsed the bytes into its VT cell grid.
    expect(adapter.snapshotText()).toContain("hello from ghostty");

    adapter.resize(100, 30);
    adapter.focus();
    adapter.dispose();
    host.remove();
  });
});
