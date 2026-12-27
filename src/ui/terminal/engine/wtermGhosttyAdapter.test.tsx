// @vitest-environment jsdom
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { GhosttyCore } from "@wterm/ghostty";
import type { LayoutPort } from "@/ports";
import { createDefaultLayout, createIdFactory, openSurface, type WorkbenchPane } from "@/ui/workbench/protocol";
import { useSurfaceFrameHotkeys } from "@/ui/workbench/frame/useSurfaceFrameHotkeys";
import { useCommandPaletteHotkey } from "@/ui/workbench/chrome/useCommandPaletteHotkey";
import { __resetOverlaysForTest, isOverlayKindOpen } from "@/stores/workbench/overlays/overlayStore";
import { registerOverlay } from "@/ui/workbench/overlays/overlayRegistry";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { TerminalPane } from "../TerminalPane";
import { clearTerminalSessionsForTest } from "../terminalSessionRegistry";
import { clearTerminalProvidersForTest, registerTerminalProvider, type TerminalConnection } from "../provider/terminalProviderRegistry";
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

  it.each([
    { kind: "ordinary", preventInitialFocus: undefined, originalInert: null, duringInit: null },
    { kind: "operator", preventInitialFocus: true, originalInert: null, duringInit: "" },
    { kind: "already inert", preventInitialFocus: true, originalInert: "existing", duringInit: "existing" },
  ])("preserves the intended focus boundary for an $kind terminal", async ({
    preventInitialFocus, originalInert, duringInit,
  }) => {
    const origin = document.createElement("button");
    const host = document.createElement("div");
    if (originalInert !== null) host.setAttribute("inert", originalInert);
    document.body.append(origin, host);
    origin.focus();

    const inputFocusInert: Array<string | null> = [];
    const focus = HTMLElement.prototype.focus;
    const spy = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (
      this: HTMLElement, options?: FocusOptions,
    ) {
      if (this instanceof HTMLTextAreaElement && host.contains(this)) {
        inputFocusInert.push(host.getAttribute("inert"));
        // jsdom does not implement inert's native focus suppression.
        if (this.closest("[inert]")) return;
      }
      focus.call(this, options);
    });
    let adapter: Awaited<ReturnType<typeof createWtermGhosttyAdapter>> | undefined;
    try {
      adapter = await createWtermGhosttyAdapter(host, {
        cols: 80, rows: 24, writable: true, preventInitialFocus, onData: vi.fn(), onTitle: vi.fn(),
      });
      expect(inputFocusInert).toEqual([duringInit]);
      expect(host.getAttribute("inert")).toBe(originalInert);
      expect(document.activeElement).toBe(origin);
      if (originalInert === null) {
        adapter.focus();
        expect(inputFocusInert).toEqual([duringInit, null]);
        expect(document.activeElement).toBe(host.querySelector("textarea"));
      }
    } finally {
      adapter?.dispose();
      spy.mockRestore();
      host.remove();
      origin.remove();
    }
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

  it("paints alternate-screen switches and a split full-screen clear without stale cells", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const adapter = await createWtermGhosttyAdapter(host, {
      cols: 24, rows: 5, autoResize: false, writable: false, onData: vi.fn(), onTitle: vi.fn(),
    });
    const bytes = new TextEncoder();
    const expectScreen = async (expected: string) => {
      await waitFor(() => expect(renderedScreen(host)).toBe(expected));
      expect(adapter.snapshotText()).toBe(expected);
    };
    try {
      adapter.write(bytes.encode("\x1b[4mPrimary first\x1b[0m\r\nPrimary second"));
      await expectScreen("Primary first\nPrimary second");
      const grid = host.querySelector(".term-grid");

      adapter.write(bytes.encode("\x1b[?10"));
      adapter.write(bytes.encode("49h\x1b[H\x1b[2JAlternate dialog\r\nButtons"));
      await expectScreen("Alternate dialog\nButtons");

      adapter.write(bytes.encode("\x1b[H\x1b["));
      adapter.write(bytes.encode("2JReplacement"));
      await expectScreen("Replacement");

      adapter.write(bytes.encode("\x1b[?1049l"));
      await expectScreen("Primary first\nPrimary second");
      expect(host.querySelector(".term-grid")).toBe(grid);
    } finally {
      adapter.dispose();
      host.remove();
    }
  });

  it("computes unclamped --term-row-height for large fonts, updates on font changes, and skips no-op resize", async () => {
    const cssText = await readFile(
      path.join(process.cwd(), "src/ui/terminal/terminal.css"),
      "utf8",
    );
    expect(cssText).toMatch(/--term-row-height:\s*calc\(/);
    expect(cssText).toMatch(/\.terminal-pane-host\.wterm\s+\.term-row\s*\{[^}]*overflow:\s*hidden;/s);
    expect(cssText).toMatch(/\.terminal-pane-host\.wterm\s+\.term-row\s*\{[^}]*contain:\s*layout\s+paint\s+style;/s);
    expect(cssText).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    // Simulate a 17px-clamped measurement; unclamped font metrics must still win.
    rectSpy.mockReturnValue({
      width: 9,
      height: 17,
      top: 0,
      left: 0,
      right: 9,
      bottom: 17,
      x: 0,
      y: 0,
      toJSON() {},
    } as DOMRect);

    const host = document.createElement("div");
    host.className = "terminal-pane-host wterm";
    host.style.setProperty("--term-font-size", "18px");
    host.style.setProperty("--term-line-height", "1.35");
    document.body.appendChild(host);

    const adapter = await createWtermGhosttyAdapter(host, {
      cols: 24,
      rows: 5,
      autoResize: false,
      writable: false,
      onData: vi.fn(),
      onTitle: vi.fn(),
    });
    try {
      // 18 * 1.35 = 24.3 -> ceil = 25px (must NOT stay clamped at 17px).
      expect(host.style.getPropertyValue("--term-row-height")).toBe("25px");
      expect(adapter.measureFit?.({ width: 90, height: 100 })).toEqual({ cols: 10, rows: 4 });

      // Dynamic font size increase updates --term-row-height (20 * 1.35 = 27px).
      host.style.setProperty("--term-font-size", "20px");
      expect(adapter.measureFit?.({ width: 90, height: 108 })).toEqual({ cols: 10, rows: 4 });
      expect(host.style.getPropertyValue("--term-row-height")).toBe("27px");

      // No-op resize with identical (cols, rows) must NOT call renderer.setup() or blank rows.
      adapter.write("Sending message…");
      await waitFor(() => expect(renderedScreen(host)).toBe("Sending message…"));
      const firstRowEl = host.querySelector(".term-row");
      expect(firstRowEl).toBeTruthy();

      adapter.resize(24, 5);
      expect(host.querySelector(".term-row")).toBe(firstRowEl);
      expect(renderedScreen(host)).toBe("Sending message…");
    } finally {
      adapter.dispose();
      host.remove();
      rectSpy.mockReturnValue({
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
    }
  });
});

function renderedScreen(host: Element): string {
  return Array.from(host.querySelectorAll(".term-row:not(.term-scrollback-row)"), (row) =>
    (row.textContent ?? "").trimEnd(),
  ).join("\n").replace(/\n+$/u, "");
}

it.each(["deferred WASM trap", "integrity violation", "write WASM trap"])("repaints the exact source snapshot and live bytes after a %s", async (fault) => {
  const originalGetCell = GhosttyCore.prototype.getCell;
  const originalWrite = GhosttyCore.prototype.writeRaw;
  let lastCore: GhosttyCore | undefined;
  let faultPending = false;
  const getCell = vi.spyOn(GhosttyCore.prototype, "getCell").mockImplementation(function (this: GhosttyCore, row, col) {
    lastCore = this;
    if (faultPending && fault !== "write WASM trap") {
      faultPending = false;
      if (fault === "deferred WASM trap") throw new WebAssembly.RuntimeError("unreachable");
      console.log("[ghostty-vt]", "error(page): page integrity violation err=MissingHyperlinkData");
    }
    return originalGetCell.call(this, row, col);
  });
  const writeRaw = vi.spyOn(GhosttyCore.prototype, "writeRaw").mockImplementation(function (this: GhosttyCore, data) {
    if (faultPending && fault === "write WASM trap") {
      faultPending = false;
      throw new WebAssembly.RuntimeError("unreachable");
    }
    originalWrite.call(this, data);
  });

  const endpoint = {
    providerId: "lens.plugins.nexus.terminal",
    endpointId: 'session:["http://gateway","agent-id","session-id"]',
    writable: true,
    resizePty: true,
  };
  const bytes = new TextEncoder();
  const close = vi.fn();
  const write = vi.fn();
  const resize = vi.fn();
  let confirmRecoveryReady!: () => void;
  const recoveryReady = new Promise<void>((resolve) => { confirmRecoveryReady = resolve; });
  let liveOutput: ((data: Uint8Array) => void) | undefined;
  const connect = vi.fn(async (): Promise<TerminalConnection> => {
    const recovering = connect.mock.calls.length > 1;
    let output: ((data: Uint8Array) => void) | undefined;
    let size: ((value: { cols: number; rows: number }) => void) | undefined;
    return {
      replayStrategy: "fresh-connection",
      onOutput(listener) {
        output = liveOutput = listener;
        return () => { output = undefined; };
      },
      onSize(listener) {
        size = listener;
        return () => { size = undefined; };
      },
      async start() {
        size!(recovering ? { cols: 18, rows: 4 } : { cols: 24, rows: 5 });
        output!(bytes.encode(recovering ? "\x1b[2J\x1b[HRecovered dialog\r\n" : "Old dialog\r\nStale line"));
        if (recovering) {
          output!(bytes.encode("Current status" + (fault === "write WASM trap" ? "\x1b[6n" : "")));
          await recoveryReady;
        }
      },
      write,
      resize,
      close,
    };
  });
  registerTerminalProvider(endpoint.providerId, { connect });
  const view = render(<TerminalPane pane={{
    id: "terminal", kind: "terminal", slot: "main", chrome: "main", active: true,
    title: "Terminal", terminalBinding: { endpoint },
  }} />);
  try {
    await waitFor(() => expect(renderedScreen(view.container)).toBe("Old dialog\nStale line"));
    const trappedCore = lastCore;
    const trappedGrid = view.container.querySelector(".term-grid");
    faultPending = true;
    expect(() => liveOutput!(bytes.encode("\x1b[HIncomplete redraw"))).not.toThrow();
    expect(faultPending).toBe(fault !== "write WASM trap");

    const expected = "Recovered dialog\nCurrent status";
    await waitFor(() => expect(renderedScreen(view.container)).toBe(expected));
    expect(faultPending).toBe(false);
    expect(connect.mock.calls).toEqual([[endpoint], [endpoint]]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(trappedGrid?.isConnected).toBe(false);
    expect(view.container.querySelectorAll(".term-grid")).toHaveLength(1);
    expect(lastCore).not.toBe(trappedCore);
    const core = lastCore!;
    expect([core.getCols(), core.getRows()]).toEqual([18, 4]);
    const parsed = Array.from({ length: core.getRows() }, (_, row) =>
      Array.from({ length: core.getCols() }, (_, col) => String.fromCodePoint(originalGetCell.call(core, row, col).char))
        .join("").trimEnd(),
    ).join("\n").replace(/\n+$/u, "");
    expect(parsed).toBe(expected);
    const input = view.container.querySelector("textarea")!;
    fireEvent.keyDown(input, { key: "k", ctrlKey: true });
    expect(write).not.toHaveBeenCalled();
    expect(resize).not.toHaveBeenCalled();

    await act(async () => confirmRecoveryReady());
    fireEvent.keyDown(input, { key: "k", ctrlKey: true });
    liveOutput!(bytes.encode("\x1b[6n"));
    expect(write.mock.calls).toEqual([["\x0b"], ["\x1b[2;15R"]]);
  } finally {
    view.unmount();
    confirmRecoveryReady();
    clearTerminalSessionsForTest();
    clearTerminalProvidersForTest();
    getCell.mockRestore();
    writeRaw.mockRestore();
  }
});

function buildMultiplexedTerminalSnapshot(hostVersion: "v1-adopted" | "v2"): string {
  const cols = 100;
  const rows = 24;
  let out = "\x1b[?25l\x1b[?1049l\x1b[0m\x1b[H\x1b[2J\x1b[3J";
  for (let i = 0; i < 1_976; i += 1) {
    const k = i % 220;
    out += `  \x1b[0;38;2;${(k * 7) % 256};${(k * 13) % 256};${(k * 29) % 256}m${hostVersion} history ${i}\x1b[0m\r\n`;
  }
  for (let r = 0; r < rows; r += 1) {
    out += `  \x1b[0;38;2;${(r * 11) % 256};180;90m${hostVersion} screen row ${r}\x1b[0m`;
    if (r < rows - 1) out += "\r\n";
  }
  out += "\x1b[0m\x1b[?2004h\x1b[?1l\x1b[?7h";
  out += hostVersion === "v2"
    ? `\x1b[${rows};${cols}H\x1b[0;38;2;255;80;20m!\x1b[0m`
    : `\x1b[${rows};1H`;
  out += "\x1b[?25h";
  return out;
}

it.each<"v1-adopted" | "v2">(["v1-adopted", "v2"])(
  "restores a 2,000-line multi-style %s mux snapshot cleanly in TerminalPane without page integrity violation",
  async (hostVersion) => {
    const endpoint = {
      providerId: "lens.plugins.nexus.terminal",
      endpointId: `session:["http://gateway","agent-t664","session-${hostVersion}"]`,
      writable: true,
      resizePty: false,
    };
    const bytes = new TextEncoder();
    const snapshot = buildMultiplexedTerminalSnapshot(hostVersion);
    const close = vi.fn();
    const connect = vi.fn(async (): Promise<TerminalConnection> => {
      let output: ((data: Uint8Array) => void) | undefined;
      let size: ((value: { cols: number; rows: number }) => void) | undefined;
      return {
        replayStrategy: "fresh-connection",
        onOutput(listener) {
          output = listener;
          return () => { output = undefined; };
        },
        onSize(listener) {
          size = listener;
          return () => { size = undefined; };
        },
        async start() {
          size!({ cols: 100, rows: 24 });
          output!(bytes.encode(snapshot));
        },
        write: vi.fn(),
        resize: vi.fn(),
        close,
      };
    });
    registerTerminalProvider(endpoint.providerId, { connect });
    const view = render(<TerminalPane pane={{
      id: `terminal-${hostVersion}`, kind: "terminal", slot: "main", chrome: "main", active: true,
      title: "Terminal", terminalBinding: { endpoint },
    }} />);
    try {
      await waitFor(
        () => {
          const text = renderedScreen(view.container);
          expect(text).toContain(`${hostVersion} screen row 0`);
          expect(text).toContain(`${hostVersion} screen row 23`);
        },
        { timeout: 5_000 },
      );
      expect(view.queryByRole("alert")).toBeNull();
      expect(connect).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      clearTerminalSessionsForTest();
      clearTerminalProvidersForTest();
    }
  },
);

it.each<"v1-adopted" | "v2">(["v1-adopted", "v2"])(
  "escalates once to safe-redraw fallback instead of blanking the pane if a %s snapshot faults during standard recovery",
  async (hostVersion) => {
    const originalWrite = GhosttyCore.prototype.writeRaw;
    // Simulate an unforeseen styled-snapshot integrity violation on the first two mounts
    // (initial + standard recovery) while safe-redraw strips SGR and succeeds cleanly.
    const writeRaw = vi.spyOn(GhosttyCore.prototype, "writeRaw").mockImplementation(function (this: GhosttyCore, data) {
      const decoded = new TextDecoder().decode(data);
      if (decoded.includes("\x1b[0;38;2;")) {
        console.log("[ghostty-vt]", "page integrity violation y=1 x=2 row not marked as styled");
      }
      originalWrite.call(this, data);
    });

    const endpoint = {
      providerId: "lens.plugins.nexus.terminal",
      endpointId: `session:["http://gateway","agent-fallback","session-${hostVersion}"]`,
      writable: true,
      resizePty: true,
    };
    const bytes = new TextEncoder();
    const write = vi.fn();
    const resize = vi.fn();
    const close = vi.fn();
    const snapshot =
      "\x1b[?25l\x1b[?1049l\x1b[0m\x1b[H\x1b[2J\x1b[3J" +
      `  \x1b[0;38;2;200;100;50m${hostVersion} live screen\x1b[0m\r\n` +
      (hostVersion === "v2"
        ? "  \x1b[0;38;2;120;180;240mready v2\x1b[0m\x1b[2;10H\x1b[0;38;2;120;180;240m2\x1b[0m\x1b[?25h"
        : "  \x1b[0;38;2;120;180;240mready v1\x1b[0m\x1b[2;10H\x1b[?25h");

    let confirmSafeRedrawReady!: () => void;
    const safeRedrawReady = new Promise<void>((resolve) => { confirmSafeRedrawReady = resolve; });
    const connect = vi.fn(async (): Promise<TerminalConnection> => {
      const attempt = connect.mock.calls.length;
      let output: ((data: Uint8Array) => void) | undefined;
      let size: ((value: { cols: number; rows: number }) => void) | undefined;
      return {
        replayStrategy: "fresh-connection",
        onOutput(listener) {
          output = listener;
          return () => { output = undefined; };
        },
        onSize(listener) {
          size = listener;
          return () => { size = undefined; };
        },
        async start() {
          size!({ cols: 40, rows: 6 });
          output!(bytes.encode(snapshot));
          if (attempt === 3) {
            await safeRedrawReady;
          }
        },
        write,
        resize,
        close,
      };
    });
    registerTerminalProvider(endpoint.providerId, { connect });
    const view = render(<TerminalPane pane={{
      id: `terminal-fallback-${hostVersion}`, kind: "terminal", slot: "main", chrome: "main", active: true,
      title: "Terminal", terminalBinding: { endpoint },
    }} />);
    try {
      await waitFor(() => {
        const text = renderedScreen(view.container);
        expect(text).toContain(`${hostVersion} live screen`);
      });
      expect(view.queryByRole("alert")).toBeNull();
      expect(connect).toHaveBeenCalledTimes(3);

      // Recovery stays silent on input while safe-redraw readiness is pending.
      const input = view.container.querySelector("textarea")!;
      fireEvent.keyDown(input, { key: "k", ctrlKey: true });
      expect(write).not.toHaveBeenCalled();

      await act(async () => confirmSafeRedrawReady());
      fireEvent.keyDown(input, { key: "k", ctrlKey: true });
      expect(write).toHaveBeenCalledWith("\x0b");
    } finally {
      confirmSafeRedrawReady();
      view.unmount();
      clearTerminalSessionsForTest();
      clearTerminalProvidersForTest();
      writeRaw.mockRestore();
    }
  },
);

it("escalates when the first deferred paint faults after the provider acknowledges readiness", async () => {
  const originalWrite = GhosttyCore.prototype.writeRaw;
  const originalGetCell = GhosttyCore.prototype.getCell;
  const paintFaults = new WeakSet<GhosttyCore>();
  const fault = () => console.log("[ghostty-vt]", "page integrity violation y=1 x=2 row not marked as styled");
  const writeRaw = vi.spyOn(GhosttyCore.prototype, "writeRaw").mockImplementation(function (this: GhosttyCore, data) {
    const text = new TextDecoder().decode(data);
    if (text.includes("initial fault")) fault();
    originalWrite.call(this, data);
    if (text.includes("deferred fault") && text.includes("\x1b[0;31m")) paintFaults.add(this);
  });
  const getCell = vi.spyOn(GhosttyCore.prototype, "getCell").mockImplementation(function (this: GhosttyCore, row, col) {
    if (paintFaults.delete(this)) fault();
    return originalGetCell.call(this, row, col);
  });
  const endpoint = {
    providerId: "lens.plugins.nexus.terminal",
    endpointId: 'session:["http://gateway","agent","after-ack"]',
    writable: true,
    resizePty: false,
  };
  const connect = vi.fn(async (): Promise<TerminalConnection> => {
    const attempt = connect.mock.calls.length;
    let output: ((data: Uint8Array) => void) | undefined;
    return {
      replayStrategy: "fresh-connection",
      onOutput(listener) {
        output = listener;
        return () => { output = undefined; };
      },
      async start() {
        output!(new TextEncoder().encode(attempt === 1
          ? "initial fault"
          : "\x1b[31mdeferred fault"));
      },
      write: vi.fn(), resize: vi.fn(), close: vi.fn(),
    };
  });
  registerTerminalProvider(endpoint.providerId, { connect });
  const view = render(<TerminalPane pane={{
    id: "terminal-after-ack", kind: "terminal", slot: "main", chrome: "main", active: true,
    title: "Terminal", terminalBinding: { endpoint },
  }} />);
  try {
    await waitFor(() => expect(
      connect.mock.calls.length === 3 || !!view.queryByRole("alert"),
    ).toBe(true));
    expect(view.queryByRole("alert")).toBeNull();
    expect(connect).toHaveBeenCalledTimes(3);
    await waitFor(() => expect(renderedScreen(view.container)).toContain("deferred fault"));
  } finally {
    view.unmount();
    clearTerminalSessionsForTest();
    clearTerminalProvidersForTest();
    getCell.mockRestore();
    writeRaw.mockRestore();
  }
});

it("fails closed when safe-redraw also faults on its first deferred paint after readiness", async () => {
  const originalWrite = GhosttyCore.prototype.writeRaw;
  const originalGetCell = GhosttyCore.prototype.getCell;
  const paintFaults = new WeakSet<GhosttyCore>();
  const fault = () => console.log("[ghostty-vt]", "page integrity violation y=1 x=2 row not marked as styled");
  const writeRaw = vi.spyOn(GhosttyCore.prototype, "writeRaw").mockImplementation(function (this: GhosttyCore, data) {
    const text = new TextDecoder().decode(data);
    if (text.includes("initial fault")) fault();
    originalWrite.call(this, data);
    if (text.includes("always paint fault")) paintFaults.add(this);
  });
  const getCell = vi.spyOn(GhosttyCore.prototype, "getCell").mockImplementation(function (this: GhosttyCore, row, col) {
    if (paintFaults.delete(this)) fault();
    return originalGetCell.call(this, row, col);
  });
  const endpoint = {
    providerId: "lens.plugins.nexus.terminal",
    endpointId: 'session:["http://gateway","agent","after-ack-safe-fail"]',
    writable: true,
    resizePty: false,
  };
  const connect = vi.fn(async (): Promise<TerminalConnection> => {
    const attempt = connect.mock.calls.length;
    let output: ((data: Uint8Array) => void) | undefined;
    return {
      replayStrategy: "fresh-connection",
      onOutput(listener) {
        output = listener;
        return () => { output = undefined; };
      },
      async start() {
        output!(new TextEncoder().encode(attempt === 1
          ? "initial fault"
          : "\x1b[31malways paint fault"));
      },
      write: vi.fn(), resize: vi.fn(), close: vi.fn(),
    };
  });
  registerTerminalProvider(endpoint.providerId, { connect });
  const view = render(<TerminalPane pane={{
    id: "terminal-after-ack-safe-fail", kind: "terminal", slot: "main", chrome: "main", active: true,
    title: "Terminal", terminalBinding: { endpoint },
  }} />);
  try {
    await waitFor(() => expect(view.queryByRole("alert")).not.toBeNull());
    expect(view.getByRole("alert").textContent).toContain("Terminal screen recovery failed");
    expect(connect).toHaveBeenCalledTimes(3);
  } finally {
    view.unmount();
    clearTerminalSessionsForTest();
    clearTerminalProvidersForTest();
    getCell.mockRestore();
    writeRaw.mockRestore();
  }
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
