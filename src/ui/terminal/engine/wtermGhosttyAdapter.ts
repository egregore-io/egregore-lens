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
  const { renderCore, invalidateAll } = withRowInvalidation(core);
  const terminal = new WTerm(host, {
    cols: options.cols,
    rows: options.rows,
    core: renderCore,
    autoResize: options.autoResize ?? typeof ResizeObserver !== "undefined",
    cursorBlink: true,
    debug: true,
    // A missing callback makes WTerm echo keyboard input into its local parser.
    onData: options.writable ? options.onData : () => undefined,
    onResize: options.onResize,
    onTitle: options.onTitle,
  });
  // WTerm.init focuses its textarea. The WASM load may have completed
  // after Pop out focused the frame or the user moved to another control.
  const doc = host.ownerDocument;
  const previousFocus = doc.activeElement;
  let initialized = false;
  let failed = false;
  let checking = false;
  function guard<T>(operation: () => T): T | undefined {
    if (failed) return;
    if (checking) return operation();
    checking = true;
    // The pinned Ghostty loader exposes integrity diagnostics only through this
    // synchronous WASM import. Scope interception to one operation on this instance.
    const log = console.log;
    console.log = (...args: unknown[]) => {
      log.apply(console, args);
      if (args[0] === "[ghostty-vt]" && typeof args[1] === "string" &&
          args[1].includes("page integrity violation")) {
        throw new Error(args[1].trim());
      }
    };
    try {
      return operation();
    } catch (error) {
      failed = true;
      if (!initialized || !options.onError) throw error;
      options.onError(error);
    } finally {
      console.log = log;
      checking = false;
    }
  }

  // WTerm 0.3.4 calls these from RAF and its synchronized-output timeout,
  // outside write/resize. Keep the private integration local to the adapter.
  const render = terminal["_doRender"].bind(terminal);
  terminal["_doRender"] = () => { guard(render); };
  const setupRenderer: (cols: number, rows: number) => void = terminal["_setupRenderer"].bind(terminal);
  terminal["_setupRenderer"] = (cols: number, rows: number) => { guard(() => setupRenderer(cols, rows)); };
  const write = terminal.write.bind(terminal);
  terminal.write = (data) => {
    guard(() => {
      const wasAlternate = core.usingAltScreen();
      write(data);
      if (wasAlternate !== core.usingAltScreen()) invalidateAll();
    });
  };
  const resize = terminal.resize.bind(terminal);
  terminal.resize = (cols, rows) => {
    if (terminal.cols === cols && terminal.rows === rows) return;
    guard(() => {
      invalidateAll();
      resize(cols, rows);
    });
  };
  await guard(() => terminal.init());
  initialized = true;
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
      return guard(() => resizeTerminalToFit(terminal, host, size)) ?? null;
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

/** Ghostty marks erased rows dirty. Also repaint the full viewport on new grids
 * and screen switches, and invalidate the cursor rows on visibility changes. */
function withRowInvalidation(core: GhosttyCore) {
  let previous: ReturnType<GhosttyCore["getCursor"]> | undefined;
  let repaintAll = true;
  const methods = new Map<PropertyKey, unknown>();
  const isDirtyRow = (row: number): boolean => {
    if (repaintAll) return true;
    const cursor = core.getCursor();
    return core.isDirtyRow(row) || Boolean(previous && previous.visible !== cursor.visible &&
      (row === previous.row || row === cursor.row));
  };
  const clearDirty = () => {
    previous = { ...core.getCursor() };
    core.clearDirty();
    repaintAll = false;
  };
  const renderCore = new Proxy(core, {
    get(target, property) {
      if (property === "isDirtyRow") return isDirtyRow;
      if (property === "clearDirty") return clearDirty;
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (!methods.has(property)) methods.set(property, value.bind(target));
      return methods.get(property);
    },
  });
  return { renderCore, invalidateAll: () => { repaintAll = true; } };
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
