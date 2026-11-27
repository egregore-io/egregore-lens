import type { TerminalEngineAdapter } from "./engine/TerminalEngineAdapter";
import { createWtermGhosttyAdapter } from "./engine/wtermGhosttyAdapter";
import type { TerminalConnection } from "./provider/terminalProviderRegistry";
import { connectTerminalEndpoint } from "./provider/terminalProviderRegistry";
import type {
  TerminalEndpointRef,
  TerminalPaneBinding,
} from "@/ui/workbench/protocol/terminalBinding";

const DEFAULT_DISPOSE_TTL_MS = 5_000;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
// Replay cap for late-attaching views (a second pane opening on a live pty gets the
// recent screen, not a blank grid). Bounded so a long session can't grow unbounded.
const OUTPUT_REPLAY_MAX_CHARS = 256_000;

type OutputChunk = string | Uint8Array;
type ErrorListener = (error: string | null) => void;

export type TerminalSessionHandle = {
  host: HTMLElement;
  release(): void;
  onError(listener: ErrorListener): () => void;
  error(): string | null;
};

/**
 * One attach to a terminal endpoint's PTY. A pty has ONE winsize, so viewers follow
 * tmux-client semantics:
 *
 * - connections are shared by default; a provider can give late views a fresh source attachment;
 *   each view forwards input only through its own connection lifetime;
 * - each pane gets its OWN engine (a `TerminalView`) so multiple panes render + interact
 *   independently;
 * - the GRID SIZE is the pty's authoritative size. Endpoints that grant `resizePty` let the
 *   pane being resized DRIVE the pty (fit on mount + debounced pane resize -> pty resize);
 *   the endpoint owner broadcasts the new size to every attached client (`onSize` frames),
 *   so all other views adopt it and stay coherent viewports — a smaller pane scrolls
 *   (terminal.css `overflow: auto`), it never reflows a private grid;
 * - viewer-only endpoints (no `resizePty`) never mutate the pty: their grid follows the
 *   declared size frames, with a pane fit only as a provisional guess until one arrives.
 */
class TerminalConnectionSession {
  private readonly key: string;
  private binding: TerminalPaneBinding;
  private connection: TerminalConnection | null = null;
  private unsubscribeOutput: (() => void) | null = null;
  private initPromise: Promise<void> | null = null;
  private errorMessage: string | null = null;
  private refCount = 0;
  private disposeTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private cols = DEFAULT_COLS;
  private rows = DEFAULT_ROWS;
  private sizeSettled = false;
  private remoteSized = false;
  private pendingPtySize: { cols: number; rows: number } | null = null;
  private unsubscribeSize: (() => void) | null = null;
  private readonly replay: OutputChunk[] = [];
  private replayChars = 0;
  private readonly views = new Set<TerminalView>();
  private readonly mountingViews = new Set<TerminalView>();
  private readonly mountWaiters = new Set<() => void>();
  private readonly errorListeners = new Set<ErrorListener>();

  constructor(key: string, binding: TerminalPaneBinding, private readonly cacheable = true) {
    this.key = key;
    this.binding = binding;
  }

  acquire(binding: TerminalPaneBinding, container: HTMLElement): TerminalSessionHandle {
    this.binding = binding;
    this.refCount += 1;
    this.cancelDisposeTimer();
    const view = new TerminalView(this, container);
    this.mountingViews.add(view);
    void view.mount();

    let released = false;
    return {
      host: view.host,
      error: () => this.errorMessage,
      onError: (listener: ErrorListener) => {
        this.errorListeners.add(listener);
        listener(this.errorMessage);
        return () => this.errorListeners.delete(listener);
      },
      release: () => {
        if (released) return;
        released = true;
        view.dispose();
        this.release();
      },
    };
  }

  prefersFreshConnection(): boolean {
    return this.connection?.replayStrategy === "fresh-connection";
  }

  forceDispose(): void {
    this.dispose();
  }

  get writable(): boolean {
    return Boolean(this.binding.endpoint.writable);
  }

  gridSize(): { cols: number; rows: number } {
    return { cols: this.cols, rows: this.rows };
  }

  replaySnapshot(): readonly OutputChunk[] {
    return this.replay;
  }

  /** Whether this endpoint lets our panes drive the pty winsize (tmux-client resizer). */
  get drivesPty(): boolean {
    return this.binding.endpoint.resizePty === true;
  }

  /**
   * The first mounted view fixes the initial grid by fitting its container once. When the
   * endpoint grants `resizePty` the fit also drives the pty; otherwise it is only a
   * provisional grid until the endpoint declares the authoritative size (adoptPtySize) —
   * rendering a viewer-side fit against a differently-sized pty is exactly what garbles TUIs.
   */
  settleSizeFrom(engine: TerminalEngineAdapter, container: HTMLElement): void {
    if (this.sizeSettled) return;
    const fit = engine.resizeToFit({
      width: container.clientWidth,
      height: container.clientHeight,
    });
    if (!fit || fit.cols <= 0 || fit.rows <= 0) return;
    this.sizeSettled = true;
    if (this.drivesPty) {
      this.applyGridSize(fit.cols, fit.rows);
      this.sendPtyResize(fit.cols, fit.rows);
    } else if (!this.remoteSized) {
      this.cols = fit.cols;
      this.rows = fit.rows;
    }
  }

  /**
   * A pane hosting `engine` was resized (debounced): re-fit and drive the pty to match.
   * Other views (this window and any other attached client) adopt the new size via the
   * endpoint's size frames — they viewport, they don't fight over the winsize.
   */
  driveResizeFrom(engine: TerminalEngineAdapter, container: HTMLElement): void {
    if (!this.drivesPty) return;
    const fit = engine.resizeToFit({
      width: container.clientWidth,
      height: container.clientHeight,
    });
    if (!fit || fit.cols <= 0 || fit.rows <= 0) return;
    if (fit.cols === this.cols && fit.rows === this.rows) return;
    this.applyGridSize(fit.cols, fit.rows);
    this.sendPtyResize(fit.cols, fit.rows);
  }

  /**
   * Adopt an endpoint-declared pty size (sent on attach and after ANY viewer resizes).
   * Always authoritative — the latest frame reflects the pty's real winsize; our own
   * optimistic resize is confirmed by the frame the daemon broadcasts back.
   */
  private adoptPtySize(cols: number, rows: number): void {
    if (cols <= 0 || rows <= 0) return;
    this.remoteSized = true;
    this.applyGridSize(cols, rows);
  }

  private applyGridSize(cols: number, rows: number): void {
    if (cols === this.cols && rows === this.rows) return;
    this.cols = cols;
    this.rows = rows;
    for (const view of this.views) view.resizeEngine(cols, rows);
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
    void this.connection.resize(cols, rows);
  }

  registerView(view: TerminalView): void {
    this.views.add(view);
    this.mountingViews.delete(view);
    this.notifyMountsSettled();
    if (!this.initPromise && !this.connection && !this.errorMessage) {
      this.initPromise = this.initialize();
    }
  }

  unregisterView(view: TerminalView): void {
    this.views.delete(view);
    this.mountingViews.delete(view);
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
      const connection = await connectTerminalEndpoint(this.binding.endpoint);
      if (this.disposed) {
        await connection.close();
        return;
      }
      this.connection = connection;
      // Subscribe size BEFORE output: the daemon declares the pty size ahead of the screen
      // snapshot, and the snapshot must paint onto a grid of that size.
      this.unsubscribeSize =
        connection.onSize?.((size) => this.adoptPtySize(size.cols, size.rows)) ?? null;
      this.unsubscribeOutput = connection.onOutput((data) => this.broadcast(data));
      if (connection.start) {
        // Only deferred sources can wait for joining engines. Eager providers must already
        // have their listeners installed while those engines finish loading.
        await this.waitForMountedViews();
        if (this.disposed) return;
        await connection.start();
      }
      if (this.disposed) return;
      this.flushPendingPtyResize();
    } catch (error) {
      if (this.disposed) return;
      this.unsubscribeOutput?.();
      this.unsubscribeOutput = null;
      this.unsubscribeSize?.();
      this.unsubscribeSize = null;
      const failed = this.connection;
      this.connection = null;
      if (failed) void Promise.resolve().then(() => failed.close()).catch(() => undefined);
      this.setError(error instanceof Error ? error.message : String(error));
    } finally {
      this.initPromise = null;
    }
  }

  private broadcast(data: OutputChunk): void {
    this.bufferReplay(data);
    for (const view of this.views) view.write(data);
  }

  private bufferReplay(data: OutputChunk): void {
    this.replay.push(data);
    this.replayChars += typeof data === "string" ? data.length : data.byteLength;
    while (this.replayChars > OUTPUT_REPLAY_MAX_CHARS && this.replay.length > 1) {
      const dropped = this.replay.shift();
      if (dropped) {
        this.replayChars -= typeof dropped === "string" ? dropped.length : dropped.byteLength;
      }
    }
  }

  private release(): void {
    this.refCount = Math.max(0, this.refCount - 1);
    if (this.refCount > 0) return;
    if (!this.cacheable) {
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
    for (const listener of this.errorListeners) listener(message);
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.notifyMountsSettled();
    freshSessions.delete(this);
    this.cancelDisposeTimer();
    this.unsubscribeOutput?.();
    this.unsubscribeOutput = null;
    this.unsubscribeSize?.();
    this.unsubscribeSize = null;
    for (const view of new Set([...this.views, ...this.mountingViews])) view.dispose();
    this.views.clear();
    this.mountingViews.clear();
    void this.connection?.close();
    this.connection = null;
    this.errorListeners.clear();
  }
}

/**
 * One pane's own render of a shared terminal. Owns its engine + host DOM; the container
 * scrolls (terminal.css) so a pane smaller than the grid shows a scrollable viewport and a
 * larger pane just has slack. On `resizePty` endpoints, resizing THIS pane re-fits the grid
 * and drives the pty (debounced); on viewer endpoints pane resize stays viewport-only.
 */
class TerminalView {
  readonly host: HTMLElement;
  private engine: TerminalEngineAdapter | null = null;
  private disposed = false;
  private resizeObserver: ResizeObserver | null = null;
  private resizeDebounce: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly session: TerminalConnectionSession,
    private readonly container: HTMLElement,
  ) {
    this.host = document.createElement("div");
    this.host.className = "terminal-pane-host wterm";
    container.append(this.host);
  }

  async mount(): Promise<void> {
    const { cols, rows } = this.session.gridSize();
    let engine: TerminalEngineAdapter;
    try {
      engine = await createWtermGhosttyAdapter(this.host, {
        cols,
        rows,
        autoResize: false,
        writable: this.session.writable,
        onData: (data) => this.session.writeInput(data),
        onTitle: () => undefined,
      });
    } catch {
      // A failed engine cannot hold another view's initial stream behind its pending mount.
      this.session.unregisterView(this);
      return;
    }
    if (this.disposed) {
      engine.dispose();
      return;
    }
    this.engine = engine;
    // Fix the initial size from the first view, then match this engine to it.
    this.session.settleSizeFrom(engine, this.container);
    const settled = this.session.gridSize();
    engine.resize(settled.cols, settled.rows);
    // Replay the recent screen so a late-attaching pane isn't blank, THEN register for live
    // output. Synchronous with no await between, so no chunk is missed or doubled.
    for (const chunk of this.session.replaySnapshot()) engine.write(chunk);
    this.session.registerView(this);
    // Panes that may drive the pty watch their own geometry (debounced — a drag emits a
    // burst). Viewer panes install no observer: their resize is a viewport scroll only.
    if (this.session.drivesPty && typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => this.scheduleDriveResize());
      this.resizeObserver.observe(this.container);
    }
  }

  private scheduleDriveResize(): void {
    if (this.resizeDebounce) clearTimeout(this.resizeDebounce);
    this.resizeDebounce = setTimeout(() => {
      this.resizeDebounce = null;
      if (this.disposed || !this.engine) return;
      this.session.driveResizeFrom(this.engine, this.container);
    }, 250);
  }

  write(data: OutputChunk): void {
    this.engine?.write(data);
  }

  /** Re-size this view's grid to the (endpoint-declared) pty size. Viewport semantics stay. */
  resizeEngine(cols: number, rows: number): void {
    this.engine?.resize(cols, rows);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.resizeDebounce) clearTimeout(this.resizeDebounce);
    this.resizeDebounce = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.session.unregisterView(this);
    this.engine?.dispose();
    this.engine = null;
    this.host.remove();
  }
}

const sessions = new Map<string, TerminalConnectionSession>();
const freshSessions = new Set<TerminalConnectionSession>();

export function acquireTerminalSession(
  binding: TerminalPaneBinding,
  container: HTMLElement,
): TerminalSessionHandle {
  const key = terminalEndpointSessionKey(binding.endpoint);
  let session = sessions.get(key);
  if (session?.prefersFreshConnection()) {
    const fresh = new TerminalConnectionSession(key, binding, false);
    freshSessions.add(fresh);
    return fresh.acquire(binding, container);
  }
  if (!session) {
    session = new TerminalConnectionSession(key, binding);
    sessions.set(key, session);
  }
  return session.acquire(binding, container);
}

export function terminalEndpointSessionKey(endpoint: TerminalEndpointRef): string {
  return `${encodeURIComponent(endpoint.providerId)}:${encodeURIComponent(endpoint.endpointId)}`;
}

export function clearTerminalSessionsForTest(): void {
  for (const session of sessions.values()) session.forceDispose();
  for (const session of freshSessions) session.forceDispose();
  sessions.clear();
  freshSessions.clear();
}
