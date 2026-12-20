import type {
  TerminalEngineAdapter,
  TerminalFitResult,
} from "./engine/TerminalEngineAdapter";
import type { TerminalConnection, TerminalExit } from "./provider/terminalProviderRegistry";
import { connectTerminalEndpoint } from "./provider/terminalProviderRegistry";
import { LOCAL_ELECTRON_TERMINAL_PROVIDER_ID } from "./provider/electronTerminalProvider";
import { localSessionShellKey } from "./localShell";
import type {
  TerminalEndpointRef,
  TerminalPaneBinding,
} from "@/ui/workbench/protocol/terminalBinding";

const DEFAULT_DISPOSE_TTL_MS = 5_000;
const OPERATOR_FOCUS_INTENT_TTL_MS = 5_000;
const RENDER_RECOVERY_COOLDOWN_MS = 5_000;
const DEFAULT_ATTACH_TIMEOUT_MS = 15_000;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
let attachTimeoutMs = DEFAULT_ATTACH_TIMEOUT_MS;

export type TerminalSessionStatus = "attaching" | "connected" | "error";

export function setTerminalAttachTimeoutForTest(ms: number | null): void {
  attachTimeoutMs = ms === null ? DEFAULT_ATTACH_TIMEOUT_MS : Math.max(1, ms);
}

function withAttachTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
  onLateResolve?: (value: T) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        if (settled) {
          onLateResolve?.(value);
          return;
        }
        settled = true;
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });
}
// Replay cap for late-attaching views (a second pane opening on a live pty gets the
// recent screen, not a blank grid). Bounded so a long session can't grow unbounded.
const OUTPUT_REPLAY_MAX_CHARS = 256_000;

type OutputChunk = string | Uint8Array;
type GridSize = { cols: number; rows: number };
type ReplayEntry = { data: OutputChunk } | GridSize;
type ErrorListener = (error: string | null) => void;
type ViewerState = "active" | "passive";
type RecoveryPhase = "idle" | "standard" | "safe-redraw";

const AUTOMATIC_CSI_RESPONSE_PATTERNS: readonly RegExp[] = [
  // DSR / CPR (\x1b[0n, \x1b[?6n reply, \x1b[1;1R)
  /^\x1b\[\??\d+(?:;\d+)*[nR]$/,
  // Primary / Secondary / Tertiary Device Attributes (\x1b[?1;2c, \x1b[>0;10;1c)
  /^\x1b\[[?>=]?\d*(?:;\d+)*c$/,
  // DECRPM (\x1b[?2026;2$y)
  /^\x1b\[\??\d+;\d+\$y$/,
  // XTWINOPS size/cell reports (\x1b[8;24;80t, \x1b[4;...t, \x1b[6;...t)
  /^\x1b\[(?:4|6|8)(?:;\d+)*t$/,
  // Kitty keyboard protocol query reply (\x1b[?0u)
  /^\x1b\[\?\d+u$/,
];

const AUTOMATIC_OSC_RESPONSE_PATTERN =
  /^\x1b\](?:4|10|11|12|104|110|111|112);[^\x07\x1b]*(?:\x07|\x1b\\)$/;

const AUTOMATIC_DCS_RESPONSE_PATTERN = /^\x1bP[^\x1b]*\x1b\\$/;

const MAX_RESPONSE_SEQUENCE_LEN = 256;

type ClassifierState = "ground" | "esc" | "csi" | "osc" | "osc_esc" | "dcs" | "dcs_esc";

/**
 * Streaming VT input classifier that separates automatic terminal query responses
 * (single, coalesced batches like CPR+DA, or chunk-split replies) from genuine human
 * keyboard activity without ever dropping or rewriting transported bytes.
 */
class TerminalInputActivityClassifier {
  private state: ClassifierState = "ground";
  private buffer = "";

  classifyChunk(data: string): boolean {
    if (!data) return false;
    let hasHumanInput = false;

    for (let i = 0; i < data.length; i += 1) {
      const ch = data[i]!;
      const code = ch.charCodeAt(0);

      switch (this.state) {
        case "ground":
          if (code === 0x1b) {
            this.state = "esc";
            this.buffer = ch;
          } else {
            hasHumanInput = true;
          }
          break;

        case "esc":
          if (ch === "[") {
            this.state = "csi";
            this.buffer += ch;
          } else if (ch === "]") {
            this.state = "osc";
            this.buffer += ch;
          } else if (ch === "P") {
            this.state = "dcs";
            this.buffer += ch;
          } else if (code === 0x1b) {
            // Standalone Escape followed by another Escape.
            hasHumanInput = true;
            this.buffer = ch;
          } else {
            // Alt+key, SS3 arrow (\x1bOA), etc. -> human input.
            hasHumanInput = true;
            this.state = "ground";
            this.buffer = "";
          }
          break;

        case "csi":
          this.buffer += ch;
          if (code >= 0x40 && code <= 0x7e) {
            if (!AUTOMATIC_CSI_RESPONSE_PATTERNS.some((p) => p.test(this.buffer))) {
              hasHumanInput = true;
            }
            this.state = "ground";
            this.buffer = "";
          } else if (this.buffer.length > MAX_RESPONSE_SEQUENCE_LEN || code < 0x20 || code > 0x3f) {
            hasHumanInput = true;
            this.state = "ground";
            this.buffer = "";
          }
          break;

        case "osc":
          this.buffer += ch;
          if (code === 0x07) {
            if (!AUTOMATIC_OSC_RESPONSE_PATTERN.test(this.buffer)) {
              hasHumanInput = true;
            }
            this.state = "ground";
            this.buffer = "";
          } else if (code === 0x1b) {
            this.state = "osc_esc";
          } else if (this.buffer.length > MAX_RESPONSE_SEQUENCE_LEN) {
            hasHumanInput = true;
            this.state = "ground";
            this.buffer = "";
          }
          break;

        case "osc_esc":
          this.buffer += ch;
          if (ch === "\\") {
            if (!AUTOMATIC_OSC_RESPONSE_PATTERN.test(this.buffer)) {
              hasHumanInput = true;
            }
            this.state = "ground";
            this.buffer = "";
          } else {
            hasHumanInput = true;
            this.state = code === 0x1b ? "esc" : "ground";
            this.buffer = code === 0x1b ? ch : "";
          }
          break;

        case "dcs":
          this.buffer += ch;
          if (code === 0x1b) {
            this.state = "dcs_esc";
          } else if (this.buffer.length > MAX_RESPONSE_SEQUENCE_LEN) {
            hasHumanInput = true;
            this.state = "ground";
            this.buffer = "";
          }
          break;

        case "dcs_esc":
          this.buffer += ch;
          if (ch === "\\") {
            if (!AUTOMATIC_DCS_RESPONSE_PATTERN.test(this.buffer)) {
              hasHumanInput = true;
            }
            this.state = "ground";
            this.buffer = "";
          } else {
            hasHumanInput = true;
            this.state = code === 0x1b ? "esc" : "ground";
            this.buffer = code === 0x1b ? ch : "";
          }
          break;
      }
    }

    // In Lens, a standalone "\x1b" chunk is an Escape keypress (engine query replies always
    // start with at least "\x1b[" / "\x1b]" / "\x1bP").
    if (this.state === "esc") {
      hasHumanInput = true;
      this.state = "ground";
      this.buffer = "";
    }

    return hasHumanInput;
  }

  reset(): void {
    this.state = "ground";
    this.buffer = "";
  }
}

function isViewElementFocused(container: HTMLElement): boolean {
  const doc = container.ownerDocument;
  if (!doc.hasFocus()) return false;
  const active = doc.activeElement;
  return Boolean(active && container.contains(active));
}

function measureEngineFit(
  engine: TerminalEngineAdapter,
  container: HTMLElement,
  allowResizeToFitFallback: boolean,
): TerminalFitResult | null {
  const size = {
    width: container.clientWidth,
    height: container.clientHeight,
  };
  if (engine.measureFit) return engine.measureFit(size);
  return allowResizeToFitFallback ? engine.resizeToFit(size) : null;
}

export type TerminalSessionHandle = {
  host: HTMLElement;
  release(): void;
  onError(listener: ErrorListener): () => void;
  onExit(listener: (exit: TerminalExit) => void): () => void;
  onStatus(listener: (status: TerminalSessionStatus) => void): () => void;
  error(): string | null;
};

type OperatorShellView = Readonly<{
  surfaceId: string;
  isActive(): boolean;
}>;

type OperatorShellFocusIntent = Readonly<{
  bind(view: TerminalView, key: string, surfaceId: string): boolean;
  take(view: TerminalView): boolean;
  release(view: TerminalView): void;
  cancel(): void;
}>;

/**
 * One attach to a terminal endpoint's PTY. A pty has ONE winsize, so viewers follow
 * latest-active viewer ownership:
 *
 * - connections are shared by default; a provider can give late views a fresh source attachment;
 *   each view forwards input only through its own connection lifetime;
 * - each pane gets its OWN engine (a `TerminalView`) so multiple panes render + interact
 *   independently;
 * - the GRID SIZE is the pty's authoritative size. Endpoints that grant `resizePty` let the
 *   latest-active focused view drive the pty (fit on focused mount/claim + debounced resize
 *   when active & window-focused -> pty resize); when another viewer (external like tmux or
 *   a sibling Lens pane) resizes the pty, other views demote to `passive` and adopt the
 *   declared size cleanly (clip/pad framing via `terminal.css`, never fighting over winsize);
 * - viewer-only endpoints (no `resizePty`) never mutate the pty: their grid follows the
 *   declared size frames, with a pane fit only as a provisional guess until one arrives.
 */
class TerminalConnectionSession {
  private readonly key: string;
  private binding: TerminalPaneBinding;
  private connection: TerminalConnection | null = null;
  private unsubscribeOutput: (() => void) | null = null;
  private unsubscribeExit: (() => void) | null = null;
  private unsubscribeConnectionError: (() => void) | null = null;
  private exit: TerminalExit | null = null;
  private readonly exitListeners = new Set<(exit: TerminalExit) => void>();
  private status: TerminalSessionStatus = "attaching";
  private readonly statusListeners = new Set<(status: TerminalSessionStatus) => void>();
  private initPromise: Promise<void> | null = null;
  private errorMessage: string | null = null;
  private refCount = 0;
  private disposeTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private cols = DEFAULT_COLS;
  private rows = DEFAULT_ROWS;
  private sizeSettled = false;
  private remoteSized = false;
  private ownsPtySize = false;
  private activeView: TerminalView | null = null;
  private readonly inFlightRequestedSizes: Array<{ cols: number; rows: number }> = [];
  private pendingPtySize: { cols: number; rows: number } | null = null;
  private unsubscribeSize: (() => void) | null = null;
  private readonly replay: ReplayEntry[] = [];
  private replayStartSize: GridSize | null = null;
  private replayTruncated = false;
  private replayChars = 0;
  private liveOnly = false;
  private readonly views = new Set<TerminalView>();
  private readonly mountingViews = new Set<TerminalView>();
  private readonly mountWaiters = new Set<() => void>();

  constructor(
    key: string,
    binding: TerminalPaneBinding,
    private readonly cacheable = true,
    private readonly inheritedFreshConnection = false,
  ) {
    this.key = key;
    this.binding = binding;
  }

  acquire(binding: TerminalPaneBinding, container: HTMLElement, operatorView?: OperatorShellView): TerminalSessionHandle {
    this.binding = binding;
    const view = new TerminalView(this, container, operatorView);
    this.retainView(view);
    const intent = operatorFocusIntents.get(container.ownerDocument);
    if (intent) view.offerOperatorFocus(this.key, intent);
    if (this.errorMessage) view.fail(this.errorMessage);
    else void view.mount();
    return view.handle();
  }

  offerOperatorFocus(intent: OperatorShellFocusIntent): void {
    for (const view of [...this.views, ...this.mountingViews]) {
      view.offerOperatorFocus(this.key, intent);
    }
  }

  hasLiveOperatorAttachment(): boolean {
    return !this.disposed && !this.hasEnded() && !!this.connection?.operatorShellAttachId;
  }

  private retainView(view: TerminalView): void {
    this.refCount += 1;
    this.cancelDisposeTimer();
    this.mountingViews.add(view);
  }

  prefersFreshConnection(): boolean {
    return this.inheritedFreshConnection || this.connection?.replayStrategy === "fresh-connection";
  }

  forceDispose(): void {
    this.dispose();
  }

  hasEnded(): boolean {
    return this.exit !== null || this.errorMessage !== null;
  }

  operatorShellAttachmentId(surfaceId: string): string | undefined {
    if (this.disposed || this.hasEnded() || !this.connection?.operatorShellAttachId) return;
    for (const view of this.views) {
      if (view.isOperatorViewActive(surfaceId)) return this.connection.operatorShellAttachId;
    }
  }

  get writable(): boolean {
    return !this.exit && Boolean(this.binding.endpoint.writable);
  }

  onExit(listener: (exit: TerminalExit) => void): () => void {
    this.exitListeners.add(listener);
    if (this.exit) listener(this.exit);
    return () => this.exitListeners.delete(listener);
  }

  onStatus(listener: (status: TerminalSessionStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => this.statusListeners.delete(listener);
  }

  currentStatus(): TerminalSessionStatus {
    return this.status;
  }

  private setStatus(status: TerminalSessionStatus): void {
    if (this.status === status) return;
    this.status = status;
    for (const view of new Set([...this.views, ...this.mountingViews])) view.notifyStatus(status);
    for (const listener of [...this.statusListeners]) listener(status);
  }

  gridSize(): GridSize {
    return { cols: this.cols, rows: this.rows };
  }

  replayGridSize(): GridSize {
    return this.replayStartSize ?? this.gridSize();
  }

  replayTo(view: TerminalView): void {
    const { cols, rows } = this.replayGridSize();
    view.resizeEngine(cols, rows);
    for (const entry of this.replay) {
      if ("data" in entry) view.writeHistory(entry.data);
      else view.resizeEngine(entry.cols, entry.rows);
    }
  }

  recoverySessionFor(view: TerminalView): TerminalConnectionSession | null {
    if (this.liveOnly) return null;
    if (this.prefersFreshConnection()) {
      const fresh = new TerminalConnectionSession(this.key, this.binding, false, true);
      fresh.cols = this.cols;
      fresh.rows = this.rows;
      // Rebuild the viewer at the source size. Only the normal pane resize path
      // can drive the PTY, and the new attachment will send its current size first.
      fresh.sizeSettled = true;
      freshSessions.add(fresh);
      this.releaseView(view, true);
      fresh.retainView(view);
      return fresh;
    }
    if (this.replayTruncated) return null;
    this.unregisterView(view);
    this.mountingViews.add(view);
    return this;
  }

  /** Whether this endpoint lets our panes drive the pty winsize (tmux-client resizer). */
  get drivesPty(): boolean {
    return this.binding.endpoint.resizePty === true;
  }

  isActiveView(view: TerminalView): boolean {
    return (
      this.drivesPty &&
      this.activeView === view &&
      endpointActiveViews.get(this.key) === view
    );
  }

  hasPtyOwnership(): boolean {
    return this.ownsPtySize;
  }

  /**
   * For viewer-only endpoints (no `resizePty`), the first mounted view fits its container once
   * as a provisional grid until the endpoint declares the authoritative size (adoptPtySize).
   */
  settleSizeFrom(engine: TerminalEngineAdapter, container: HTMLElement): void {
    if (this.drivesPty || this.sizeSettled || this.remoteSized) return;
    const fit = measureEngineFit(engine, container, true);
    if (!fit || fit.cols <= 0 || fit.rows <= 0) return;
    this.sizeSettled = true;
    this.cols = fit.cols;
    this.rows = fit.rows;
  }

  /**
   * Claim latest-active PTY size ownership for `view` (across all views/sessions sharing the
   * same `endpointKey`). Demotes any previously active view to `passive` and drives the PTY
   * to `view`'s fitted dimensions if needed.
   */
  claimActiveView(
    view: TerminalView,
    engine: TerminalEngineAdapter,
    container: HTMLElement,
  ): void {
    if (!this.drivesPty || this.disposed) return;

    const fit = measureEngineFit(engine, container, true);
    if (!fit || fit.cols <= 0 || fit.rows <= 0) return;

    claimGeneration += 1;
    const previous = endpointActiveViews.get(this.key);
    if (previous && previous !== view && !previous.sharesSessionWith(this)) {
      previous.demoteFromEndpoint();
    }
    endpointActiveViews.set(this.key, view);
    this.activeView = view;
    for (const member of this.views) {
      if (member !== view) member.setViewerState("passive");
    }
    for (const member of this.mountingViews) {
      if (member !== view) member.setViewerState("passive");
    }
    view.setViewerState("active");

    this.sizeSettled = true;
    const target = this.targetPtySize();
    const needsPtyResize =
      !this.ownsPtySize || fit.cols !== target.cols || fit.rows !== target.rows;
    this.ownsPtySize = true;
    if (!this.remoteSized) {
      this.applyGridSize(fit.cols, fit.rows);
    }
    if (needsPtyResize) {
      this.sendPtyResize(fit.cols, fit.rows);
    }
  }

  demoteView(view: TerminalView): void {
    if (!this.drivesPty) return;
    if (endpointActiveViews.get(this.key) === view) {
      endpointActiveViews.delete(this.key);
    }
    if (this.activeView === view) {
      this.demoteSessionToPassive();
      return;
    }
    view.setViewerState("passive");
  }

  private demoteSessionToPassive(): void {
    this.ownsPtySize = false;
    this.inFlightRequestedSizes.length = 0;
    this.pendingPtySize = null;
    if (this.activeView && endpointActiveViews.get(this.key) === this.activeView) {
      endpointActiveViews.delete(this.key);
    }
    this.activeView = null;
    for (const view of this.views) view.setViewerState("passive");
    for (const view of this.mountingViews) view.setViewerState("passive");
  }

  /**
   * The active, focused pane was resized (debounced): re-fit and drive the pty to match.
   * Passive or unfocused views never drive the pty.
   */
  driveResizeFrom(
    view: TerminalView,
    engine: TerminalEngineAdapter,
    container: HTMLElement,
  ): void {
    if (!this.drivesPty || !this.isActiveView(view)) return;
    if (!view.host.ownerDocument.hasFocus()) return;
    const fit = measureEngineFit(engine, container, true);
    if (!fit || fit.cols <= 0 || fit.rows <= 0) return;
    const target = this.targetPtySize();
    if (this.ownsPtySize && fit.cols === target.cols && fit.rows === target.rows) return;
    this.ownsPtySize = true;
    if (!this.remoteSized) {
      this.applyGridSize(fit.cols, fit.rows);
    }
    this.sendPtyResize(fit.cols, fit.rows);
  }

  /**
   * Adopt an endpoint-declared pty size (sent on attach and after ANY viewer resizes).
   * Always authoritative — echoes matching our in-flight requests (or matching our already
   * owned size) confirm ownership, while any different size from another viewer demotes
   * this session to `passive`.
   */
  private adoptPtySize(cols: number, rows: number): void {
    if (cols <= 0 || rows <= 0) return;
    this.remoteSized = true;
    if (!this.drivesPty) {
      this.applyGridSize(cols, rows);
      return;
    }
    if (this.pendingPtySize) {
      // Pre-flush daemon size arrived during attach/start before our queued initial resize
      // was flushed. Let the initial screen snapshot parse at this size without demoting.
      this.applyGridSize(cols, rows);
      return;
    }
    if (this.ownsPtySize) {
      const matchIndex = this.inFlightRequestedSizes.findIndex(
        (size) => size.cols === cols && size.rows === rows,
      );
      if (matchIndex !== -1) {
        this.inFlightRequestedSizes.splice(0, matchIndex + 1);
        this.applyGridSize(cols, rows);
        return;
      }
    }
    this.demoteSessionToPassive();
    this.applyGridSize(cols, rows);
  }

  private applyGridSize(cols: number, rows: number): void {
    if (cols === this.cols && rows === this.rows) return;
    if (this.replayStartSize) this.bufferReplay({ cols, rows });
    this.cols = cols;
    this.rows = rows;
    for (const view of this.views) view.resizeEngine(cols, rows);
  }

  private targetPtySize(): GridSize {
    const lastInFlight =
      this.inFlightRequestedSizes.length > 0
        ? this.inFlightRequestedSizes[this.inFlightRequestedSizes.length - 1]
        : undefined;
    return this.pendingPtySize ?? lastInFlight ?? { cols: this.cols, rows: this.rows };
  }

  /** Queue a pty resize; sent immediately when connected, else flushed on connect. */
  private sendPtyResize(cols: number, rows: number): void {
    this.pendingPtySize = { cols, rows };
    this.flushPendingPtyResize();
  }

  private flushPendingPtyResize(): void {
    if (!this.drivesPty || !this.connection || !this.pendingPtySize) return;
    const { cols, rows } = this.pendingPtySize;
    this.pendingPtySize = null;
    const requested = { cols, rows };
    this.inFlightRequestedSizes.push(requested);
    if (this.inFlightRequestedSizes.length > 16) {
      this.inFlightRequestedSizes.splice(0, this.inFlightRequestedSizes.length - 16);
    }
    // When the backend owns authoritative PTY sizing (`remoteSized`), keep the
    // grid at the daemon's current size while in-flight bytes finish streaming;
    // `adoptPtySize` applies the new size in lockstep when `onSize` echoes.
    if (!this.remoteSized) {
      this.applyGridSize(cols, rows);
    }
    try {
      void Promise.resolve(this.connection.resize(cols, rows)).catch(() => {
        const idx = this.inFlightRequestedSizes.indexOf(requested);
        if (idx !== -1) this.inFlightRequestedSizes.splice(idx, 1);
      });
    } catch {
      const idx = this.inFlightRequestedSizes.indexOf(requested);
      if (idx !== -1) this.inFlightRequestedSizes.splice(idx, 1);
    }
  }

  registerView(view: TerminalView): Promise<void> | null {
    this.views.add(view);
    this.mountingViews.delete(view);
    this.notifyMountsSettled();
    if (!this.initPromise && !this.connection && !this.errorMessage) {
      this.initPromise = this.initialize();
    }
    return this.initPromise;
  }

  unregisterView(view: TerminalView): void {
    this.views.delete(view);
    this.mountingViews.delete(view);
    if (endpointActiveViews.get(this.key) === view) {
      endpointActiveViews.delete(this.key);
    }
    if (this.activeView === view || !this.views.size) {
      this.demoteSessionToPassive();
    }
    view.setViewerState("passive");
    this.notifyMountsSettled();
  }

  private notifyMountsSettled(): void {
    if (this.mountingViews.size && !this.disposed) return;
    for (const resolve of this.mountWaiters) resolve();
    this.mountWaiters.clear();
  }

  private async waitForMountedViews(): Promise<void> {
    while (this.mountingViews.size && !this.disposed) {
      await new Promise<void>((resolve) => this.mountWaiters.add(resolve));
    }
  }

  writeInput(data: string): void {
    if (!this.writable) return;
    void this.connection?.write(data);
  }

  private async initialize(): Promise<void> {
    try {
      // The first authoritative paint goes straight into ready engines, never through an
      // evictable replay ring while WASM loads. No attachment is reserved before a view exists.
      await this.waitForMountedViews();
      if (this.disposed || !this.views.size) return;
      this.setStatus("attaching");
      const deadline = Date.now() + attachTimeoutMs;
      const connection = await withAttachTimeout(
        connectTerminalEndpoint(this.binding.endpoint),
        attachTimeoutMs,
        "Timed out attaching to terminal. Click Retry to try again.",
        (lateConnection) => closeConnection(lateConnection),
      );
      if (this.disposed) {
        closeConnection(connection);
        return;
      }
      this.connection = connection;
      this.liveOnly = connection.replayStrategy === "live-only";
      // Subscribe size BEFORE output: the daemon declares the pty size ahead of the screen
      // snapshot, and the snapshot must paint onto a grid of that size.
      this.unsubscribeSize =
        connection.onSize?.((size) => this.adoptPtySize(size.cols, size.rows)) ?? null;
      this.unsubscribeOutput = connection.onOutput((data, meta) =>
        this.broadcast(data, meta?.history === true),
      );
      this.unsubscribeConnectionError =
        connection.onError?.((message) => {
          if (this.disposed || this.errorMessage) return;
          this.setError(message);
        }) ?? null;
      this.unsubscribeExit = connection.onExit?.((exit) => {
        if (this.exit) return;
        this.exit = exit;
        for (const listener of this.exitListeners) listener(exit);
      }) ?? null;
      if (this.disposed || this.errorMessage) {
        this.unsubscribeOutput?.();
        this.unsubscribeOutput = null;
        this.unsubscribeExit?.();
        this.unsubscribeExit = null;
        this.unsubscribeConnectionError?.();
        this.unsubscribeConnectionError = null;
        this.unsubscribeSize?.();
        this.unsubscribeSize = null;
        this.connection = null;
        closeConnection(connection);
        return;
      }
      if (connection.start) {
        // Only deferred sources can wait for joining engines. Eager providers must already
        // have their listeners installed while those engines finish loading.
        await this.waitForMountedViews();
        if (this.disposed) return;
        if (this.liveOnly && this.views.size === 0) {
          // Approval may still be waiting to be consumed. A closed pane
          // must never become a background launch when attachment resolves.
          if (sessions.get(this.key) === this) sessions.delete(this.key);
          this.dispose();
          return;
        }
        const remainingMs = Math.max(1, deadline - Date.now());
        await withAttachTimeout(
          connection.start(),
          remainingMs,
          "Timed out waiting for terminal stream to become ready. Click Retry to try again.",
        );
      }
      if (this.disposed) return;
      if (!this.errorMessage) this.setStatus("connected");
      this.flushPendingPtyResize();
      for (const view of this.views) view.focusOperatorIfReady();
    } catch (error) {
      if (this.disposed) return;
      this.unsubscribeOutput?.();
      this.unsubscribeOutput = null;
      this.unsubscribeExit?.();
      this.unsubscribeExit = null;
      this.unsubscribeConnectionError?.();
      this.unsubscribeConnectionError = null;
      this.unsubscribeSize?.();
      this.unsubscribeSize = null;
      const failed = this.connection;
      this.connection = null;
      if (failed) closeConnection(failed);
      this.setError(error instanceof Error ? error.message : String(error));
    } finally {
      this.initPromise = null;
    }
  }

  private broadcast(data: OutputChunk, history = false): void {
    if (this.status === "attaching" && !this.errorMessage) {
      this.setStatus("connected");
    }
    if (!this.liveOnly) this.bufferReplay({ data });
    for (const view of this.views) {
      if (history) view.writeHistory(data);
      else view.write(data);
    }
  }

  private bufferReplay(entry: ReplayEntry): void {
    this.replayStartSize ??= this.gridSize();
    this.replay.push(entry);
    this.replayChars += replayCost(entry);
    while (this.replayChars > OUTPUT_REPLAY_MAX_CHARS && this.replay.length > 1) {
      const dropped = this.replay.shift()!;
      this.replayChars -= replayCost(dropped);
      if ("data" in dropped) this.replayTruncated = true;
      else this.replayStartSize = dropped;
    }
  }

  releaseView(view: TerminalView, immediately = false): void {
    this.unregisterView(view);
    this.refCount = Math.max(0, this.refCount - 1);
    if (this.disposed || this.refCount > 0) return;
    // The native PTY retains its output and stays running; only its last
    // session drawer's attachment ends. Transport caching must not extend a visit.
    if (immediately || !this.cacheable || this.liveOnly || localSessionShellKey(this.binding)) {
      if (sessions.get(this.key) === this) sessions.delete(this.key);
      this.dispose();
      return;
    }
    this.disposeTimer = setTimeout(() => {
      const current = sessions.get(this.key);
      if (current !== this || this.refCount > 0) return;
      sessions.delete(this.key);
      this.dispose();
    }, DEFAULT_DISPOSE_TTL_MS);
  }

  private cancelDisposeTimer(): void {
    if (!this.disposeTimer) return;
    clearTimeout(this.disposeTimer);
    this.disposeTimer = null;
  }

  private setError(message: string): void {
    this.errorMessage = message;
    this.setStatus("error");
    for (const view of new Set([...this.views, ...this.mountingViews])) view.fail(message);
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.notifyMountsSettled();
    freshSessions.delete(this);
    this.cancelDisposeTimer();
    this.unsubscribeOutput?.();
    this.unsubscribeOutput = null;
    this.unsubscribeExit?.();
    this.unsubscribeExit = null;
    this.unsubscribeConnectionError?.();
    this.unsubscribeConnectionError = null;
    this.exitListeners.clear();
    this.statusListeners.clear();
    this.unsubscribeSize?.();
    this.unsubscribeSize = null;
    for (const view of new Set([...this.views, ...this.mountingViews])) view.dispose();
    this.views.clear();
    this.mountingViews.clear();
    const connection = this.connection;
    this.connection = null;
    if (connection) closeConnection(connection);
  }
}

function closeConnection(connection: TerminalConnection): void {
  try {
    void Promise.resolve(connection.close()).catch(() => undefined);
  } catch {
    // The reader has already been retired locally.
  }
}

function replayCost(entry: ReplayEntry): number {
  if (!("data" in entry)) return 1;
  const { data } = entry;
  return Math.max(1, typeof data === "string" ? data.length : data.byteLength);
}

/**
 * One pane's own render of a shared terminal. Owns its engine + host DOM; the container
 * scrolls (terminal.css) on pure-viewer endpoints, while `drivesPty` endpoints mark views
 * `data-viewer-state="active" | "passive"` so only the latest-active focused viewer drives
 * the PTY and passive views clip/pad cleanly.
 */
class TerminalView {
  readonly host: HTMLElement;
  private engine: TerminalEngineAdapter | null = null;
  private disposed = false;
  private faultQueued = false;
  private recoveryPhase: RecoveryPhase = "idle";
  private mountGeneration = 0;
  private lastRecoveryAt = -Infinity;
  private replaying = false;
  private errorMessage: string | null = null;
  private readonly errorListeners = new Set<ErrorListener>();
  private statusState: TerminalSessionStatus = "attaching";
  private readonly statusListeners = new Set<(status: TerminalSessionStatus) => void>();
  private resizeObserver: ResizeObserver | null = null;
  private resizeDebounce: ReturnType<typeof setTimeout> | null = null;
  private mountStartGeneration = 0;
  private pendingClaimGeneration: number | null = null;
  private operatorFocusIntent: OperatorShellFocusIntent | null = null;
  private deferredResizeWhileUnfocused = false;
  private readonly inputClassifier = new TerminalInputActivityClassifier();
  // T-1909: Yield large terminal output bursts in ~6 ms main-thread slices
  // with bounded byte backpressure so heavy PTY bursts never starve typing.
  private pendingOps: Array<
    | { kind: "write"; data: OutputChunk; history: boolean; bytes: number }
    | { kind: "resize"; cols: number; rows: number }
  > = [];
  private pendingBytes = 0;
  private drainScheduled = false;
  private writeGeneration = 0;

  private get recovering(): boolean {
    return this.recoveryPhase !== "idle";
  }

  constructor(
    private session: TerminalConnectionSession,
    private readonly container: HTMLElement,
    private readonly operatorView?: OperatorShellView,
  ) {
    this.host = document.createElement("div");
    this.host.className = "terminal-pane-host wterm";
    this.statusState = this.session.currentStatus();
    if (this.session.drivesPty) {
      this.mountStartGeneration = claimGeneration;
      this.setViewerState("passive");
      this.container.addEventListener("pointerdown", this.handlePointerDown);
      this.container.addEventListener("focusin", this.handleFocusIn);
      this.host.ownerDocument.addEventListener("focusin", this.handleDocumentFocusIn, true);
      this.host.ownerDocument.defaultView?.addEventListener("focus", this.handleWindowFocus);
      this.host.ownerDocument.defaultView?.addEventListener("blur", this.handleWindowBlur);
    }
    container.append(this.host);
  }

  handle(): TerminalSessionHandle {
    return {
      host: this.host,
      error: () => this.errorMessage,
      onError: (listener) => {
        this.errorListeners.add(listener);
        listener(this.errorMessage);
        return () => this.errorListeners.delete(listener);
      },
      onExit: (listener) => this.session.onExit(listener),
      onStatus: (listener) => {
        this.statusListeners.add(listener);
        listener(this.statusState);
        return () => this.statusListeners.delete(listener);
      },
      release: () => this.dispose(),
    };
  }

  sharesSessionWith(session: TerminalConnectionSession): boolean {
    return this.session === session;
  }

  isOperatorViewActive(surfaceId: string): boolean {
    return !this.disposed && !this.recovering && !this.faultQueued && this.container.isConnected &&
      this.operatorView?.surfaceId === surfaceId && this.operatorView.isActive();
  }

  offerOperatorFocus(key: string, intent: OperatorShellFocusIntent): void {
    const surfaceId = this.operatorView?.surfaceId;
    if (!surfaceId || !this.isOperatorViewActive(surfaceId) || !intent.bind(this, key, surfaceId)) return;
    this.operatorFocusIntent = intent;
    this.focusOperatorIfReady();
  }

  focusOperatorIfReady(): void {
    const intent = this.operatorFocusIntent;
    if (!intent || !this.engine || !this.session.hasLiveOperatorAttachment()) return;
    this.operatorFocusIntent = null;
    const surfaceId = this.operatorView?.surfaceId;
    if (!surfaceId || !this.isOperatorViewActive(surfaceId)) {
      intent.release(this);
      return;
    }
    if (intent.take(this)) this.engine.focus();
  }

  setViewerState(state: ViewerState): void {
    if (!this.session.drivesPty) return;
    this.host.dataset.viewerState = state;
  }

  demoteFromEndpoint(): void {
    this.session.demoteView(this);
  }

  private readonly handlePointerDown = (): void => {
    if (this.disposed || !this.session.drivesPty) return;
    if (!this.engine) {
      claimGeneration += 1;
      this.pendingClaimGeneration = claimGeneration;
      return;
    }
    this.claimActive(true);
  };

  private readonly handleFocusIn = (): void => {
    if (this.disposed || !this.session.drivesPty) return;
    if (!this.engine) {
      claimGeneration += 1;
      this.pendingClaimGeneration = claimGeneration;
      return;
    }
    this.claimActive(true);
  };

  private readonly handleDocumentFocusIn = (event: FocusEvent): void => {
    if (this.disposed || this.engine || !this.session.drivesPty) return;
    const target = event.target;
    if (target instanceof Node && this.container.contains(target)) return;
    claimGeneration += 1;
    this.pendingClaimGeneration = null;
  };

  private readonly handleWindowFocus = (): void => {
    if (this.disposed || !this.session.drivesPty) return;
    const active = this.host.ownerDocument.activeElement;
    if (!active || !this.container.contains(active)) return;
    if (!this.engine) {
      claimGeneration += 1;
      this.pendingClaimGeneration = claimGeneration;
      return;
    }
    this.claimActive(true);
  };

  private readonly handleWindowBlur = (): void => {
    if (this.disposed || !this.session.drivesPty) return;
    claimGeneration += 1;
    this.pendingClaimGeneration = null;
  };

  private handleInput(data: string): void {
    if (this.disposed || !this.engine || !this.session.drivesPty || !this.session.writable) return;
    // Automatic terminal query replies (single, coalesced batches like CPR+DA, or chunked
    // replies) are protocol transport, not human viewer activity, and an unfocused/passive pane
    // must never steal PTY geometry on onData.
    if (!this.inputClassifier.classifyChunk(data)) return;
    if (!isViewElementFocused(this.container)) return;
    if (
      this.session.isActiveView(this) &&
      this.session.hasPtyOwnership() &&
      !this.deferredResizeWhileUnfocused
    ) {
      return;
    }
    this.claimActive();
  }

  private claimActive(forceMeasure = false): void {
    if (this.disposed || this.faultQueued || this.recovering || !this.engine || !this.session.drivesPty) return;
    if (
      !forceMeasure &&
      this.session.isActiveView(this) &&
      this.session.hasPtyOwnership() &&
      !this.deferredResizeWhileUnfocused
    ) {
      return;
    }
    this.deferredResizeWhileUnfocused = false;
    this.session.claimActiveView(this, this.engine, this.container);
  }

  async mount(): Promise<void> {
    const mountGen = ++this.mountGeneration;
    const { cols, rows } = this.session.replayGridSize();
    const streamMode = this.recoveryPhase === "safe-redraw" ? "safe-redraw" : "normal";
    try {
      const { createWtermGhosttyAdapter } = await import("./engine/wtermGhosttyAdapter");
      if (this.disposed || this.mountGeneration !== mountGen) return;
      const engine = await createWtermGhosttyAdapter(this.host, {
        cols,
        rows,
        autoResize: false,
        writable: this.session.writable,
        ...(this.operatorView ? { preventInitialFocus: true } : {}),
        ...(streamMode === "safe-redraw" ? { streamMode } : {}),
        onData: (data) => {
          // WTerm sends human keys and protocol replies through the same callback.
          if (this.disposed || this.faultQueued || this.replaying || this.recovering) return;
          this.handleInput(data);
          this.session.writeInput(data);
        },
        onTitle: () => undefined,
        onError: (error) => this.handleEngineError(error, false),
      });
      if (this.disposed || this.mountGeneration !== mountGen) {
        engine.dispose();
        return;
      }
      this.engine = engine;
      this.host.ownerDocument.removeEventListener("focusin", this.handleDocumentFocusIn, true);
      if (!this.recovering) {
        if (this.session.drivesPty) {
          const claimStillCurrent =
            (this.pendingClaimGeneration ?? this.mountStartGeneration) === claimGeneration;
          this.pendingClaimGeneration = null;
          const doc = this.host.ownerDocument;
          const focusedElsewhere =
            doc.activeElement instanceof HTMLElement &&
            doc.activeElement !== doc.body &&
            !this.container.contains(doc.activeElement);
          if (doc.hasFocus() && claimStillCurrent && !focusedElsewhere) {
            this.session.claimActiveView(this, engine, this.container);
          }
        } else {
          this.session.settleSizeFrom(engine, this.container);
        }
      }
      // Replay and subscribe in the same turn so live output cannot be missed or doubled.
      this.replaying = true;
      this.session.replayTo(this);
      this.replaying = false;
      if (this.faultQueued || this.mountGeneration !== mountGen) return;
      const readiness = this.session.registerView(this);
      // Fresh attachments can deliver output during start(), before readiness is confirmed.
      if (this.recovering && readiness) await readiness;
      if (this.disposed || this.faultQueued || this.mountGeneration !== mountGen) return;
      // Fence recovery exit on any deferred WTerm paint scheduled by the restored screen
      // so a first post-readiness paint fault can escalate once to safe-redraw and input/
      // resize stay muted through the entire recovery boundary.
      const pendingPaint = this.recovering ? engine.waitForPendingPaint?.() : undefined;
      if (pendingPaint) await pendingPaint;
      if (this.disposed || this.faultQueued || this.mountGeneration !== mountGen) return;
      this.recoveryPhase = "idle";
    } catch (error) {
      this.replaying = false;
      if (this.mountGeneration !== mountGen) return;
      this.handleEngineError(error, !this.engine);
      return;
    }
    this.focusOperatorIfReady();
    // Panes that may drive the pty watch their own geometry (debounced — a drag emits a
    // burst). Viewer panes install no observer: their resize is a viewport scroll only.
    if (!this.resizeObserver && this.session.drivesPty && typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => this.scheduleDriveResize());
      this.resizeObserver.observe(this.container);
    }
  }

  private handleEngineError(error: unknown, fromMountInit = false): void {
    if (this.disposed || this.faultQueued) return;
    this.operatorFocusIntent?.release(this);
    this.operatorFocusIntent = null;
    this.faultQueued = true;
    this.mountGeneration += 1;
    if (this.resizeDebounce) clearTimeout(this.resizeDebounce);
    this.resizeDebounce = null;
    // Let WTerm/IPC unwind before detaching listeners or destroying the engine.
    queueMicrotask(() => {
      if (this.disposed) return;
      this.disposeEngine();
      const now = performance.now();
      let nextPhase: RecoveryPhase | null = null;
      if (
        this.recoveryPhase === "idle" &&
        now - this.lastRecoveryAt >= RENDER_RECOVERY_COOLDOWN_MS
      ) {
        nextPhase = "standard";
      } else if (this.recoveryPhase === "standard" && !fromMountInit) {
        // A renderer fault during standard recovery means the restored snapshot itself
        // triggered a Ghostty trap; escalate once to safe-redraw mode before failing closed.
        nextPhase = "safe-redraw";
      }
      const recovery = nextPhase ? this.session.recoverySessionFor(this) : null;
      if (!nextPhase || !recovery) {
        const detail = error instanceof Error ? error.message : String(error);
        this.fail(`Terminal screen recovery failed: ${detail}`);
        return;
      }
      if (nextPhase === "standard") {
        this.lastRecoveryAt = now;
      }
      this.session = recovery;
      this.recoveryPhase = nextPhase;
      this.faultQueued = false;
      void this.mount();
    });
  }

  private scheduleDriveResize(): void {
    if (this.disposed || this.faultQueued || this.recovering) return;
    if (this.resizeDebounce) clearTimeout(this.resizeDebounce);
    this.resizeDebounce = setTimeout(() => {
      this.resizeDebounce = null;
      if (this.disposed || this.faultQueued || this.recovering || !this.engine) return;
      if (!this.session.isActiveView(this)) return;
      if (!this.host.ownerDocument.hasFocus()) {
        this.deferredResizeWhileUnfocused = true;
        return;
      }
      this.deferredResizeWhileUnfocused = false;
      this.session.driveResizeFrom(this, this.engine, this.container);
    }, 250);
  }

  private writeImmediate(data: OutputChunk, history: boolean): void {
    if (this.faultQueued || !this.engine) return;
    if (!history) {
      this.engine.write(data);
      return;
    }
    const wasReplaying = this.replaying;
    this.replaying = true;
    try {
      if (this.engine.writeHistory) this.engine.writeHistory(data);
      else this.engine.write(data);
    } finally {
      this.replaying = wasReplaying;
    }
  }

  private enqueueOutput(data: OutputChunk, history: boolean): void {
    if (this.disposed || this.faultQueued || !this.engine) return;
    const totalBytes = typeof data === "string" ? data.length : data.byteLength;
    if (totalBytes === 0) return;

    // Small interactive writes stay zero-latency when no burst is queued.
    if (this.pendingOps.length === 0 && totalBytes <= 4096) {
      this.writeImmediate(data, history);
      return;
    }

    const SLICE_CHUNK_BYTES = 4096;
    const COALESCE_OPS_THRESHOLD = 512;
    if (typeof data === "string") {
      let offset = 0;
      while (offset < data.length) {
        let end = Math.min(data.length, offset + SLICE_CHUNK_BYTES);
        if (end < data.length) {
          const code = data.charCodeAt(end - 1);
          if (code >= 0xd800 && code <= 0xdbff) end -= 1;
        }
        const piece = data.slice(offset, end);
        this.pendingOps.push({ kind: "write", data: piece, history, bytes: piece.length });
        this.pendingBytes += piece.length;
        offset = end;
      }
    } else {
      for (let offset = 0; offset < data.byteLength; offset += SLICE_CHUNK_BYTES) {
        const piece = data.subarray(offset, Math.min(data.byteLength, offset + SLICE_CHUNK_BYTES));
        this.pendingOps.push({ kind: "write", data: piece, history, bytes: piece.byteLength });
        this.pendingBytes += piece.byteLength;
      }
    }

    // Lossless backpressure coalescing: never drop queued terminal output.
    // When burst queues grow past COALESCE_OPS_THRESHOLD, merge adjacent writes
    // sharing the same history flag & representation (preserving every resize
    // barrier) and drain in 4 KiB slices inside drainWriteSlice.
    if (this.pendingOps.length >= COALESCE_OPS_THRESHOLD) {
      this.coalescePendingWrites();
    }

    this.scheduleWriteDrain();
  }

  private coalescePendingWrites(): void {
    const compacted: typeof this.pendingOps = [];
    let i = 0;
    while (i < this.pendingOps.length) {
      const first = this.pendingOps[i]!;
      if (first.kind !== "write") {
        compacted.push(first);
        i += 1;
        continue;
      }
      const isStr = typeof first.data === "string";
      const history = first.history;
      let j = i + 1;
      let totalBytes = first.bytes;
      while (j < this.pendingOps.length) {
        const next = this.pendingOps[j]!;
        if (next.kind !== "write" || next.history !== history || (typeof next.data === "string") !== isStr) {
          break;
        }
        totalBytes += next.bytes;
        j += 1;
      }
      if (j === i + 1) {
        compacted.push(first);
      } else if (isStr) {
        let joined = "";
        for (let k = i; k < j; k += 1) {
          joined += (this.pendingOps[k] as { kind: "write"; data: string }).data;
        }
        compacted.push({ kind: "write", data: joined, history, bytes: joined.length });
      } else {
        const merged = new Uint8Array(totalBytes);
        let offset = 0;
        for (let k = i; k < j; k += 1) {
          const buf = (this.pendingOps[k] as { kind: "write"; data: Uint8Array }).data;
          merged.set(buf, offset);
          offset += buf.byteLength;
        }
        compacted.push({ kind: "write", data: merged, history, bytes: merged.byteLength });
      }
      i = j;
    }
    this.pendingOps = compacted;
  }

  private scheduleWriteDrain(): void {
    if (this.drainScheduled || this.disposed || this.faultQueued) return;
    this.drainScheduled = true;
    const gen = this.writeGeneration;
    const run = () => {
      this.drainScheduled = false;
      this.drainWriteSlice(gen);
    };
    const useRaf =
      typeof requestAnimationFrame === "function" &&
      (typeof document === "undefined" || document.visibilityState !== "hidden");
    if (useRaf) {
      requestAnimationFrame(() => run());
    } else {
      setTimeout(run, 0);
    }
  }

  private drainWriteSlice(gen: number): void {
    if (gen !== this.writeGeneration || this.disposed || this.faultQueued || !this.engine) {
      return;
    }
    const SLICE_BUDGET_MS = 4;
    const SLICE_CHUNK_BYTES = 4096;
    const SLICE_MAX_BYTES = 16384;
    const start = typeof performance !== "undefined" ? performance.now() : Date.now();
    let head = 0;
    let drainedBytes = 0;
    while (head < this.pendingOps.length) {
      if (gen !== this.writeGeneration || this.disposed || this.faultQueued || !this.engine) {
        return;
      }
      const op = this.pendingOps[head]!;
      if (op.kind === "resize") {
        head += 1;
        this.engine.resize(op.cols, op.rows);
      } else if (op.bytes > SLICE_CHUNK_BYTES) {
        if (typeof op.data === "string") {
          let end = SLICE_CHUNK_BYTES;
          const code = op.data.charCodeAt(end - 1);
          if (code >= 0xd800 && code <= 0xdbff) end -= 1;
          const chunk = op.data.slice(0, end);
          const rest = op.data.slice(end);
          this.pendingOps[head] = { kind: "write", data: rest, history: op.history, bytes: rest.length };
          this.pendingBytes = Math.max(0, this.pendingBytes - chunk.length);
          drainedBytes += chunk.length;
          this.writeImmediate(chunk, op.history);
        } else {
          const chunk = op.data.subarray(0, SLICE_CHUNK_BYTES);
          const rest = op.data.subarray(SLICE_CHUNK_BYTES);
          this.pendingOps[head] = { kind: "write", data: rest, history: op.history, bytes: rest.byteLength };
          this.pendingBytes = Math.max(0, this.pendingBytes - chunk.byteLength);
          drainedBytes += chunk.byteLength;
          this.writeImmediate(chunk, op.history);
        }
      } else {
        head += 1;
        this.pendingBytes = Math.max(0, this.pendingBytes - op.bytes);
        drainedBytes += op.bytes;
        this.writeImmediate(op.data, op.history);
      }
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (
        head < this.pendingOps.length &&
        (drainedBytes >= SLICE_MAX_BYTES || now - start >= SLICE_BUDGET_MS)
      ) {
        break;
      }
    }
    if (head > 0) {
      this.pendingOps = head >= this.pendingOps.length ? [] : this.pendingOps.slice(head);
    }
    if (this.pendingOps.length > 0 && !this.disposed && !this.faultQueued && this.engine) {
      this.scheduleWriteDrain();
    }
  }

  private clearPendingWrites(): void {
    this.writeGeneration += 1;
    this.pendingOps = [];
    this.pendingBytes = 0;
    this.drainScheduled = false;
  }

  write(data: OutputChunk): void {
    this.enqueueOutput(data, false);
  }

  /** Paint historical output: never let its query replies reach the PTY. */
  writeHistory(data: OutputChunk): void {
    this.enqueueOutput(data, true);
  }

  /** Re-size this view's grid to the (endpoint-declared) pty size. Viewport semantics stay. */
  resizeEngine(cols: number, rows: number): void {
    if (this.faultQueued || !this.engine) return;
    if (this.pendingOps.length > 0) {
      this.pendingOps.push({ kind: "resize", cols, rows });
      this.scheduleWriteDrain();
      return;
    }
    this.engine.resize(cols, rows);
  }

  notifyStatus(status: TerminalSessionStatus): void {
    if (this.disposed || this.statusState === status) return;
    this.statusState = status;
    for (const listener of [...this.statusListeners]) listener(status);
  }

  fail(message: string): void {
    this.errorMessage = message;
    this.dispose();
    for (const listener of this.errorListeners) listener(message);
    this.errorListeners.clear();
  }

  private disposeEngine(): void {
    this.clearPendingWrites();
    this.inputClassifier.reset();
    const engine = this.engine;
    this.engine = null;
    try {
      engine?.dispose();
    } catch {
      // Even a broken renderer teardown must not keep its DOM or prevent recovery.
    } finally {
      this.host.replaceChildren();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearPendingWrites();
    this.operatorFocusIntent?.release(this);
    this.operatorFocusIntent = null;
    if (this.resizeDebounce) clearTimeout(this.resizeDebounce);
    this.resizeDebounce = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.container.removeEventListener("pointerdown", this.handlePointerDown);
    this.container.removeEventListener("focusin", this.handleFocusIn);
    this.host.ownerDocument.removeEventListener("focusin", this.handleDocumentFocusIn, true);
    this.statusListeners.clear();
    this.host.ownerDocument.defaultView?.removeEventListener("focus", this.handleWindowFocus);
    this.host.ownerDocument.defaultView?.removeEventListener("blur", this.handleWindowBlur);
    this.session.releaseView(this);
    this.disposeEngine();
    this.host.remove();
  }
}

const sessions = new Map<string, TerminalConnectionSession>();
const freshSessions = new Set<TerminalConnectionSession>();
const endpointActiveViews = new Map<string, TerminalView>();
const connectionVersions = new Map<string, { version: number; listeners: Set<() => void> }>();
const operatorFocusIntents = new WeakMap<Document, OperatorShellFocusIntent>();
let claimGeneration = 0;

/**
 * Capture during the explicit Shell/Run click, before async work. When a drawer opens,
 * only its first matching view can consume the intent, and only while the original
 * keyboard focus and action visit are still current. Passive mounts have no intent.
 */
export function captureOperatorShellFocus(doc: Document) {
  operatorFocusIntents.get(doc)?.cancel();
  const original = doc.activeElement;
  let stopped = false;
  let target: { key: string; surfaceId: string; isCurrent(): boolean } | null = null;
  let view: TerminalView | null = null;
  const cancel = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timeout);
    doc.removeEventListener("focusin", onFocus, true);
    doc.removeEventListener("pointerdown", cancel, true);
    doc.defaultView?.removeEventListener("blur", cancel);
    if (operatorFocusIntents.get(doc) === intent) operatorFocusIntents.delete(doc);
  };
  // Opening a drawer may replace its header control. The browser then drops
  // focus to body without a new gesture; a connected control losing focus
  // or focus landing on any other target must not get the same exception.
  const isOriginalOrUnmounted = (element: EventTarget | null) => element === original ||
    (element === doc.body && original !== null && !original.isConnected);
  const onFocus = (event: FocusEvent) => {
    // Moving away and then returning to the original control does not re-arm this gesture.
    if (!isOriginalOrUnmounted(event.target)) cancel();
  };
  const focusUnchanged = () => !stopped && doc.hasFocus() && isOriginalOrUnmounted(doc.activeElement);
  const intent: OperatorShellFocusIntent = {
    bind(candidate, key, surfaceId) {
      if (target?.key !== key || target.surfaceId !== surfaceId ||
          candidate.host.ownerDocument !== doc || (view && view !== candidate)) return false;
      if (!focusUnchanged() || !target.isCurrent()) {
        cancel();
        return false;
      }
      view = candidate;
      return true;
    },
    take(candidate) {
      if (view !== candidate) return false;
      const allowed = focusUnchanged() && target?.isCurrent() === true;
      cancel();
      return allowed;
    },
    release(candidate) {
      if (view === candidate) cancel();
    },
    cancel,
  };
  const timeout = setTimeout(cancel, OPERATOR_FOCUS_INTENT_TTL_MS);
  operatorFocusIntents.set(doc, intent);
  doc.addEventListener("focusin", onFocus, true);
  doc.addEventListener("pointerdown", cancel, true);
  doc.defaultView?.addEventListener("blur", cancel);
  return {
    handoff(drawer: { endpointId: string; surfaceId: string }, isCurrent: () => boolean): void {
      if (target) return;
      if (!focusUnchanged() || !isCurrent()) {
        cancel();
        return;
      }
      const key = terminalEndpointSessionKey({
        providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID, endpointId: drawer.endpointId,
      });
      target = { key, surfaceId: drawer.surfaceId, isCurrent };
      sessions.get(key)?.offerOperatorFocus(intent);
    },
    cancel,
  };
}

export function subscribeTerminalConnectionVersion(key: string, listener: () => void): () => void {
  let entry = connectionVersions.get(key);
  if (!entry) {
    entry = { version: 0, listeners: new Set() };
    connectionVersions.set(key, entry);
  }
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0 && connectionVersions.get(key) === entry) {
      connectionVersions.delete(key);
    }
  };
}

export function terminalConnectionVersion(key: string): number {
  return connectionVersions.get(key)?.version ?? 0;
}

/** Call only after native explicit Run proved the exact session Shell exists.
 * Retire a failed/exited view (or views of a replaced PTY), not the PTY itself.
 * Ordinary attachment, navigation and persisted bindings never retry creation. */
export function resetTerminalConnectionAfterPrepare(endpoint: TerminalEndpointRef, started: boolean): void {
  const key = terminalEndpointSessionKey(endpoint);
  const cached = sessions.get(key);
  if (!started && !cached?.hasEnded()) return;
  if (cached) {
    sessions.delete(key);
    cached.forceDispose();
  }
  const entry = connectionVersions.get(key);
  if (!entry) return;
  entry.version++;
  for (const listener of entry.listeners) listener();
}

/** Explicitly retry an errored/disconnected terminal attachment (T-1067).
 * Disposes any cached session for the endpoint and remounts views with a fresh attach. */
export function retryTerminalConnection(endpoint: TerminalEndpointRef): void {
  const key = terminalEndpointSessionKey(endpoint);
  const cached = sessions.get(key);
  if (cached) {
    sessions.delete(key);
    cached.forceDispose();
  }
  const entry = connectionVersions.get(key);
  if (!entry) return;
  entry.version++;
  for (const listener of entry.listeners) listener();
}

export function acquireTerminalSession(
  binding: TerminalPaneBinding,
  container: HTMLElement,
  operatorView?: OperatorShellView,
): TerminalSessionHandle {
  const key = terminalEndpointSessionKey(binding.endpoint);
  let session = sessions.get(key);
  if (session?.prefersFreshConnection()) {
    const fresh = new TerminalConnectionSession(key, binding, false);
    freshSessions.add(fresh);
    return fresh.acquire(binding, container, operatorView);
  }
  if (!session) {
    session = new TerminalConnectionSession(key, binding);
    sessions.set(key, session);
  }
  return session.acquire(binding, container, operatorView);
}

/** A Run may target only the exact active, mounted drawer—not a cached PTY. */
export function operatorShellAttachmentId(endpointId: string, surfaceId: string): string | undefined {
  const key = terminalEndpointSessionKey({ providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID, endpointId });
  return sessions.get(key)?.operatorShellAttachmentId(surfaceId);
}

export function terminalEndpointSessionKey(endpoint: TerminalEndpointRef): string {
  return `${encodeURIComponent(endpoint.providerId)}:${encodeURIComponent(endpoint.endpointId)}`;
}

export function clearTerminalSessionsForTest(): void {
  for (const session of sessions.values()) session.forceDispose();
  for (const session of freshSessions) session.forceDispose();
  sessions.clear();
  freshSessions.clear();
  endpointActiveViews.clear();
  claimGeneration = 0;
}
