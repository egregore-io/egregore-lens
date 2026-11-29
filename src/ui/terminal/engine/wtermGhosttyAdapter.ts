import { WTerm } from "@wterm/dom";
import { GhosttyCore } from "@wterm/ghostty";
import "@wterm/dom/css";
// Resolve the VT WASM through Vite's asset pipeline. The package default URL
// resolves to an unserved path under Vite/Electron and receives index.html.
import ghosttyWasmUrl from "../../../../node_modules/@wterm/ghostty/wasm/ghostty-vt.wasm?url";
import type {
  TerminalEngineAdapter,
  TerminalFitResult,
  TerminalEngineOptions,
  TerminalViewportSize,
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
    core: invalidateCursorVisibility(core),
    autoResize: options.autoResize ?? typeof ResizeObserver !== "undefined",
    cursorBlink: true,
    debug: true,
    onData: options.writable ? options.onData : undefined,
    onResize: options.onResize,
    onTitle: options.onTitle,
  });
  // WTerm.init focuses its textarea. The WASM load may have completed
  // after Pop out focused the frame or the user moved to another control.
  const doc = host.ownerDocument;
  const previousFocus = doc.activeElement;
  await terminal.init();
  if (
    previousFocus instanceof HTMLElement && previousFocus !== doc.body &&
    previousFocus.isConnected && !host.contains(previousFocus) && host.contains(doc.activeElement)
  ) {
    previousFocus.focus({ preventScroll: true });
  }
  if (options.autoResize === false) {
    // WTerm locks an inline row-height-derived height when autoResize is off.
    // Lens owns pane geometry, so keep the host governed by terminal.css and
    // resize the VT grid explicitly after pane size settles.
    host.style.height = "";
  }

  return {
    write(data) {
      terminal.write(data);
    },
    resize(cols, rows) {
      terminal.resize(cols, rows);
    },
    measureFit(size) {
      return measureTerminalFit(host, size);
    },
    resizeToFit(size) {
      return resizeTerminalToFit(terminal, host, size);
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

/** wterm 0.3.4 invalidates a cursor row on position changes, but not visibility
 * changes. Keep using its public core contract: only mark the affected cursor
 * rows dirty when visibility changes between rendered frames. VT state stays
 * entirely in Ghostty; no private renderer fields or replacement parser. */
function invalidateCursorVisibility(core: GhosttyCore): GhosttyCore {
  let previous: ReturnType<GhosttyCore["getCursor"]> | undefined;
  const methods = new Map<PropertyKey, unknown>();
  const isDirtyRow = (row: number): boolean => {
    const cursor = core.getCursor();
    return core.isDirtyRow(row) || Boolean(previous && previous.visible !== cursor.visible &&
      (row === previous.row || row === cursor.row));
  };
  const clearDirty = () => {
    previous = { ...core.getCursor() };
    core.clearDirty();
  };
  return new Proxy(core, {
    get(target, property) {
      if (property === "isDirtyRow") return isDirtyRow;
      if (property === "clearDirty") return clearDirty;
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (!methods.has(property)) methods.set(property, value.bind(target));
      return methods.get(property);
    },
  });
}

function measureTerminalFit(
  host: HTMLElement,
  size: TerminalViewportSize,
): TerminalFitResult | null {
  if (
    !Number.isFinite(size.width) ||
    !Number.isFinite(size.height) ||
    size.width <= 0 ||
    size.height <= 0
  ) {
    return null;
  }
  const cell = measureTerminalCell(host);
  if (!cell) return null;

  const content = terminalContentSize(host, size);
  const cols = Math.max(1, Math.floor(content.width / cell.charWidth));
  const rows = Math.max(1, Math.floor(content.height / cell.rowHeight));
  return { cols, rows };
}

function resizeTerminalToFit(
  terminal: WTerm,
  host: HTMLElement,
  size: TerminalViewportSize,
): TerminalFitResult | null {
  const fit = measureTerminalFit(host, size);
  if (!fit) return null;
  if (terminal.cols !== fit.cols || terminal.rows !== fit.rows) {
    terminal.resize(fit.cols, fit.rows);
  }
  return fit;
}

function measureTerminalCell(
  host: HTMLElement,
): { charWidth: number; rowHeight: number } | null {
  const grid = host.querySelector(".term-grid") ?? host;
  const row = document.createElement("div");
  row.className = "term-row";
  row.style.visibility = "hidden";
  row.style.position = "absolute";
  const probe = document.createElement("span");
  probe.textContent = "W";
  row.append(probe);
  grid.append(row);
  const charWidth = probe.getBoundingClientRect().width;
  const rowHeight = row.getBoundingClientRect().height;
  row.remove();
  if (charWidth <= 0 || rowHeight <= 0) return null;
  return { charWidth, rowHeight };
}

function terminalContentSize(
  host: HTMLElement,
  size: TerminalViewportSize,
): TerminalViewportSize {
  const style = getComputedStyle(host);
  const horizontal =
    cssPixels(style.paddingLeft) +
    cssPixels(style.paddingRight) +
    cssPixels(style.borderLeftWidth) +
    cssPixels(style.borderRightWidth);
  const vertical =
    cssPixels(style.paddingTop) +
    cssPixels(style.paddingBottom) +
    cssPixels(style.borderTopWidth) +
    cssPixels(style.borderBottomWidth);
  return {
    width: Math.max(1, size.width - horizontal),
    height: Math.max(1, size.height - vertical),
  };
}

function cssPixels(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
