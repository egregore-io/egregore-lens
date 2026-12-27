import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createNexusTerminalProvider,
  readAttachedTerminalScreenSnapshot,
  type NexusTerminalDeps,
} from "./terminalProvider";

describe("createNexusTerminalProvider", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("attaches, decodes base64 output to bytes, and routes input/resize/detach", async () => {
    const invoke = vi.fn(async (verb: string) =>
      verb === "terminal_attach" ? { attachId: "a1" } : { ok: true },
    );
    let handler: ((e: unknown) => void) | null = null;
    const off = vi.fn();
    const events = {
      on: vi.fn((_s: "terminal", h: (e: unknown) => void) => {
        handler = h;
        return off;
      }),
    };
    const provider = createNexusTerminalProvider({
      backend: { invoke },
      events,
    } as NexusTerminalDeps);

    const conn = await provider.connect({
      providerId: "lens.plugins.nexus.terminal",
      endpointId: "agent:integrator",
    });
    expect(invoke).toHaveBeenCalledWith("terminal_attach", { name: "integrator" });
    expect(conn.replayStrategy).toBeUndefined();
    expect(events.on).toHaveBeenCalledWith("terminal", expect.any(Function));

    const outputs: Uint8Array[] = [];
    conn.onOutput((d) => outputs.push(d as Uint8Array));
    handler!({ attachId: "a1", seq: 1, kind: "output", chunk: "aGk=" }); // "hi"
    expect(Array.from(outputs[0]!)).toEqual([104, 105]);
    handler!({ attachId: "other", seq: 1, kind: "output", chunk: "eA==" }); // wrong id
    expect(outputs).toHaveLength(1);

    void conn.write("ls\n");
    expect(invoke).toHaveBeenCalledWith("terminal_input", {
      attachId: "a1",
      data: "bHMK",
    });
    await expect(conn.resize(80, 24)).resolves.toBeUndefined();
    expect(invoke).toHaveBeenCalledWith("terminal_resize", {
      attachId: "a1",
      cols: 80,
      rows: 24,
    });
    void conn.close();
    expect(off).toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("terminal_detach", { attachId: "a1" });
    await expect(conn.resize(90, 30)).rejects.toThrow(/closed/i);
  });

  it("propagates terminal_resize IPC rejection and rejects unacknowledged responses", async () => {
    let reply: () => Promise<unknown> = async () => Promise.reject(new Error("ipc boom"));
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "terminal_attach") return { attachId: "a-reject" };
      if (verb === "terminal_resize") return reply();
      return { ok: true };
    });
    const provider = createNexusTerminalProvider({
      backend: { invoke },
      events: { on: vi.fn(() => vi.fn()) },
    } as unknown as NexusTerminalDeps);

    const conn = await provider.connect({
      providerId: "lens.plugins.nexus.terminal",
      endpointId: "agent:integrator",
    });

    await expect(conn.resize(120, 32)).rejects.toThrow("ipc boom");

    reply = async () => ({ ok: false });
    await expect(conn.resize(120, 32)).rejects.toThrow(/not acknowledged/i);

    reply = async () => ({ ok: true });
    await expect(conn.resize(120, 32)).resolves.toBeUndefined();

    await conn.close();
  });

  it("sends only exact selectors for a lane endpoint, even after an agent rename", async () => {
    const invoke = vi.fn(async () => ({ attachId: "bound" }));
    const provider = createNexusTerminalProvider({ backend: { invoke }, events: { on: vi.fn() } } as unknown as NexusTerminalDeps);
    const connection = await provider.connect({
      providerId: "lens.plugins.nexus.terminal", endpointId: 'session:["http://gw","a_integrator","s_integrator"]', title: "old name",
    });
    expect(connection.replayStrategy).toBe("fresh-connection");
    expect(invoke).toHaveBeenCalledWith("terminal_attach", {
      expectedGatewayUrl: "http://gw", agentId: "a_integrator", sessionId: "s_integrator",
    });
    await expect(provider.connect({
      providerId: "lens.plugins.nexus.terminal", endpointId: 'session:["http://gw","a_integrator"]',
    })).rejects.toThrow();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("ignores a replaced terminal exit and clears the current snapshot on close after exit", async () => {
    const handlers: Array<(event: unknown) => void> = [];
    const invoke = vi.fn(async () => ({ attachId: String(handlers.length) }));
    const provider = createNexusTerminalProvider({
      backend: { invoke },
      events: { on: (_stream, receive) => { handlers.push(receive); return vi.fn(); } },
    } as NexusTerminalDeps);
    const endpoint = {
      providerId: "lens.plugins.nexus.terminal",
      endpointId: 'session:["http://127.0.0.1:8795","a_local","s_replaced","laptop"]',
    };
    const snapshot = () => readAttachedTerminalScreenSnapshot("s_replaced");
    const old = await provider.connect(endpoint);
    const current = await provider.connect(endpoint);
    handlers[0]!({ attachId: "1", seq: 1, kind: "exit" });
    await old.close();
    expect(snapshot()).toMatchObject({ attachId: "2", exited: false });
    handlers[1]!({ attachId: "2", seq: 1, kind: "exit" });
    expect(snapshot()).toMatchObject({ attachId: "2", exited: true });
    await current.close();
    await current.close();
    expect(snapshot()).toEqual({ attached: false });
    expect(invoke).not.toHaveBeenCalledWith("terminal_detach", expect.anything());
  });

  it("remote terminal exit is visible and stops accepting input for that attachment", async () => {
    let handler: ((e: unknown) => void) | undefined;
    const invoke = vi.fn(async (verb: string) =>
      verb === "terminal_attach" ? { attachId: "remote-terminal" } : { ok: true },
    );
    const off = vi.fn();
    const provider = createNexusTerminalProvider({
      backend: { invoke },
      events: { on: (_stream, receive) => { handler = receive; return off; } },
    } as NexusTerminalDeps);
    const conn = await provider.connect({
      providerId: "lens.plugins.nexus.terminal",
      endpointId: 'session:["http://127.0.0.1:8795","a_remote","s_remote","laptop"]',
    });
    try {
      const onExit = vi.fn();
      conn.onOutput(vi.fn());
      conn.onSize?.(vi.fn());
      conn.onExit?.(onExit);
      await conn.start?.();
      handler?.({ attachId: "another-terminal", seq: 1, kind: "exit" });
      expect(onExit).not.toHaveBeenCalled();
      handler?.({ attachId: "remote-terminal", seq: 1, kind: "exit" });
      await conn.write("operator input");
      expect.soft(onExit).toHaveBeenCalledTimes(1);
      expect.soft(invoke).not.toHaveBeenCalledWith("terminal_input", expect.anything());
    } finally {
      await conn.close();
    }
  });

  it("surfaces the daemon-declared pty size via onSize, buffered for late subscribers", async () => {
    const invoke = vi.fn(async (verb: string) =>
      verb === "terminal_attach" ? { attachId: "a1" } : { ok: true },
    );
    let handler: ((e: unknown) => void) | null = null;
    const events = {
      on: vi.fn((_s: "terminal", h: (e: unknown) => void) => {
        handler = h;
        return vi.fn();
      }),
    };
    const provider = createNexusTerminalProvider({
      backend: { invoke },
      events,
    } as NexusTerminalDeps);
    const conn = await provider.connect({
      providerId: "lens.plugins.nexus.terminal",
      endpointId: "agent:integrator",
    });

    const sizes: Array<{ cols: number; rows: number }> = [];
    conn.onSize?.((s) => sizes.push(s));
    handler!({ attachId: "a1", seq: 1, kind: "resize", cols: 123, rows: 41 });
    expect(sizes).toEqual([{ cols: 123, rows: 41 }]);
    // wrong attach id is ignored
    handler!({ attachId: "other", seq: 2, kind: "resize", cols: 9, rows: 9 });
    expect(sizes).toHaveLength(1);

    // a listener subscribing AFTER the frame still gets the declared size
    const late: Array<{ cols: number; rows: number }> = [];
    conn.onSize?.((s) => late.push(s));
    expect(late).toEqual([{ cols: 123, rows: 41 }]);
  });

  it("rejects a non-agent endpoint loudly", async () => {
    const provider = createNexusTerminalProvider({
      backend: { invoke: vi.fn() },
      events: { on: vi.fn() },
    } as unknown as NexusTerminalDeps);
    await expect(
      provider.connect({ providerId: "x", endpointId: "" }),
    ).rejects.toThrow(/agent endpoint/);
  });

  it("retries terminal_attach while the launch manifest appears", async () => {
    vi.useFakeTimers();
    const invoke = vi
      .fn()
      .mockRejectedValueOnce(new Error("integrator has no live terminal"))
      .mockRejectedValueOnce(new Error("integrator has no live terminal"))
      .mockResolvedValueOnce({ attachId: "a1" });
    const events = { on: vi.fn(() => vi.fn()) };
    const provider = createNexusTerminalProvider({
      backend: { invoke },
      events,
    } as NexusTerminalDeps);

    const connecting = provider.connect({
      providerId: "lens.plugins.nexus.terminal",
      endpointId: "integrator",
    });

    await vi.advanceTimersByTimeAsync(250);
    await vi.advanceTimersByTimeAsync(500);
    await expect(connecting).resolves.toBeTruthy();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke).toHaveBeenNthCalledWith(1, "terminal_attach", {
      name: "integrator",
    });
    expect(invoke).toHaveBeenNthCalledWith(3, "terminal_attach", {
      name: "integrator",
    });
  });
  it("arms exactly one reader after listeners, keeps size before snapshot, and ignores retired output", async () => {
    let handler: ((e: unknown) => void) | undefined;
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "terminal_attach") return { attachId: "initial" };
      if (verb === "terminal_start") {
        handler?.({attachId:"initial",seq:1,kind:"resize",cols:120,rows:38});
        handler?.({attachId:"other",seq:1,kind:"output",chunk:btoa("foreign")});
        handler?.({attachId:"initial",seq:2,kind:"output",chunk:btoa("CURRENT SCREEN")});
      }
      return {ok:true};
    });
    const connection = await createNexusTerminalProvider({backend:{invoke},events:{on:(_stream,fn)=>{handler=fn;return vi.fn();}}} as NexusTerminalDeps).connect({providerId:"lens.plugins.nexus.terminal",endpointId:"agent:fixture"});
    await expect(connection.start?.()).rejects.toThrow("listeners");
    expect(invoke).toHaveBeenCalledTimes(1);
    const seen: string[] = [];
    connection.onSize?.(size => seen.push(`size ${size.cols}x${size.rows}`));
    connection.onOutput(data => seen.push(new TextDecoder().decode(data as Uint8Array)));
    await Promise.all([connection.start?.(),connection.start?.()]);
    expect(seen).toEqual(["size 120x38","CURRENT SCREEN"]);
    expect(invoke.mock.calls.filter(([verb])=>verb==="terminal_start")).toHaveLength(1);
    expect(invoke.mock.calls.some(([verb])=>verb==="terminal_input"||verb==="terminal_resize")).toBe(false);
    await connection.close();
    handler?.({attachId:"initial",seq:3,kind:"output",chunk:btoa("retired")});
    expect(seen).toEqual(["size 120x38","CURRENT SCREEN"]);
    await expect(connection.start?.()).rejects.toThrow("closed");
  });

  it("retries transient daemon-restarting socket errors and times out hung terminal_attach", async () => {
    vi.useFakeTimers();
    const invoke = vi
      .fn()
      .mockRejectedValueOnce(new Error("planner's terminal socket is not accepting connections (daemon may be restarting)"))
      .mockResolvedValueOnce({ attachId: "a-recovered" });
    const provider = createNexusTerminalProvider({
      backend: { invoke },
      events: { on: vi.fn(() => vi.fn()) },
    } as NexusTerminalDeps);

    const connecting = provider.connect({
      providerId: "lens.plugins.nexus.terminal",
      endpointId: "agent:planner",
    });
    await vi.advanceTimersByTimeAsync(250);
    await expect(connecting).resolves.toBeTruthy();
    expect(invoke).toHaveBeenCalledTimes(2);

    const hungInvoke = vi.fn(() => new Promise<never>(() => undefined));
    const hungProvider = createNexusTerminalProvider({
      backend: { invoke: hungInvoke },
      events: { on: vi.fn(() => vi.fn()) },
    } as NexusTerminalDeps);
    const hungPromise = hungProvider.connect({
      providerId: "lens.plugins.nexus.terminal",
      endpointId: "agent:planner",
    });
    const assertion = expect(hungPromise).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(6_500);
    await assertion;
  });

  it("detaches a late-resolving terminal_attach after timeout without leaking", async () => {
    vi.useFakeTimers();
    let resolveLate!: (val: { attachId: string }) => void;
    const invoke = vi.fn((verb: string) => {
      if (verb === "terminal_attach") {
        return new Promise<{ attachId: string }>((resolve) => {
          resolveLate = resolve;
        });
      }
      return Promise.resolve({ ok: true });
    });
    const provider = createNexusTerminalProvider({
      backend: { invoke },
      events: { on: vi.fn(() => vi.fn()) },
    } as NexusTerminalDeps);

    const connecting = provider.connect({
      providerId: "lens.plugins.nexus.terminal",
      endpointId: "agent:planner",
    });
    const timedOut = expect(connecting).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(6_500);
    await timedOut;

    resolveLate({ attachId: "late-leaked-id" });
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledWith("terminal_detach", { attachId: "late-leaked-id" });
  });

  it("surfaces daemon error frames via onError", async () => {
    let handler: ((e: unknown) => void) | undefined;
    const invoke = vi.fn(async (verb: string) =>
      verb === "terminal_attach" ? { attachId: "a-err" } : { ok: true },
    );
    const provider = createNexusTerminalProvider({
      backend: { invoke },
      events: {
        on: (_stream: "terminal", fn: (e: unknown) => void) => {
          handler = fn;
          return vi.fn();
        },
      },
    } as NexusTerminalDeps);

    const conn = await provider.connect({
      providerId: "lens.plugins.nexus.terminal",
      endpointId: "agent:planner",
    });
    const errors: string[] = [];
    conn.onError?.((msg) => errors.push(msg));
    handler?.({ attachId: "a-err", seq: 1, kind: "error", message: "terminal backend timed out during attach" });
    expect(errors).toEqual(["terminal backend timed out during attach"]);
  });

  it("skips malformed base64 output and deliveryHold chunks without throwing", async () => {
    let handler: ((e: unknown) => void) | undefined;
    const invoke = vi.fn(async (verb: string) =>
      verb === "terminal_attach" ? { attachId: "a-bad-b64" } : { ok: true },
    );
    const provider = createNexusTerminalProvider({
      backend: { invoke },
      events: {
        on: (_stream: "terminal", fn: (e: unknown) => void) => {
          handler = fn;
          return vi.fn();
        },
      },
    } as NexusTerminalDeps);

    const conn = await provider.connect({
      providerId: "lens.plugins.nexus.terminal",
      endpointId: "agent:scout",
    });
    const outputs: Uint8Array[] = [];
    conn.onOutput((d) => outputs.push(d as Uint8Array));

    // Malformed deliveryHold-prefixed chunk and malformed general output chunk
    // must not throw DOMException inside the synchronous event listener.
    expect(() =>
      handler?.({ attachId: "a-bad-b64", seq: 1, kind: "output", chunk: "G10wO05l!!!" }),
    ).not.toThrow();
    expect(() =>
      handler?.({ attachId: "a-bad-b64", seq: 2, kind: "output", chunk: "not!valid*base64" }),
    ).not.toThrow();
    expect(() =>
      handler?.({ attachId: "a-bad-b64", seq: 3, kind: "output", chunk: "A" }),
    ).not.toThrow();
    expect(outputs).toHaveLength(0);

    // Subsequent valid chunk (including whitespace/unpadded) still decodes cleanly.
    handler?.({ attachId: "a-bad-b64", seq: 4, kind: "output", chunk: " aGk \n" });
    expect(outputs).toHaveLength(1);
    expect(Array.from(outputs[0]!)).toEqual([104, 105]);

    await conn.close();
  });

  it("coalesces bursts over 256 chunks without dropping any terminal output", async () => {
    vi.useFakeTimers();
    let handler: ((e: unknown) => void) | undefined;
    const invoke = vi.fn(async (verb: string) =>
      verb === "terminal_attach" ? { attachId: "a-burst" } : { ok: true },
    );
    const provider = createNexusTerminalProvider({
      backend: { invoke },
      events: {
        on: (_stream, receive) => {
          handler = receive;
          return vi.fn();
        },
      },
    } as NexusTerminalDeps);

    const conn = await provider.connect({
      providerId: "lens.plugins.nexus.terminal",
      endpointId: "agent:burst",
    });
    const received: string[] = [];
    const decoder = new TextDecoder();
    conn.onOutput((d) => received.push(decoder.decode(d as Uint8Array)));

    // Push a large initial chunk (>4096 base64 chars) so the queue enters async
    // rAF/timer drain mode, then flood 300 more chunks (>256 coalesce threshold).
    const firstPayload = "START-" + "A".repeat(4200) + "\n";
    handler?.({ attachId: "a-burst", seq: 1, kind: "output", chunk: btoa(firstPayload) });
    const expectedParts = [firstPayload];
    for (let i = 0; i < 300; i += 1) {
      const part = `chunk-${i};`;
      expectedParts.push(part);
      handler?.({ attachId: "a-burst", seq: i + 2, kind: "output", chunk: btoa(part) });
    }

    await vi.runAllTimersAsync();
    const combined = received.join("");
    expect(combined).toBe(expectedParts.join(""));
    expect(combined.startsWith("START-")).toBe(true);
    expect(combined.endsWith("chunk-299;")).toBe(true);

    await conn.close();
  });

  it("routes local agent terminals over bridgeLive when enabled and bridge advertises terminal capability, with zero Python backend calls", async () => {
    const storageMap = new Map<string, string>([["lens.bridge.agents", "1"]]);
    const mockStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
      removeItem: (k: string) => storageMap.delete(k),
    };
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: mockStorage,
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { ...(typeof prevWindow === "object" && prevWindow ? prevWindow : {}), localStorage: mockStorage },
    });
    try {
      const bridgeCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
      let onBridgeEv: ((ev: unknown) => void) | undefined;
      const fakeBridge = {
        isAvailable: () => true,
        hasCapability: (cap: string) => cap === "terminal" || cap === "operator_proof",
        async request(method: string, params: Record<string, unknown> = {}) {
          bridgeCalls.push({ method, params });
          if (method === "terminal.attach") {
            return { attachId: "bterm_1", sessionId: "s_hd", agentId: "a_hd", name: "claude-hd" };
          }
          if (method === "terminal.start") {
            onBridgeEv?.({
              type: "event",
              event: "terminal.event",
              data: { attachId: "bterm_1", seq: 1, kind: "resize", cols: 110, rows: 32 },
            });
            onBridgeEv?.({
              type: "event",
              event: "terminal.event",
              data: { attachId: "bterm_1", seq: 2, kind: "output", chunk: btoa("BRIDGE_PTY_READY") },
            });
            return { ok: true };
          }
          return { ok: true };
        },
        onBridgeEvent(fn: (ev: unknown) => void) {
          onBridgeEv = fn;
          return () => {
            if (onBridgeEv === fn) onBridgeEv = undefined;
          };
        },
      };
      const pythonInvoke = vi.fn(async () => {
        throw new Error("Python backend must not be called for local bridge terminal");
      });

      const provider = createNexusTerminalProvider({
        backend: { invoke: pythonInvoke },
        events: { on: vi.fn(() => vi.fn()) },
        bridgeLive: fakeBridge as unknown as NexusTerminalDeps["bridgeLive"],
      });

      const conn = await provider.connect({
        providerId: "lens.plugins.nexus.terminal",
        endpointId: `session:${JSON.stringify(["bridge://local", "a_hd", "s_hd"])}`,
      });
      const seen: string[] = [];
      conn.onSize?.((s) => seen.push(`size:${s.cols}x${s.rows}`));
      conn.onOutput((d) => seen.push(new TextDecoder().decode(d as Uint8Array)));
      await conn.start?.();
      conn.write("echo ok\r");
      await conn.resize?.(120, 40);
      await conn.close();

      expect(pythonInvoke).not.toHaveBeenCalled();
      expect(seen).toEqual(["size:110x32", "BRIDGE_PTY_READY"]);
      expect(bridgeCalls.map((c) => c.method)).toEqual([
        "terminal.attach",
        "terminal.start",
        "terminal.input",
        "terminal.resize",
        "terminal.detach",
      ]);
      expect(bridgeCalls[0]?.params).toEqual({ sessionId: "s_hd", agentId: "a_hd" });
      expect(bridgeCalls[2]?.params).toEqual({ attachId: "bterm_1", data: btoa("echo ok\r") });
      expect(bridgeCalls[3]?.params).toEqual({ attachId: "bterm_1", cols: 120, rows: 40 });

      // Remote linked-node terminals stay on the Gateway/backend path even with bridge enabled.
      const remoteInvoke = vi.fn(async (verb: string) =>
        verb === "terminal_attach" ? { attachId: "rem_1" } : { ok: true },
      );
      const remoteProvider = createNexusTerminalProvider({
        backend: { invoke: remoteInvoke as NexusTerminalDeps["backend"]["invoke"] },
        events: { on: vi.fn(() => vi.fn()) },
        bridgeLive: fakeBridge as unknown as NexusTerminalDeps["bridgeLive"],
      });
      const remoteConn = await remoteProvider.connect({
        providerId: "lens.plugins.nexus.terminal",
        endpointId: `session:${JSON.stringify(["https://gw.example", "a_rem", "s_rem", "peer-b"])}`,
      });
      expect(remoteInvoke).toHaveBeenCalledWith(
        "terminal_attach",
        expect.objectContaining({ node: "peer-b", agentId: "a_rem", sessionId: "s_rem" }),
      );
      await remoteConn.close();
    } finally {
      if (prevStorage !== undefined) {
        Object.defineProperty(globalThis, "localStorage", { configurable: true, value: prevStorage });
      } else {
        delete (globalThis as Record<string, unknown>).localStorage;
      }
      if (prevWindow !== undefined) {
        Object.defineProperty(globalThis, "window", { configurable: true, value: prevWindow });
      } else {
        delete (globalThis as Record<string, unknown>).window;
      }
    }
  });

});
