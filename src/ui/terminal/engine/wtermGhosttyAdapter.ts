import { WTerm } from "@wterm/dom";
import { GhosttyCore } from "@wterm/ghostty";
import "@wterm/dom/css";
// Resolve the VT WASM through Vite's asset pipeline. The package default URL
// resolves to an unserved path under Vite/Electron and receives index.html.
import ghosttyWasmUrl from "../../../../node_modules/@wterm/ghostty/wasm/ghostty-vt.wasm?url";
import type {
  TerminalEngineAdapter,
  TerminalEngineOptions,
} from "./TerminalEngineAdapter";

/**
 * Ghostty VT engine adapter. This is the ONLY module that imports `@wterm/dom`,
 * `@wterm/ghostty`, or their CSS. It loads the real ghostty-vt WASM parser and drives a
 * `WTerm` DOM renderer over it.
 *
 * Each call loads its own Ghostty WASM instance so distinct terminals never share VT grid
 * state. (A future optimization can cache the compiled module while keeping per-terminal
 * cores; that is deliberately out of scope for the engine proof.)
 */
export async function createWtermGhosttyAdapter(
  host: HTMLElement,
  options: TerminalEngineOptions,
): Promise<TerminalEngineAdapter> {
  const core = await GhosttyCore.load({ wasmPath: ghosttyWasmUrl });
  const terminal = new WTerm(host, {
    cols: options.cols,
    rows: options.rows,
    core,
    autoResize: options.autoResize ?? typeof ResizeObserver !== "undefined",
    cursorBlink: true,
    debug: true,
    onData: options.writable ? options.onData : undefined,
    onResize: options.onResize,
    onTitle: options.onTitle,
  });
  await terminal.init();

  return {
    write(data) {
      terminal.write(data);
    },
    resize(cols, rows) {
      terminal.resize(cols, rows);
    },
    focus() {
      terminal.focus();
    },
    dispose() {
      terminal.destroy();
    },
    snapshotText() {
      const debug = terminal.debug;
      if (!debug) return host.textContent ?? "";
      const grid = debug.grid();
      if (!grid) return "";
      const lines: string[] = [];
      for (let row = 0; row < grid.rows; row += 1) {
        const cells = debug.row(row) ?? [];
        lines.push(cells.map((cell) => cell.charStr || " ").join("").replace(/\s+$/u, ""));
      }
      return lines.join("\n").replace(/\n+$/u, "");
    },
  };
}

/**
 * Test-teardown hook. No cached core exists (each adapter loads its own WASM instance), so
 * this is currently a no-op kept for a stable test API.
 */
export function resetGhosttyCoreForTest(): void {}
