import { describe, expect, it, vi } from "vitest";
import {
  createNexusTerminalProvider,
  type NexusTerminalDeps,
} from "./terminalProvider";

describe("createNexusTerminalProvider", () => {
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

  it("rejects a non-agent endpoint loudly", async () => {
    const provider = createNexusTerminalProvider({
      backend: { invoke: vi.fn() },
      events: { on: vi.fn() },
    } as unknown as NexusTerminalDeps);
    await expect(
      provider.connect({ providerId: "x", endpointId: "" }),
    ).rejects.toThrow(/agent endpoint/);
  });
});
