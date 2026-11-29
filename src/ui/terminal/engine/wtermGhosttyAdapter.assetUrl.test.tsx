// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
}));

vi.mock("@wterm/ghostty", () => ({
  GhosttyCore: {
    load: mocks.load,
  },
}));

vi.mock("@wterm/dom", () => ({
  WTerm: class FakeWTerm {
    readonly debug = undefined;

    constructor() {}

    async init(): Promise<void> {}
    write(): void {}
    resize(): void {}
    focus(): void {}
    destroy(): void {}
    _doRender(): void {}
    _setupRenderer(): void {}
  },
}));

import { createWtermGhosttyAdapter } from "./wtermGhosttyAdapter";

describe("wtermGhosttyAdapter asset URL", () => {
  beforeEach(() => {
    mocks.load.mockReset();
    mocks.load.mockResolvedValue({});
  });

  it("passes an explicit Vite-managed Ghostty WASM asset URL to the loader", async () => {
    const host = document.createElement("div");

    await createWtermGhosttyAdapter(host, {
      cols: 80,
      rows: 24,
      writable: false,
      onData: vi.fn(),
      onResize: vi.fn(),
      onTitle: vi.fn(),
    });

    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(mocks.load).toHaveBeenCalledWith({
      wasmPath: expect.stringContaining("ghostty-vt.wasm"),
    });
  });
});
