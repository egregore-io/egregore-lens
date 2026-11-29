import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, installLensRuntime } from "@/runtime";
import { createPluginEvents } from "./pluginEvents";

const listen = vi.fn();

beforeEach(() => {
  listen.mockReset();
  installLensRuntime(
    createTestRuntime({
      events: {
        ...createTestRuntime().events,
        listen,
      },
    }),
  );
});

describe("createPluginEvents", () => {
  it("is undefined without a wired event capability", () => {
    expect(createPluginEvents(["storage"])).toBeUndefined();
  });

  it("on('terminal') listens to nexus:terminal and delivers the payload", async () => {
    const unlisten = vi.fn();
    listen.mockResolvedValue(unlisten);
    const events = createPluginEvents(["events:terminal"])!;
    expect(events).toBeDefined();

    const received: unknown[] = [];
    const off = events.on("terminal", (e) => received.push(e));

    expect(listen).toHaveBeenCalledWith(
      "nexus:terminal",
      expect.any(Function),
    );
    const eventCb = listen.mock.calls[0][1];
    eventCb({ attachId: "a1", seq: 1, kind: "output", chunk: "aGk=" });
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
    listen.mockImplementation(async (event, handler) => {
      handlers.set(event as string, handler as (e: unknown) => void);
      return () => {};
    });
    const events = createPluginEvents(["events:fleet"])!;
    const received: unknown[] = [];
    events.on("fleet", (e) => received.push(e));
    await Promise.resolve();
    handlers.get("nexus:fleet")?.({
      kind: "agent_lifecycle",
      lifecycle: "status",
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
    listen.mockImplementation(async (event, handler) => {
      handlers.set(event as string, handler as (e: unknown) => void);
      return () => {};
    });
    const events = createPluginEvents(["events:pact"])!;
    const received: unknown[] = [];
    events.on("pact", (e) => received.push(e));
    await Promise.resolve();
    handlers.get("nexus:pact")?.({ session: "cody" });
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
    listen.mockImplementation(async (event, handler) => {
      handlers.set(event as string, handler as (e: unknown) => void);
      return () => {};
    });
    const events = createPluginEvents(["events:session-stream"])!;
    const received: unknown[] = [];
    events.on("session-stream", (event) => received.push(event));
    await Promise.resolve();
    handlers.get("nexus:session-stream")?.({
      session: "osprey",
      op: "append_text",
      rowId: "m1",
      delta: "x",
    });
    expect(received).toEqual([
      { session: "osprey", op: "append_text", rowId: "m1", delta: "x" },
    ]);
  });
});

describe("runtime snapshot event readiness", () => {
  it("requires its own capability and exposes actual native registration completion", async () => {
    let registered!: (stop: () => void) => void;
    const stop = vi.fn();
    listen.mockImplementation(() => new Promise(resolve => { registered = resolve; }));
    expect(createPluginEvents(["events:fleet"])!.on.bind(null, "runtime-snapshot" as never, () => {})).toThrow();
    const events = createPluginEvents(["events:runtime-snapshot"]);
    expect(events).toBeDefined();
    const cancel = events!.on("runtime-snapshot" as never, () => {}) as (() => void) & { ready: Promise<void> };
    let ready = false;
    void cancel.ready.then(() => { ready = true; });
    await Promise.resolve();
    expect(ready).toBe(false);
    expect(listen).toHaveBeenCalledWith("lens:runtime-snapshot", expect.any(Function));
    cancel();
    registered(stop);
    await cancel.ready;
    expect(ready).toBe(true);
    expect(stop).toHaveBeenCalledOnce();
  });
});

describe("terminal approval request stream", () => {
  it("requires the dedicated capability and preserves native listener readiness", async () => {
    listen.mockResolvedValue(() => {});
    const sibling = createPluginEvents(["events:session-stream"])!;
    expect(() => sibling.on("hook-requests", vi.fn())).toThrow(/events:hook-requests/);
    const events = createPluginEvents(["events:hook-requests"]);
    expect(events).toBeDefined();
    const off = events!.on("hook-requests", vi.fn());
    await off.ready;
    expect(listen).toHaveBeenCalledWith("nexus:hook-requests", expect.any(Function));
    off();
  });
});
