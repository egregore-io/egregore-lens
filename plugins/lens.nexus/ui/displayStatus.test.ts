import { afterEach, describe, expect, it, vi } from "vitest";
import { readDisplayStatus, resetDisplayStatusCacheForTest } from "./displayStatus";

afterEach(() => {
  resetDisplayStatusCacheForTest();
  vi.restoreAllMocks();
});

describe("readDisplayStatus", () => {
  it("shares one status read across panes mounting together", async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise((resolve) => { release = resolve; });
    const invoke = vi.fn(() => pending);
    const backend = { invoke } as never;
    const a = readDisplayStatus(backend);
    const b = readDisplayStatus(backend);
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledTimes(1);
    const status = { connected: true, writeAuthenticated: true };
    release(status);
    await expect(a).resolves.toEqual(status);
    await expect(b).resolves.toEqual(status);
  });

  it("holds an answer that found no Gateway instead of re-asking on every view", async () => {
    const invoke = vi.fn(async () => {
      throw new Error("no healthy nexus gateway — candidates tried: legacy: http://127.0.0.1:4551 (failed health)");
    });
    const backend = { invoke } as never;
    await expect(readDisplayStatus(backend)).resolves.toBeNull();
    await expect(readDisplayStatus(backend)).resolves.toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("also holds a disconnected Gateway status for a short while", async () => {
    const invoke = vi.fn(async () => ({
      connected: false,
      configured: true,
      error: "no healthy nexus gateway — candidates tried: legacy: http://127.0.0.1:4551 (failed health)",
    }));
    const backend = { invoke } as never;
    await readDisplayStatus(backend);
    await readDisplayStatus(backend);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
