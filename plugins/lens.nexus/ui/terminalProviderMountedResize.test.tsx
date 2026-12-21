// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import { TerminalPane } from "@/ui/terminal/TerminalPane";
import {
  clearTerminalProvidersForTest,
  registerTerminalProvider,
} from "@/ui/terminal/provider/terminalProviderRegistry";
import { clearTerminalSessionsForTest } from "@/ui/terminal/terminalSessionRegistry";
import {
  createNexusTerminalProvider,
  type NexusTerminalDeps,
} from "./terminalProvider";

const adapterState = vi.hoisted(() => ({
  currentSize: undefined as [number, number] | undefined,
  gridAtWrite: [] as Array<{ text: string; size: [number, number] | undefined }>,
  fitOverride: null as ((size: { width: number; height: number }) => { cols: number; rows: number }) | null,
}));

vi.mock("@/ui/terminal/engine/wtermGhosttyAdapter", () => ({
  createWtermGhosttyAdapter: vi.fn(
    async (
      host: HTMLElement,
      options: { cols: number; rows: number },
    ) => {
      adapterState.currentSize = [options.cols, options.rows];
      return {
        write(data: string | Uint8Array) {
          const text =
            typeof data === "string" ? data : new TextDecoder().decode(data);
          adapterState.gridAtWrite.push({
            text,
            size: adapterState.currentSize ? [...adapterState.currentSize] : undefined,
          });
          host.append(document.createTextNode(text));
        },
        resize: vi.fn((cols: number, rows: number) => {
          adapterState.currentSize = [cols, rows];
        }),
        resizeToFit: vi.fn((size: { width: number; height: number }) => {
          if (adapterState.fitOverride) return adapterState.fitOverride(size);
          return {
            cols: Math.max(1, Math.floor(size.width / 8)),
            rows: Math.max(1, Math.floor(size.height / 16)),
          };
        }),
        focus: vi.fn(),
        dispose: vi.fn(),
        snapshotText: () => host.textContent ?? "",
      };
    },
  ),
}));

describe("mounted Nexus terminalProvider resize retry & size authority", () => {
  let hasFocusSpy: ReturnType<typeof vi.spyOn> | null = null;

  beforeEach(() => {
    clearTerminalSessionsForTest();
    clearTerminalProvidersForTest();
    adapterState.currentSize = undefined;
    adapterState.gridAtWrite = [];
    adapterState.fitOverride = () => ({ cols: 80, rows: 24 });
    hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });

  afterEach(() => {
    cleanup();
    clearTerminalSessionsForTest();
    clearTerminalProvidersForTest();
    hasFocusSpy?.mockRestore();
    hasFocusSpy = null;
    vi.unstubAllGlobals();
  });

  it("retries same dimensions after a rejected terminal_resize IPC and changes grid only on ordered onSize event", async () => {
    const observed: Array<{ callback: ResizeObserverCallback; target: Element | null }> = [];
    class TestResizeObserver {
      private entry: { callback: ResizeObserverCallback; target: Element | null };
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, target: null };
        observed.push(this.entry);
      }
      observe = vi.fn((target: Element) => {
        this.entry.target = target;
      });
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", TestResizeObserver);

    let emitEvent: ((event: unknown) => void) | null = null;
    const resizeCalls: Array<{ attachId: string; cols: number; rows: number }> = [];
    let rejectNextResize = false;

    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "terminal_attach") {
        return { attachId: "att-resize" };
      }
      if (verb === "terminal_start") {
        emitEvent?.({ attachId: "att-resize", seq: 1, kind: "resize", cols: 80, rows: 24 });
        emitEvent?.({
          attachId: "att-resize",
          seq: 2,
          kind: "output",
          chunk: btoa("INIT-80x24\r\n"),
        });
        return { ok: true };
      }
      if (verb === "terminal_resize") {
        resizeCalls.push({
          attachId: String(args?.attachId ?? ""),
          cols: Number(args?.cols ?? 0),
          rows: Number(args?.rows ?? 0),
        });
        if (rejectNextResize) {
          rejectNextResize = false;
          throw new Error("resize ipc rejected");
        }
        return { ok: true };
      }
      return { ok: true };
    });

    const provider = createNexusTerminalProvider({
      backend: { invoke },
      events: {
        on: (_stream: "terminal", handler: (event: unknown) => void) => {
          emitEvent = handler;
          return () => {
            emitEvent = null;
          };
        },
      },
    } as unknown as NexusTerminalDeps);

    const providerId = "lens.plugins.nexus.terminal";
    registerTerminalProvider(providerId, provider);

    const pane: WorkbenchPane = {
      id: "pane-resize",
      slot: "main",
      chrome: "main",
      kind: "terminal",
      title: "Agent terminal",
      active: true,
      terminalBinding: {
        endpoint: {
          providerId,
          endpointId: "agent:integrator",
          resizePty: true,
        },
      },
    };

    const view = render(<TerminalPane pane={pane} />);

    // Initial attach settles at daemon-declared 80x24.
    await waitFor(() => expect(adapterState.currentSize).toEqual([80, 24]));
    const slot = observed[0]!.target as HTMLElement;
    const host = slot.querySelector<HTMLElement>(".terminal-pane-host")!;

    // 1. Measure 120x32 while terminal_resize IPC rejects.
    adapterState.fitOverride = null;
    Object.defineProperty(slot, "clientWidth", { value: 960, configurable: true });
    Object.defineProperty(slot, "clientHeight", { value: 512, configurable: true });
    rejectNextResize = true;
    act(() => {
      host.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    await waitFor(() =>
      expect(resizeCalls.filter((c) => c.cols === 120 && c.rows === 32)).toHaveLength(1),
    );
    // Let the rejected resize promise settle so inFlightRequestedSizes drops 120x32.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // Grid stays at daemon's 80x24.
    expect(adapterState.currentSize).toEqual([80, 24]);

    // 2. Retry the EXACT SAME 120x32 dimensions — must NOT be suppressed as in-flight.
    act(() => {
      observed[0]!.callback([], new TestResizeObserver(() => undefined) as never);
    });
    await waitFor(
      () =>
        expect(resizeCalls.filter((c) => c.cols === 120 && c.rows === 32)).toHaveLength(2),
      { timeout: 2000 },
    );
    // Even after the retry IPC resolves { ok: true }, IPC dispatch is NOT size authority:
    // the grid stays at 80x24 and old-dimension output still parses at 80x24.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(adapterState.currentSize).toEqual([80, 24]);
    act(() => {
      emitEvent?.({
        attachId: "att-resize",
        seq: 3,
        kind: "output",
        chunk: btoa("PRE-ECHO-80x24\r\n"),
      });
    });
    expect(adapterState.gridAtWrite.at(-1)).toEqual({
      text: "PRE-ECHO-80x24\r\n",
      size: [80, 24],
    });

    // 3. Only the ordered daemon resize event transitions the grid to 120x32 (and keeps active).
    act(() => {
      emitEvent?.({ attachId: "att-resize", seq: 4, kind: "resize", cols: 120, rows: 32 });
    });
    expect(adapterState.currentSize).toEqual([120, 32]);
    expect(host.dataset.viewerState).toBe("active");

    view.unmount();
  });
});
