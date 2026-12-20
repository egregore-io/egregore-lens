import { describe, expect, it, vi } from "vitest";

const listen = vi.fn();
const send = vi.fn();

vi.mock("./transports/nativeEvents", () => ({
  nativeListen: (...args: unknown[]) => listen(...args),
}));

vi.mock("./transports/nativeBackend", () => ({
  invokeBackend: (...args: unknown[]) => send(...args),
}));

import { openRuntimeBusChannel } from "./busChannel";
import type { RuntimeBusFrame } from "./types/bus";

describe("runtime bus channel", () => {
  it("owns native listen and the bus subscribe/unsubscribe commands", async () => {
    const unlisten = vi.fn();
    let nativeHandler: ((event: { payload: RuntimeBusFrame }) => void) | undefined;
    const frameHandler = vi.fn();
    listen.mockImplementation(async (_channel: string, handler: typeof nativeHandler) => {
      nativeHandler = handler;
      return unlisten;
    });
    send.mockResolvedValue({ ok: true });

    const subscription = await openRuntimeBusChannel(frameHandler, {
      createChannelId: () => "c-test",
    });
    await Promise.resolve();

    expect(listen).toHaveBeenCalledWith("bus:c-test", expect.any(Function));
    expect(send).toHaveBeenCalledWith("bus.subscribe", { channel_id: "c-test" });

    nativeHandler?.({ payload: { kind: "session.changed", payload: { id: "s1" } } });
    expect(frameHandler).toHaveBeenCalledWith({
      kind: "session.changed",
      payload: { id: "s1" },
    });

    subscription.close();
    await Promise.resolve();

    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("bus.unsubscribe", { channel_id: "c-test" });
  });

  it("does not forward malformed frames", async () => {
    let nativeHandler: ((event: { payload: unknown }) => void) | undefined;
    const frameHandler = vi.fn();
    listen.mockImplementation(async (_channel: string, handler: typeof nativeHandler) => {
      nativeHandler = handler;
      return vi.fn();
    });

    await openRuntimeBusChannel(frameHandler, { createChannelId: () => "c-test" });
    nativeHandler?.({ payload: { payload: "missing kind" } });

    expect(frameHandler).not.toHaveBeenCalled();
  });

  it("resubscribes open bus channels on lens:bridge-restarted and skips closed channels", async () => {
    listen.mockResolvedValue(vi.fn());
    send.mockReset();
    send.mockResolvedValue({ ok: true });

    let onRestart: ((payload: { epoch: number }) => void) | undefined;
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      lensElectron: {
        onBridgeRestarted: (cb: (payload: { epoch: number }) => void) => {
          onRestart = cb;
          return () => { onRestart = undefined; };
        },
      },
    };
    try {
      const openSub = await openRuntimeBusChannel(vi.fn(), { createChannelId: () => "c-open" });
      const closedSub = await openRuntimeBusChannel(vi.fn(), { createChannelId: () => "c-closed" });
      closedSub.close();
      await Promise.resolve();
      send.mockClear();

      onRestart?.({ epoch: 1 });
      await Promise.resolve();

      expect(send).toHaveBeenCalledWith("bus.subscribe", { channel_id: "c-open" });
      expect(send).not.toHaveBeenCalledWith("bus.subscribe", { channel_id: "c-closed" });
      openSub.close();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});
