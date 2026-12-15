import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("tauri-plugin-pytauri-api", () => ({
  pyInvoke: vi.fn(),
}));

import {
  BackendTimeoutError,
  invokeBackend,
  invokeBackendWithDevFallback,
  isBackendTimeoutError,
  isDevFallbackRuntime,
  withTimeout,
} from "./nativeBackend";
import { devJsonFallback } from "./devFallback";
import { listProjects, listSessions } from "../implementations/tauriDomains";
import { listSessionToolTimelineEvents } from "../implementations/tauriCommands";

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

  it("never calls dev fallback in installed builds even with fallbackPolicy always or missing bridge", async () => {
    const fallback = vi.fn(async () => ({ projects: [] }));
    const timeoutErr = new BackendTimeoutError("projects.list_projects", 3000);
    setWindow({
      lensElectron: {
        invoke: vi.fn(async () => {
          throw timeoutErr;
        }) as ElectronInvoke,
      },
    });

    await expect(
      invokeBackendWithDevFallback({
        command: "projects.list_projects",
        fallback,
        fallbackPolicy: "always",
        isDevRuntime: () => false,
      }),
    ).rejects.toBe(timeoutErr);
    expect(fallback).not.toHaveBeenCalled();

    // Even without a bridge in an installed build, never hit Vite dev endpoints.
    setWindow({});
    await expect(
      invokeBackendWithDevFallback({
        command: "projects.list_projects",
        fallback,
        fallbackPolicy: "onlyWithoutBackend",
        isDevRuntime: () => false,
      }),
    ).rejects.toThrow("The app backend is unavailable right now.");
    expect(fallback).not.toHaveBeenCalled();
  });

  it("rejects devJsonFallback without fetching when not in a dev runtime", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(
      devJsonFallback("/__lens/projects", undefined, { DEV: false }),
    ).rejects.toThrow("not available in installed builds");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("disables dev fallback on file:// protocol and recognizes BackendTimeoutError", async () => {
    expect(isDevFallbackRuntime({ DEV: false })).toBe(false);
    setWindow({ location: { protocol: "file:" } as Location });
    expect(isDevFallbackRuntime({ DEV: true })).toBe(false);
    setWindow({ location: { protocol: "http:" } as Location });
    expect(isDevFallbackRuntime({ DEV: true })).toBe(true);

    vi.useFakeTimers();
    try {
      const pending = withTimeout(new Promise<never>(() => undefined), 50, "projects.list_projects");
      const caught = pending.catch((err) => err);
      await vi.advanceTimersByTimeAsync(50);
      const err = await caught;
      expect(err).toBeInstanceOf(BackendTimeoutError);
      expect(isBackendTimeoutError(err)).toBe(true);
      expect(isBackendTimeoutError({ code: "BACKEND_TIMEOUT" })).toBe(true);
      expect(isBackendTimeoutError(new Error("Python bridge stopped"))).toBe(false);
      // Arbitrary backend errors whose message happens to mention a timeout must
      // NOT be misclassified as a transport-owned bridge timeout.
      expect(
        isBackendTimeoutError(new Error("downstream provider timed out after 500ms")),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never falls back to /__lens/* on timeout for listProjects, listSessions, or tool timeline when a desktop bridge exists", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    setWindow({
      lensElectron: {
        invoke: vi.fn(() => new Promise<never>(() => undefined)) as ElectronInvoke,
      },
    });
    try {
      const projectsPromise = listProjects().catch((err) => err);
      const sessionsPromise = listSessions().catch((err) => err);
      const timelinePromise = listSessionToolTimelineEvents("s1").catch((err) => err);

      await vi.advanceTimersByTimeAsync(10100);

      const [projectsErr, sessionsErr, timelineErr] = await Promise.all([
        projectsPromise,
        sessionsPromise,
        timelinePromise,
      ]);
      expect(isBackendTimeoutError(projectsErr)).toBe(true);
      expect(isBackendTimeoutError(sessionsErr)).toBe(true);
      expect(isBackendTimeoutError(timelineErr)).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("unwraps plain-data invokeEnvelope results and reconstructs BackendTimeoutError inside the renderer world", async () => {
    const invokeEnvelope = vi
      .fn()
      .mockResolvedValueOnce({
        __lensInvokeResult: true as const,
        value: { projects: [{ id: "p1", name: "Alpha" }] },
      })
      .mockResolvedValueOnce({
        __lensInvokeResult: false as const,
        code: "BACKEND_TIMEOUT" as const,
        label: "projects.list_projects",
        timeoutMs: 800,
        message: "projects.list_projects timed out after 800ms",
      })
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'lens:invoke': Error: downstream provider timed out after 500ms",
        ),
      );

    setWindow({
      lensElectron: {
        invoke: vi.fn() as ElectronInvoke,
        invokeEnvelope,
      },
    });

    // 1. Normal success unwraps value.
    await expect(
      invokeBackend("projects.list_projects", {}),
    ).resolves.toEqual({ projects: [{ id: "p1", name: "Alpha" }] });

    // 2. Host timeout envelope reconstructs a typed BackendTimeoutError inside renderer.
    const hostTimeoutErr = await invokeBackend("projects.list_projects", {}).catch(
      (err) => err,
    );
    expect(hostTimeoutErr).toBeInstanceOf(BackendTimeoutError);
    if (!(hostTimeoutErr instanceof BackendTimeoutError)) {
      throw new Error("Expected BackendTimeoutError");
    }
    expect(hostTimeoutErr.code).toBe("BACKEND_TIMEOUT");
    expect(hostTimeoutErr.label).toBe("projects.list_projects");
    expect(hostTimeoutErr.timeoutMs).toBe(800);
    expect(isBackendTimeoutError(hostTimeoutErr)).toBe(true);

    // 3. Ordinary IPC error (even with timeout wording) is NOT classified as a bridge timeout.
    const ordinaryErr = await invokeBackend("projects.list_projects", {}).catch(
      (err) => err,
    );
    expect(ordinaryErr).toBeInstanceOf(Error);
    expect(isBackendTimeoutError(ordinaryErr)).toBe(false);
  });
});
