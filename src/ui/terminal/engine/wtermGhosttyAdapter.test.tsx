// @vitest-environment jsdom
import { fireEvent, render, waitFor } from "@testing-library/react";
import type { LayoutPort } from "@/ports";
import { createDefaultLayout, createIdFactory, openSurface, type WorkbenchPane } from "@/ui/workbench/protocol";
import { useSurfaceFrameHotkeys } from "@/ui/workbench/frame/useSurfaceFrameHotkeys";
import { useCommandPaletteHotkey } from "@/ui/workbench/chrome/useCommandPaletteHotkey";
import { __resetOverlaysForTest, isOverlayKindOpen } from "@/stores/workbench/overlays/overlayStore";
import { registerOverlay } from "@/ui/workbench/overlays/overlayRegistry";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { TerminalPane } from "../TerminalPane";
import { clearTerminalSessionsForTest } from "../terminalSessionRegistry";
import { clearTerminalProvidersForTest, registerTerminalProvider } from "../provider/terminalProviderRegistry";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createWtermGhosttyAdapter,
  resetGhosttyCoreForTest,
} from "./wtermGhosttyAdapter";

// Vite normalizes the asset's ?url import to ?import&url. Give the fetch shim
// a stable URL when node_modules resolves outside a linked worktree.
vi.mock("../../../../node_modules/@wterm/ghostty/wasm/ghostty-vt.wasm?import&url", () => ({
  default: "/ghostty-vt.wasm",
}));

beforeAll(() => {
  // Ghostty loads its VT WASM via fetch(). In Electron/Vite that resolves to a browser-served
  // asset URL; in the headless test runtime it can be a file:// URL or a Vite asset URL. Serve
  // the REAL committed wasm from disk for those runtime-only URLs. The WASM binary and the VT
  // parse are unmodified; this adapts byte delivery, it does not mock the engine.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : String((input as { url?: string })?.url ?? input);
    if (url.split("?")[0].endsWith(".wasm")) {
      // Serve the REAL committed wasm regardless of how the adapter's explicit
      // `?url` wasmPath resolves in this runtime (file://, /@fs/abs, or a bare
      // asset path). The bytes + VT parse are unmodified; this only adapts byte
      // delivery for the headless runtime; it does not mock the engine.
      const wasmOnDisk = path.join(
        process.cwd(),
        "node_modules/@wterm/ghostty/wasm/ghostty-vt.wasm",
      );
      const bytes = await readFile(wasmOnDisk);
      return new Response(bytes, {
        headers: { "content-type": "application/wasm" },
      });
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;

  // jsdom performs no layout, so measured boxes are 0. Give any measured element a nonzero
  // box so WTerm.init can construct its DOM grid. The parsed VT grid asserted below comes from
  // the engine core (via the debug adapter), not from these pixel measurements.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 640,
    height: 320,
    top: 0,
    left: 0,
    right: 640,
    bottom: 320,
    x: 0,
    y: 0,
    toJSON() {},
  } as DOMRect);
});

describe("wtermGhosttyAdapter", () => {
  afterEach(() => {
    resetGhosttyCoreForTest();
  });

  it("loads real Ghostty VT WASM in the test runtime and parses PTY bytes into the grid", async () => {
    const host = document.createElement("div");
    host.style.width = "640px";
    host.style.height = "320px";
    document.body.appendChild(host);

    // GhosttyCore.load() + WTerm.init() both succeed inside createWtermGhosttyAdapter.
    const adapter = await createWtermGhosttyAdapter(host, {
      cols: 80,
      rows: 24,
      writable: true,
      onData: vi.fn(),
      onResize: vi.fn(),
      onTitle: vi.fn(),
    });

    // Real fixture PTY bytes accepted by the real engine (no mock).
    adapter.write(new TextEncoder().encode("hello from ghostty\r\n"));

    // Real render signal: the engine parsed the bytes into its VT cell grid.
    expect(adapter.snapshotText()).toContain("hello from ghostty");

    adapter.resize(100, 30);
    adapter.focus();
    adapter.dispose();
    host.remove();
  });

  it("measureFit computes cols and rows without mutating VT dimensions", async () => {
    const host = document.createElement("div");
    host.style.width = "640px";
    host.style.height = "320px";
    document.body.appendChild(host);

    const onResize = vi.fn();
    const adapter = await createWtermGhosttyAdapter(host, {
      cols: 80,
      rows: 24,
      autoResize: false,
      writable: true,
      onData: vi.fn(),
      onResize,
      onTitle: vi.fn(),
    });

    const fit = adapter.measureFit?.({ width: 1280, height: 640 });
    expect(fit).toEqual({ cols: 2, rows: 2 });
    expect(onResize).not.toHaveBeenCalled();

    adapter.resizeToFit({ width: 1280, height: 640 });
    expect(onResize).toHaveBeenCalledWith(2, 2);

    adapter.dispose();
    host.remove();
  });
});

it.each(["frame", "other field"])("keeps focus on the %s when the popped-out WTerm finishes loading", async (target) => {
  const view = render(<>
    <input aria-label="Other field" />
    <SurfaceFrame frameKey="terminal" placement="overlay" title="Terminal" tabIndex={-1}
      policy={() => ({ placement: "overlay", title: "Terminal", handlers: {} })}>
      <div data-testid="engine-host" />
    </SurfaceFrame>
  </>);
  const frame = view.container.querySelector<HTMLElement>('[data-surface-frame="overlay"]')!;
  const host = view.getByTestId("engine-host");
  frame.focus();
  const pending = createWtermGhosttyAdapter(host, {
    cols: 80, rows: 24, writable: true, onData: vi.fn(), onTitle: vi.fn(),
  });
  const expectedFocus = target === "frame" ? frame : view.getByRole("textbox", { name: "Other field" });
  expectedFocus.focus();
  const adapter = await pending;
  try {
    expect(document.activeElement).toBe(expectedFocus);
    fireEvent.click(host);
    expect(document.activeElement).toBe(host.querySelector("textarea"));
  } finally {
    adapter.dispose();
    view.unmount();
  }
});

it("forwards Ctrl+W and Ctrl+K from the focused WTerm to its provider with shell shortcuts mounted", async () => {
  const write = vi.fn();
  const endpoint = { providerId: "lens.plugins.test.terminal", endpointId: "session", writable: true };
  registerTerminalProvider(endpoint.providerId, { connect: async () => ({
    write, onOutput: () => () => {}, resize: vi.fn(), close: vi.fn(),
  }) });
  registerOverlay("command-palette", () => null);
  const ids = createIdFactory();
  const { state, surfaceId } = openSurface(createDefaultLayout(ids), {
    kind: "terminal", regionAffinity: "right", terminalBinding: { endpoint },
  }, ids);
  const port = { state, closeSurface: vi.fn() } as unknown as LayoutPort;
  const pane: WorkbenchPane = { id: surfaceId, kind: "terminal", slot: "right", chrome: "rail",
    active: true, title: "Terminal", terminalBinding: { endpoint } };
  function Host() {
    useCommandPaletteHotkey();
    useSurfaceFrameHotkeys(port);
    return <TerminalPane pane={pane} />;
  }
  const view = render(<Host />);
  try {
    const input = await waitFor(() => {
      const textarea = view.container.querySelector("textarea");
      if (!textarea) throw new Error("Waiting for WTerm input");
      return textarea;
    });
    input.focus();
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "w", ctrlKey: true });
    fireEvent.keyDown(input, { key: "w", ctrlKey: true, repeat: true });
    fireEvent.keyUp(input, { key: "w", ctrlKey: true });
    fireEvent.keyDown(input, { key: "k", ctrlKey: true });
    expect(write.mock.calls).toEqual([["\x17"], ["\x17"], ["\x0b"]]);
    expect(port.closeSurface).not.toHaveBeenCalled();
    expect(isOverlayKindOpen("command-palette")).toBe(false);
  } finally {
    view.unmount();
    clearTerminalSessionsForTest();
    clearTerminalProvidersForTest();
    __resetOverlaysForTest();
  }
});
