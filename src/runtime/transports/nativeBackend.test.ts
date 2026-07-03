import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("tauri-plugin-pytauri-api", () => ({
  pyInvoke: vi.fn(),
}));

import { invokeBackendWithDevFallback } from "./nativeBackend";

type ElectronInvoke = NonNullable<Window["lensElectron"]>["invoke"];

type TestWindow = Omit<Partial<Window>, "lensElectron"> & {
  lensElectron?: Partial<NonNullable<Window["lensElectron"]>>;
};

function setWindow(value: TestWindow | undefined): void {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value,
    writable: true,
  });
}

describe("invokeBackendWithDevFallback", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (globalThis as any).window;
  });

  it("invokes the backend through the timeout wrapper before considering fallback", async () => {
    const fallback = vi.fn(async () => ({ source: "fallback" }));
    const invoke = vi.fn(async () => ({ source: "backend" }));
    setWindow({ lensElectron: { invoke: invoke as ElectronInvoke } });

    await expect(
      invokeBackendWithDevFallback({
        command: "profile.list",
        args: { limit: 10 },
        timeoutMs: 1000,
        label: "profile.list",
        fallback,
      }),
    ).resolves.toEqual({ source: "backend" });

    expect(invoke).toHaveBeenCalledWith("profile.list", { limit: 10 });
    expect(fallback).not.toHaveBeenCalled();
  });

  it("uses the fallback when no backend bridge exists", async () => {
    setWindow({});

    await expect(
      invokeBackendWithDevFallback({
        command: "profile.list",
        fallback: async () => ({ profiles: [] }),
        fallbackPolicy: "onlyWithoutBackend",
      }),
    ).resolves.toEqual({ profiles: [] });
  });

  it("rethrows backend errors when fallback is restricted to missing bridges", async () => {
    const backendError = new Error("backend failed");
    const fallback = vi.fn(async () => ({ profiles: [] }));
    setWindow({
      lensElectron: {
        invoke: vi.fn(async () => {
          throw backendError;
        }) as ElectronInvoke,
      },
    });

    await expect(
      invokeBackendWithDevFallback({
        command: "profile.list",
        fallback,
        fallbackPolicy: "onlyWithoutBackend",
      }),
    ).rejects.toBe(backendError);

    expect(fallback).not.toHaveBeenCalled();
  });

  it("can always fallback for dev-only endpoints when callers opt in", async () => {
    setWindow({
      lensElectron: {
        invoke: vi.fn(async () => {
          throw new Error("backend failed");
        }) as ElectronInvoke,
      },
    });

    await expect(
      invokeBackendWithDevFallback({
        command: "sessions.list_sessions",
        fallback: async () => ({ sessions: [] }),
        fallbackPolicy: "always",
      }),
    ).resolves.toEqual({ sessions: [] });
  });
});
