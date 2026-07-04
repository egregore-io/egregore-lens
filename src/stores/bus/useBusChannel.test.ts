// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { RuntimeBusFrame } from "@/runtime/types/bus";

const openChannel = vi.fn();
const dispatch = vi.fn();

vi.mock("@/runtime/busChannel", () => ({
  openRuntimeBusChannel: (
    handler: (frame: RuntimeBusFrame) => void,
    options?: { signal?: AbortSignal },
  ) => openChannel(handler, options),
}));

vi.mock("./busRouter", () => ({
  dispatchBusFact: (...args: unknown[]) => dispatch(...args),
}));

import { useBusChannel } from "./useBusChannel";

describe("useBusChannel", () => {
  beforeEach(() => {
    dispatch.mockReset();
    openChannel.mockReset();
  });

  it("opens a runtime bus channel and closes it on unmount", async () => {
    const close = vi.fn();
    openChannel.mockResolvedValue({ channelId: "c-test", channelName: "bus:c-test", close });

    const { unmount } = renderHook(() => useBusChannel());
    await Promise.resolve();
    await Promise.resolve();

    expect(openChannel).toHaveBeenCalledWith(expect.any(Function), {
      signal: expect.any(AbortSignal),
    });

    unmount();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("routes valid runtime bus frames into the bus router", async () => {
    let handler: ((frame: RuntimeBusFrame) => void) | undefined;
    openChannel.mockImplementation(async (nextHandler: typeof handler) => {
      handler = nextHandler;
      return { channelId: "c-test", channelName: "bus:c-test", close: vi.fn() };
    });

    renderHook(() => useBusChannel());
    await Promise.resolve();
    await Promise.resolve();

    handler?.({ kind: "sessions_changed", payload: { id: "s1" } });

    expect(dispatch).toHaveBeenCalledWith("sessions_changed", { id: "s1" });
  });

  it("does not reach native transport modules directly", () => {
    const source = readFileSync(
      join(process.cwd(), "src/stores/bus/useBusChannel.ts"),
      "utf8",
    );

    expect(source).toContain("@/runtime/busChannel");
    expect(source).not.toMatch(/@\/runtime\/transports\/native(?:Backend|Events)/);
  });
});
