import { describe, expect, it, vi } from "vitest";

vi.mock("@/runtime/transports/nativeEvents", () => ({
  nativeListen: vi.fn(),
}));

import { nativeListen } from "@/runtime/transports/nativeEvents";
import { createPluginEvents } from "./pluginEvents";

describe("createPluginEvents", () => {
  it("is undefined without a wired event capability", () => {
    expect(createPluginEvents(["storage"])).toBeUndefined();
  });

  it("on('terminal') listens to nexus:terminal and delivers the payload", async () => {
    const unlisten = vi.fn();
    (nativeListen as ReturnType<typeof vi.fn>).mockResolvedValue(unlisten);
    const events = createPluginEvents(["events:terminal"])!;
    expect(events).toBeDefined();

    const received: unknown[] = [];
    const off = events.on("terminal", (e) => received.push(e));

    expect(nativeListen).toHaveBeenCalledWith(
      "nexus:terminal",
      expect.any(Function),
    );
    const nativeCb = (nativeListen as ReturnType<typeof vi.fn>).mock.calls[0][1];
    nativeCb({ payload: { attachId: "a1", seq: 1, kind: "output", chunk: "aGk=" } });
    expect(received).toEqual([
      { attachId: "a1", seq: 1, kind: "output", chunk: "aGk=" },
    ]);

    await Promise.resolve();
    off();
    expect(unlisten).toHaveBeenCalled();
  });

  it("fails loud for an unwired stream", () => {
    const events = createPluginEvents(["events:terminal"])!;
    expect(() => events.on("session", () => {})).toThrow(/not available/);
  });
});

describe("createPluginEvents fleet stream", () => {
  it("on('fleet') listens to nexus:fleet and delivers the payload", async () => {
    const handlers = new Map<string, (e: unknown) => void>();
    vi.mocked(nativeListen).mockImplementation(async (event, handler) => {
      handlers.set(event as string, handler as (e: unknown) => void);
      return () => {};
    });
    const events = createPluginEvents(["events:fleet"])!;
    const received: unknown[] = [];
    events.on("fleet", (e) => received.push(e));
    await Promise.resolve();
    handlers.get("nexus:fleet")?.({
      payload: { kind: "agent_lifecycle", lifecycle: "status" },
    });
    expect(received).toEqual([{ kind: "agent_lifecycle", lifecycle: "status" }]);
  });

  it("gates fleet behind its own capability", () => {
    const events = createPluginEvents(["events:terminal"])!;
    expect(() => events.on("fleet", () => {})).toThrow(/events:fleet/);
  });
});

describe("createPluginEvents pact stream", () => {
  it("on('pact') listens to nexus:pact and delivers the commit payload", async () => {
    const handlers = new Map<string, (e: unknown) => void>();
    vi.mocked(nativeListen).mockImplementation(async (event, handler) => {
      handlers.set(event as string, handler as (e: unknown) => void);
      return () => {};
    });
    const events = createPluginEvents(["events:pact"])!;
    const received: unknown[] = [];
    events.on("pact", (e) => received.push(e));
    await Promise.resolve();
    handlers.get("nexus:pact")?.({ payload: { session: "cody" } });
    expect(received).toEqual([{ session: "cody" }]);
  });

  it("gates pact behind its own capability", () => {
    const events = createPluginEvents(["events:fleet"])!;
    expect(() => events.on("pact", () => {})).toThrow(/events:pact/);
  });
});

describe("createPluginEvents session stream", () => {
  it("maps the declared stream to the bounded Nexus live event", async () => {
    const handlers = new Map<string, (e: unknown) => void>();
    vi.mocked(nativeListen).mockImplementation(async (event, handler) => {
      handlers.set(event as string, handler as (e: unknown) => void);
      return () => {};
    });
    const events = createPluginEvents(["events:session-stream"])!;
    const received: unknown[] = [];
    events.on("session-stream", (event) => received.push(event));
    await Promise.resolve();
    handlers.get("nexus:session-stream")?.({
      payload: { session: "osprey", op: "append_text", rowId: "m1", delta: "x" },
    });
    expect(received).toEqual([
      { session: "osprey", op: "append_text", rowId: "m1", delta: "x" },
    ]);
  });
});
