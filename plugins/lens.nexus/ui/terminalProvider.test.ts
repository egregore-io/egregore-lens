import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createNexusTerminalProvider,
  type NexusTerminalDeps,
} from "./terminalProvider";

describe("createNexusTerminalProvider", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("attaches, decodes base64 output to bytes, and routes input/resize/detach", async () => {
    const invoke = vi.fn(async (verb: string) =>
      verb === "terminal_attach" ? { attachId: "a1" } : {},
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
      endpointId: "agent:harbor",
    });
    expect(invoke).toHaveBeenCalledWith("terminal_attach", { name: "harbor" });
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
    void conn.resize(80, 24);
    expect(invoke).toHaveBeenCalledWith("terminal_resize", {
      attachId: "a1",
      cols: 80,
      rows: 24,
    });
    void conn.close();
    expect(off).toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("terminal_detach", { attachId: "a1" });
  });

  it("sends only exact selectors for a lane endpoint, even after an agent rename", async () => {
    const invoke = vi.fn(async () => ({ attachId: "bound" }));
    const provider = createNexusTerminalProvider({ backend: { invoke }, events: { on: vi.fn() } } as unknown as NexusTerminalDeps);
    const connection = await provider.connect({
      providerId: "lens.plugins.nexus.terminal", endpointId: 'session:["http://gw","a_harbor","s_harbor"]', title: "old name",
    });
    expect(connection.replayStrategy).toBe("fresh-connection");
    expect(invoke).toHaveBeenCalledWith("terminal_attach", {
      expectedGatewayUrl: "http://gw", agentId: "a_harbor", sessionId: "s_harbor",
    });
    await expect(provider.connect({
      providerId: "lens.plugins.nexus.terminal", endpointId: 'session:["http://gw","a_harbor"]',
    })).rejects.toThrow();
    expect(invoke).toHaveBeenCalledTimes(1);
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
      verb === "terminal_attach" ? { attachId: "a1" } : {},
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
      endpointId: "agent:harbor",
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
      .mockRejectedValueOnce(new Error("harbor has no live terminal"))
      .mockRejectedValueOnce(new Error("harbor has no live terminal"))
      .mockResolvedValueOnce({ attachId: "a1" });
    const events = { on: vi.fn(() => vi.fn()) };
    const provider = createNexusTerminalProvider({
      backend: { invoke },
      events,
    } as NexusTerminalDeps);

    const connecting = provider.connect({
      providerId: "lens.plugins.nexus.terminal",
      endpointId: "harbor",
    });

    await vi.advanceTimersByTimeAsync(250);
    await vi.advanceTimersByTimeAsync(500);
    await expect(connecting).resolves.toBeTruthy();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke).toHaveBeenNthCalledWith(1, "terminal_attach", {
      name: "harbor",
    });
    expect(invoke).toHaveBeenNthCalledWith(3, "terminal_attach", {
      name: "harbor",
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

});
