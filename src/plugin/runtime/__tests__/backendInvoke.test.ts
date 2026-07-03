import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginManifest } from "@lens/plugin";

vi.mock("@/runtime/transports/nativeBackend", () => ({
  invokeBackend: vi.fn(),
}));

import { invokeBackend } from "@/runtime/transports/nativeBackend";
import { createPluginBackendInvoke } from "../backendInvoke";

const nexusManifest: PluginManifest = {
  id: "lens.nexus",
  name: "Nexus",
  version: "0.1.0",
  contributes: {},
  capabilities: [],
};

describe("plugin backend invoke ctx", () => {
  const fail = vi.fn();

  beforeEach(() => {
    fail.mockReset();
    vi.mocked(invokeBackend).mockReset();
  });

  it("auto-prefixes a bare backend verb with the plugin namespace", async () => {
    vi.mocked(invokeBackend).mockResolvedValueOnce([{ id: "thread-1" }]);

    const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });

    await expect(backend.invoke("threads", { limit: 10 })).resolves.toEqual([
      { id: "thread-1" },
    ]);
    expect(invokeBackend).toHaveBeenCalledTimes(1);
    expect(invokeBackend).toHaveBeenCalledWith("nexus.threads", { limit: 10 });
    expect(fail).not.toHaveBeenCalled();
  });

  it("rejects a foreign namespace before transport", async () => {
    const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });

    await expect(
      backend.invoke("sessions.list_sessions", {}),
    ).rejects.toThrow(/bare backend method name/);

    expect(invokeBackend).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledTimes(1);
    expect(fail.mock.calls[0]?.[0]).toBe("backend.invoke");
  });

  it("rejects a dotted own wire before transport", async () => {
    const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });

    await expect(backend.invoke("nexus.threads", {})).rejects.toThrow(
      /bare backend method name/,
    );

    expect(invokeBackend).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledTimes(1);
    expect(fail.mock.calls[0]?.[0]).toBe("backend.invoke");
  });

  it("surfaces backend rejections loudly and rethrows the original error", async () => {
    const error = new Error("nexus.threads: gateway unavailable");
    vi.mocked(invokeBackend).mockRejectedValueOnce(error);

    const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });

    await expect(backend.invoke("threads", { limit: 1 })).rejects.toBe(error);
    expect(invokeBackend).toHaveBeenCalledWith("nexus.threads", { limit: 1 });
    expect(fail).toHaveBeenCalledTimes(1);
    expect(fail).toHaveBeenCalledWith("backend.threads", error);
  });

  it("normalizes omitted args to an empty object", async () => {
    vi.mocked(invokeBackend).mockResolvedValueOnce({ ok: true });

    const backend = createPluginBackendInvoke({ manifest: nexusManifest, fail });

    await expect(backend.invoke("status")).resolves.toEqual({ ok: true });
    expect(invokeBackend).toHaveBeenCalledWith("nexus.status", {});
  });
});
