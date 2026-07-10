import { describe, expect, it, vi } from "vitest";

const listen = vi.fn();

vi.mock("../transports/nativeEvents", () => ({
  nativeListen: (...args: unknown[]) => listen(...args),
}));

import {
  listenGlobalAguiChannel,
  listenSessionAguiChannel,
} from "./channels";

describe("AG-UI runtime channels", () => {
  it("subscribes to the global AG-UI channel", async () => {
    const unlisten = vi.fn();
    let nativeHandler: ((event: { payload: string }) => void) | undefined;
    const frameHandler = vi.fn();
    listen.mockImplementation(async (_channel: string, handler: typeof nativeHandler) => {
      nativeHandler = handler;
      return unlisten;
    });

    const dispose = await listenGlobalAguiChannel(frameHandler);
    nativeHandler?.({ payload: "data: {}\n\n" });

    expect(listen).toHaveBeenCalledWith("agui", expect.any(Function));
    expect(frameHandler).toHaveBeenCalledWith("data: {}\n\n");
    expect(dispose).toBe(unlisten);
  });

  it("subscribes to the per-session AG-UI channel", async () => {
    listen.mockResolvedValue(vi.fn());

    await listenSessionAguiChannel("session-1", vi.fn());

    expect(listen).toHaveBeenCalledWith("agui:session-1", expect.any(Function));
  });

  it("subscribes non-main agents to their per-agent AG-UI channel", async () => {
    listen.mockResolvedValue(vi.fn());

    await listenSessionAguiChannel("session-1", "sub-1234", vi.fn());

    expect(listen).toHaveBeenCalledWith(
      "agui:session-1:sub-1234",
      expect.any(Function),
    );
  });
});
