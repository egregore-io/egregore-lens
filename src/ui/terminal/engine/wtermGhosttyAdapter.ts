import { WTerm } from "@wterm/dom";
import { GhosttyCore } from "@wterm/ghostty";
import "@wterm/dom/css";
// Resolve the VT WASM through Vite's asset pipeline. The package default URL
// resolves to an unserved path under Vite/Electron and receives index.html.
import ghosttyWasmUrl from "../../../../node_modules/@wterm/ghostty/wasm/ghostty-vt.wasm?url";
import { GhosttyStreamNormalizer } from "./ghosttyStreamNormalizer";
import type {
  TerminalEngineAdapter,
  TerminalFitResult,
  TerminalEngineOptions,
  TerminalViewportSize,
} from "./TerminalEngineAdapter";

type GhosttyWasmHandle = {
  exports: {
    memory: WebAssembly.Memory;
    deinit?: (ptr: number) => void;
    free_buffer?: (ptr: number, len: number) => void;
  };
  instance: WebAssembly.Instance;
};

type GhosttyCoreInternal = {
  wasm?: GhosttyWasmHandle;
  termPtr?: number;
  _viewportBufPtr?: number;
  _viewportBufSize?: number;
  _viewportView?: DataView | null;
  _scrollbackBufPtr?: number;
  _scrollbackBufSize?: number;
  _scrollbackView?: DataView | null;
  _graphemeBufPtr?: number;
  _graphemeBufSize?: number;
  _hyperlinkBufPtr?: number;
  _hyperlinkBufSize?: number;
};

// Share ONLY the immutable compiled WebAssembly.Module across terminal panes so
// each terminal still owns an isolated WebAssembly.Instance + linear memory
// (preventing cross-pane Zig heap corruption or WASM trap bleed) while avoiding
// repeated fetch + WASM compilation per pane.
let compiledGhosttyModulePromise: Promise<WebAssembly.Module> | null = null;
const ghosttyLogDecoder = new TextDecoder();

function hasWasmMagic(bytes: ArrayBuffer): boolean {
  if (bytes.byteLength < 4) return false;
  const head = new Uint8Array(bytes, 0, 4);
  return head[0] === 0x00 && head[1] === 0x61 && head[2] === 0x73 && head[3] === 0x6d;
}

function getCompiledGhosttyModule(): Promise<WebAssembly.Module> {
  if (!compiledGhosttyModulePromise) {
    compiledGhosttyModulePromise = fetch(ghosttyWasmUrl)
      .then((response) => {
        if (!response.ok) {
          throw new Error(
            `@wterm/ghostty: fetching ${ghosttyWasmUrl} returned ${response.status} ${response.statusText}.`,
          );
        }
        return response.arrayBuffer();
      })
      .then((bytes) => {
        if (!hasWasmMagic(bytes)) {
          throw new Error(
            `@wterm/ghostty: ${ghosttyWasmUrl} did not return a WASM module.`,
          );
        }
        return WebAssembly.compile(bytes);
      })
      .catch((error) => {
        compiledGhosttyModulePromise = null;
        throw error;
      });
  }
  return compiledGhosttyModulePromise;
}

async function createGhosttyCore(): Promise<GhosttyCore> {
  if (typeof GhosttyCore !== "function") {
    return (
      GhosttyCore as unknown as {
        load: (options: { wasmPath: string }) => Promise<GhosttyCore>;
      }
    ).load({ wasmPath: ghosttyWasmUrl });
  }
  const module = await getCompiledGhosttyModule();
  let wasmMemory: WebAssembly.Memory | undefined;
  const instance = await WebAssembly.instantiate(module, {
    env: {
      log(ptr: number, len: number) {
        if (!wasmMemory) return;
        const text = ghosttyLogDecoder.decode(
          new Uint8Array(wasmMemory.buffer, ptr, len),
        );
        console.log("[ghostty-vt]", text);
      },
    },
  });
  const exports = instance.exports as unknown as GhosttyWasmHandle["exports"];
  wasmMemory = exports.memory;
  return new (GhosttyCore as unknown as new (
    wasm: GhosttyWasmHandle,
    options: Record<string, unknown>,
  ) => GhosttyCore)({ exports, instance }, {});
}

function freeWasmBuf(
  exports: GhosttyWasmHandle["exports"],
  ptr: number | undefined,
  size: number | undefined,
): void {
  if (typeof ptr === "number" && ptr !== 0 && typeof size === "number" && size > 0) {
    exports.free_buffer?.(ptr, size);
  }
}

function disposeGhosttyCore(core: GhosttyCore): void {
  const internal = core as unknown as GhosttyCoreInternal;
  const exports = internal.wasm?.exports;
  try {
    if (exports) {
      freeWasmBuf(exports, internal._viewportBufPtr, internal._viewportBufSize);
      freeWasmBuf(exports, internal._scrollbackBufPtr, internal._scrollbackBufSize);
      freeWasmBuf(exports, internal._graphemeBufPtr, internal._graphemeBufSize);
      freeWasmBuf(exports, internal._hyperlinkBufPtr, internal._hyperlinkBufSize);
      if (typeof internal.termPtr === "number" && internal.termPtr !== 0) {
        exports.deinit?.(internal.termPtr);
      }
    }
  } catch {
    // A trapped WASM instance may reject deinit/free_buffer; drop references anyway.
  } finally {
    internal._viewportBufPtr = 0;
    internal._viewportBufSize = 0;
    internal._viewportView = null;
    internal._scrollbackBufPtr = 0;
    internal._scrollbackBufSize = 0;
    internal._scrollbackView = null;
    internal._graphemeBufPtr = 0;
    internal._graphemeBufSize = 0;
    internal._hyperlinkBufPtr = 0;
    internal._hyperlinkBufSize = 0;
    internal.termPtr = 0;
    internal.wasm = undefined;
  }
}

/** WTerm focuses on click, but Chromium omits click if a grid redraw replaces
 * the pressed cell before pointerup. Recover just that lost click on the
 * stable host, without claiming drags, selections or modified link gestures. */
function bindRedrawnCellClickFocus(host: HTMLElement, focus: () => void): () => void {
  const doc = host.ownerDocument;
  const view = doc.defaultView;
  if (!view) return () => {};
  const threshold = 4;
  let press: { id: number; target: Element; x: number; y: number } | null = null;
  let scheduledFocus: number | null = null;
  const plainPrimary = (event: PointerEvent) =>
    event.isTrusted && event.isPrimary && event.button === 0 &&
    event.pointerType === "mouse" &&
    !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  const moved = (event: PointerEvent, start: { x: number; y: number }) =>
    Math.max(Math.abs(event.clientX - start.x), Math.abs(event.clientY - start.y)) > threshold;
  const cancelScheduled = () => {
    if (scheduledFocus !== null) view.cancelAnimationFrame(scheduledFocus);
    scheduledFocus = null;
  };
  const pointerDown = (event: PointerEvent) => {
    cancelScheduled();
    const target = event.target;
    press = plainPrimary(event) && target instanceof Element && target.closest(".term-grid")
      ? { id: event.pointerId, target, x: event.clientX, y: event.clientY }
      : null;
  };
  const pointerMove = (event: PointerEvent) => {
    if (press?.id === event.pointerId && moved(event, press)) press = null;
  };
  const cancelPress = (event: PointerEvent) => {
    if (press?.id === event.pointerId) press = null;
  };
  const pointerUp = (event: PointerEvent) => {
    const start = press;
    if (!start || start.id !== event.pointerId) return;
    press = null;
    if (!plainPrimary(event) || moved(event, start) || start.target.isConnected ||
        doc.getSelection()?.isCollapsed === false) return;
    const focusAtRelease = doc.activeElement;
    scheduledFocus = view.requestAnimationFrame(() => {
      scheduledFocus = null;
      if (!host.isConnected || !doc.hasFocus() || doc.activeElement !== focusAtRelease ||
          host.contains(doc.activeElement) || doc.getSelection()?.isCollapsed === false) return;
      focus();
    });
  };
  host.addEventListener("pointerdown", pointerDown, true);
  host.addEventListener("pointermove", pointerMove, true);
  host.addEventListener("pointerup", pointerUp, true);
  host.addEventListener("pointercancel", cancelPress, true);
  host.addEventListener("pointerleave", cancelPress);
  return () => {
    press = null;
    cancelScheduled();
    host.removeEventListener("pointerdown", pointerDown, true);
    host.removeEventListener("pointermove", pointerMove, true);
    host.removeEventListener("pointerup", pointerUp, true);
    host.removeEventListener("pointercancel", cancelPress, true);
    host.removeEventListener("pointerleave", cancelPress);
  };
}

/**
 * Ghostty VT engine adapter. This is the ONLY module that imports `@wterm/dom`,
 * `@wterm/ghostty`, or their CSS. It loads the real ghostty-vt WASM parser once
 * and drives per-pane `WTerm` DOM renderers over isolated Ghostty cores.
 */
export async function createWtermGhosttyAdapter(
  host: HTMLElement,
  options: TerminalEngineOptions,
): Promise<TerminalEngineAdapter> {
  const core = await createGhosttyCore();
  const { renderCore, invalidateAll } = withRowInvalidation(core);
  // While > 0, protocol replies are being produced by HISTORICAL output and are discarded.
  let historyDepth = 0;
  const onData = options.writable
    ? (data: string) => {
        if (historyDepth > 0) return;
        options.onData(data);
      }
    : () => undefined;
  const terminal = new WTerm(host, {
    cols: options.cols,
    rows: options.rows,
    core: renderCore,
    autoResize: options.autoResize ?? typeof ResizeObserver !== "undefined",
    cursorBlink: true,
    debug: false,
    // A missing callback makes WTerm echo keyboard input into its local parser.
    onData,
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
  let paintPending = false;
  const paintWaiters = new Set<() => void>();
  const settlePaintWaiters = () => {
    paintPending = false;
    if (paintWaiters.size === 0) return;
    const waiters = [...paintWaiters];
    paintWaiters.clear();
    for (const resolve of waiters) resolve();
  };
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
      if (!initialized || !options.onError) {
        settlePaintWaiters();
        throw error;
      }
      try {
        options.onError(error);
      } finally {
        settlePaintWaiters();
      }
    } finally {
      console.log = log;
      checking = false;
    }
  }

  // WTerm 0.3.4 calls these from RAF and its synchronized-output timeout,
  // outside write/resize. Keep the private integration local to the adapter.
  const terminalInternal = terminal as unknown as Record<string, unknown>;
  let lastFontKey = "";
  let lastFontCheckAt = 0;
  const FONT_METRIC_CHECK_INTERVAL_MS = 500;
  const syncRowHeight = (): { charWidth: number; rowHeight: number } | null => {
    const cell = measureTerminalCell(host);
    if (!cell) return null;
    lastFontKey = fontMetricKey(host);
    lastFontCheckAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    terminalInternal["_charWidth"] = cell.charWidth;
    terminalInternal["_rowHeight"] = cell.rowHeight;
    const nextRowHeight = `${cell.rowHeight}px`;
    if (host.style.getPropertyValue("--term-row-height") !== nextRowHeight) {
      host.style.setProperty("--term-row-height", nextRowHeight);
    }
    return cell;
  };
  if (typeof terminalInternal["_setRowHeight"] === "function") {
    const origSetRowHeight = (terminalInternal["_setRowHeight"] as () => void).bind(terminal);
    terminalInternal["_setRowHeight"] = () => {
      if (!syncRowHeight()) origSetRowHeight();
    };
  }
  if (typeof terminalInternal["_measureCharSize"] === "function") {
    const origMeasureCharSize = (
      terminalInternal["_measureCharSize"] as () => { charWidth: number; rowHeight: number } | null
    ).bind(terminal);
    terminalInternal["_measureCharSize"] = () => syncRowHeight() ?? origMeasureCharSize();
  }
  const updatePaintPending = () => {
    if (
      terminalInternal["rafId"] != null ||
      terminalInternal["_synchronizedOutputState"] === "held"
    ) {
      paintPending = true;
    }
  };
  const render = terminal["_doRender"].bind(terminal);
  terminal["_doRender"] = () => {
    const rendered = guard(() => {
      if (initialized) {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        if (now - lastFontCheckAt >= FONT_METRIC_CHECK_INTERVAL_MS) {
          lastFontCheckAt = now;
          if (fontMetricKey(host) !== lastFontKey) {
            syncRowHeight();
          }
        }
      }
      render();
      return true;
    });
    if (rendered) {
      settlePaintWaiters();
    }
  };
  if (typeof terminalInternal["_setupRenderer"] === "function") {
    const setupRenderer = (
      terminalInternal["_setupRenderer"] as (cols: number, rows: number) => void
    ).bind(terminal);
    terminalInternal["_setupRenderer"] = (cols: number, rows: number) => {
      guard(() => {
        invalidateAll();
        setupRenderer(cols, rows);
      });
    };
  }
  const normalizer = new GhosttyStreamNormalizer(options.streamMode ?? "normal");
  const write = terminal.write.bind(terminal);
  terminal.write = (data) => {
    guard(() => {
      const normalized = normalizer.process(data);
      if (normalized.byteLength === 0) return;
      const wasAlternate = core.usingAltScreen();
      write(normalized);
      if (wasAlternate !== core.usingAltScreen()) invalidateAll();
      updatePaintPending();
    });
  };
  const resize = terminal.resize.bind(terminal);
  terminal.resize = (cols, rows) => {
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return;
    if (terminal.cols === cols && terminal.rows === rows) return;
    guard(() => {
      lastFontCheckAt = 0;
      invalidateAll();
      resize(cols, rows);
      updatePaintPending();
    });
  };
  // WTerm focuses its input during init. An operator drawer hands off focus
  // only after mount, so don't let that library focus cancel the handoff.
  const suppressInitialFocus = options.preventInitialFocus && !host.hasAttribute("inert");
  if (suppressInitialFocus) host.setAttribute("inert", "");
  try {
    await guard(() => terminal.init());
  } finally {
    if (suppressInitialFocus) host.removeAttribute("inert");
  }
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
  const unbindClickFocus = options.writable
    ? bindRedrawnCellClickFocus(host, () => { if (!failed) terminal.focus(); })
    : () => {};

  // WTerm drains query replies synchronously after each write and again on every render.
  const drainResponses =
    typeof terminalInternal["_drainResponses"] === "function"
      ? (terminalInternal["_drainResponses"] as () => void).bind(terminal)
      : () => undefined;

  return {
    write(data) {
      terminal.write(data);
    },
    writeHistory(data) {
      // Replies already queued by earlier live output still go to the program.
      guard(() => drainResponses());
      historyDepth += 1;
      try {
        terminal.write(data);
        // Discard every reply this history provoked now, so a later render's drain (which
        // runs unmuted) finds none of them.
        guard(() => drainResponses());
      } finally {
        historyDepth -= 1;
      }
    },
    resize(cols, rows) {
      terminal.resize(cols, rows);
    },
    measureFit(size) {
      syncRowHeight();
      return measureTerminalFit(host, size);
    },
    resizeToFit(size) {
      return guard(() => {
        syncRowHeight();
        return resizeTerminalToFit(terminal, host, size);
      }) ?? null;
    },
    focus() {
      terminal.focus();
    },
    dispose() {
      failed = true;
      unbindClickFocus();
      settlePaintWaiters();
      terminal.destroy();
      disposeGhosttyCore(core);
    },
    waitForPendingPaint() {
      if (failed || !paintPending) return undefined;
      return new Promise<void>((resolve) => {
        paintWaiters.add(resolve);
      });
    },
    snapshotText() {
      const internal = core as unknown as GhosttyCoreInternal;
      if (
        internal.wasm &&
        typeof core.getRows === "function" &&
        typeof core.getCols === "function" &&
        typeof core.getCell === "function"
      ) {
        const rows = core.getRows();
        const cols = core.getCols();
        if (rows > 0 && cols > 0) {
          const lines: string[] = [];
          for (let row = 0; row < rows; row += 1) {
            let line = "";
            for (let col = 0; col < cols; col += 1) {
              const cell = core.getCell(row, col) as
                | { char: number; chars?: string; width?: number }
                | undefined;
              if (!cell) {
                line += " ";
              } else if (cell.width === 0) {
                continue;
              } else if (cell.chars) {
                line += cell.chars;
              } else {
                line += cell.char > 0 ? String.fromCodePoint(cell.char) : " ";
              }
            }
            lines.push(line.replace(/\s+$/u, ""));
          }
          return lines.join("\n").replace(/\n+$/u, "");
        }
      }
      return host.textContent ?? "";
    },
  };
}

/**
 * Test-teardown hook. Clears the shared Ghostty WASM promise between tests.
 */
export function resetGhosttyCoreForTest(): void {
  compiledGhosttyModulePromise = null;
}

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
  // Measure an unclamped probe (not `.term-row`) so `@wterm/dom`'s default
  // `--term-row-height: 17px` or a stale inline value never clamps the probe.
  const row = document.createElement("div");
  row.style.display = "block";
  row.style.visibility = "hidden";
  row.style.position = "absolute";
  row.style.height = "auto";
  row.style.lineHeight = "var(--term-line-height, 1.35)";
  row.style.whiteSpace = "pre";
  const probe = document.createElement("span");
  probe.style.display = "inline-block";
  probe.style.height = "auto";
  probe.textContent = "W";
  row.append(probe);
  grid.append(row);
  const charWidth = probe.getBoundingClientRect().width;
  const measuredHeight = row.getBoundingClientRect().height;
  row.remove();
  if (charWidth <= 0 || measuredHeight <= 0) return null;

  const style = getComputedStyle(host);
  const fontSize =
    cssPixels(style.fontSize) ||
    cssPixels(style.getPropertyValue("--term-font-size"));
  const rawLineHeight =
    style.lineHeight && style.lineHeight !== "normal"
      ? style.lineHeight
      : style.getPropertyValue("--term-line-height");
  const lineHeightPx = resolveLineHeightPx(rawLineHeight, fontSize);
  const rowHeight = Math.ceil(Math.max(measuredHeight, lineHeightPx));
  return { charWidth, rowHeight };
}

function resolveLineHeightPx(rawLineHeight: string, fontSize: number): number {
  const trimmed = rawLineHeight.trim();
  if (!trimmed || trimmed === "normal") return 0;
  const numeric = Number.parseFloat(trimmed);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  if (trimmed.endsWith("px")) return numeric;
  if (fontSize > 0) return fontSize * numeric;
  return 0;
}

function fontMetricKey(host: HTMLElement): string {
  const style = getComputedStyle(host);
  return [
    style.fontFamily,
    style.fontSize,
    style.lineHeight,
    style.getPropertyValue("--term-font-size").trim(),
    style.getPropertyValue("--term-line-height").trim(),
  ].join("|");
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
