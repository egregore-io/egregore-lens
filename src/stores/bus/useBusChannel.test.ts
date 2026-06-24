// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook } from "@testing-library/react";

const listen = vi.fn();
const invoke = vi.fn();
vi.mock("@/runtime/transports/nativeEvents", () => ({
  nativeListen: (...a: unknown[]) => listen(...a),
}));
vi.mock("@/runtime/transports/nativeBackend", () => ({
  invokeBackend: (...a: unknown[]) => invoke(...a),
}));

import { useBusChannel } from "./useBusChannel";

describe("useBusChannel", () => {
  beforeEach(() => {
    listen.mockReset().mockResolvedValue(() => {});
    invoke.mockReset().mockResolvedValue({ ok: true });
  });

  it("opens a bus:<id> channel and subscribes on mount, unsubscribes on unmount", async () => {
    const { unmount } = renderHook(() => useBusChannel());
    await Promise.resolve();
    await Promise.resolve();
    const channel = listen.mock.calls[0][0] as string;
    expect(channel).toMatch(/^bus:/);
    expect(invoke).toHaveBeenCalledWith("bus.subscribe", { channel_id: channel.slice("bus:".length) });
    unmount();
    expect(invoke).toHaveBeenCalledWith("bus.unsubscribe", { channel_id: channel.slice("bus:".length) });
  });
});
