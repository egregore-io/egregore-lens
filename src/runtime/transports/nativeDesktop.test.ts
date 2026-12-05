import { afterEach, describe, expect, it, vi } from "vitest";
import { pickFilePath } from "./nativeDesktop";

describe("desktop file chooser", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns the exact selected path without trimming or rewriting it", async () => {
    const path = "/workspace/file name.txt ";
    const pick = vi.fn(async () => path);
    vi.stubGlobal("window", { lensElectron: { pickFilePath: pick } });
    await expect(pickFilePath()).resolves.toBe(path);
    expect(pick).toHaveBeenCalledOnce();
    expect(pick).toHaveBeenCalledWith();
  });

  it("distinguishes cancel from an unsupported or unavailable chooser", async () => {
    vi.stubGlobal("window", { lensElectron: {} });
    await expect(pickFilePath()).resolves.toBeUndefined();
    vi.stubGlobal("window", { lensElectron: { pickFilePath: async () => null } });
    await expect(pickFilePath()).resolves.toBeNull();
    vi.stubGlobal("window", { lensElectron: { pickFilePath: async () => { throw new Error("unavailable"); } } });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(pickFilePath()).resolves.toBeUndefined();
  });
});
