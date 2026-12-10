/**
 * Lens-owned terminal engine interface. Workbench, Nexus, and tests depend only on this
 * shape; the concrete Ghostty VT engine is reached exclusively through
 * `wtermGhosttyAdapter`, so no other file imports `@wterm/*`.
 */
export type TerminalStreamMode = "normal" | "safe-redraw";

export type TerminalEngineOptions = {
  cols: number;
  rows: number;
  autoResize?: boolean;
  /** Leave initial focus to the caller's explicit handoff. */
  preventInitialFocus?: boolean;
  /** When false, keystrokes are not forwarded (read-only viewer). */
  writable: boolean;
  /**
   * VT stream normalization mode; `"safe-redraw"` strips SGR/hyperlink/REP hazards and
   * deliberately remains active for that fallback engine instance's lifetime so it cannot
   * re-trap mid-session.
   */
  streamMode?: TerminalStreamMode;
  onData(data: string): void;
  onResize?: (cols: number, rows: number) => void;
  onTitle(title: string): void;
  /** A failed renderer cannot accept any more output until it is replaced. */
  onError?: (error: unknown) => void;
};

export type TerminalViewportSize = {
  width: number;
  height: number;
};

export type TerminalFitResult = {
  cols: number;
  rows: number;
};

export type TerminalEngineAdapter = {
  write(data: string | Uint8Array): void;
  /**
   * Paint HISTORICAL output (replayed scrollback): parsed and rendered like `write`, but any
   * protocol reply the bytes provoke (cursor-position reports, device attributes, ...) is
   * discarded instead of reaching `onData`, including replies drained later by a deferred
   * paint. Replies belong to the live program, never to a repaint of its past output.
   */
  writeHistory?(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** Measure the fitted grid dimensions for `size` without mutating the engine's grid. */
  measureFit?(size: TerminalViewportSize): TerminalFitResult | null;
  resizeToFit(size: TerminalViewportSize): TerminalFitResult | null;
  focus(): void;
  dispose(): void;
  /**
   * Resolves once any deferred paint scheduled by prior writes or resizes has completed
   * (or the engine fails/disposes). Returns `undefined` when no deferred paint is pending.
   */
  waitForPendingPaint?(): Promise<void> | undefined;
  /**
   * Diagnostic snapshot of the engine's current visible grid as plain text, reconstructed
   * from the real VT cell grid (not the DOM). Used by the engine proof and by diagnostics;
   * it reflects what the terminal engine actually parsed, independent of pixel rendering.
   */
  snapshotText(): string;
};
