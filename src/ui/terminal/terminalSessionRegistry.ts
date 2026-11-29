import type { TerminalEngineAdapter } from "./engine/TerminalEngineAdapter";
import { createWtermGhosttyAdapter } from "./engine/wtermGhosttyAdapter";
import type { TerminalConnection } from "./provider/terminalProviderRegistry";
import { connectTerminalEndpoint } from "./provider/terminalProviderRegistry";
import type {
  TerminalEndpointRef,
  TerminalPaneBinding,
} from "@/ui/workbench/protocol/terminalBinding";

const DEFAULT_DISPOSE_TTL_MS = 5_000;
const RENDER_RECOVERY_COOLDOWN_MS = 5_000;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
// Replay cap for late-attaching views (a second pane opening on a live pty gets the
// recent screen, not a blank grid). Bounded so a long session can't grow unbounded.
const OUTPUT_REPLAY_MAX_CHARS = 256_000;

type OutputChunk = string | Uint8Array;
type GridSize = { cols: number; rows: number };
type ReplayEntry = { data: OutputChunk } | GridSize;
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
  private readonly replay: ReplayEntry[] = [];
  private replayStartSize: GridSize | null = null;
  private replayTruncated = false;
  private replayChars = 0;
  private readonly views = new Set<TerminalView>();
  private readonly mountingViews = new Set<TerminalView>();
  private readonly mountWaiters = new Set<() => void>();

  constructor(key: string, binding: TerminalPaneBinding, private readonly cacheable = true) {
    this.key = key;
    this.binding = binding;
  }

  acquire(binding: TerminalPaneBinding, container: HTMLElement): TerminalSessionHandle {
    this.binding = binding;
    const view = new TerminalView(this, container);
    this.retainView(view);
    if (this.errorMessage) view.fail(this.errorMessage);
    else void view.mount();
    return view.handle();
  }

  private retainView(view: TerminalView): void {
    this.refCount += 1;
    this.cancelDisposeTimer();
    this.mountingViews.add(view);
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
      if ("data" in entry) view.write(entry.data);
      else view.resizeEngine(entry.cols, entry.rows);
    }
  }

  recoverySessionFor(view: TerminalView): TerminalConnectionSession | null {
    if (this.prefersFreshConnection()) {
      const fresh = new TerminalConnectionSession(this.key, this.binding, false);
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
      this.applyGridSize(fit.cols, fit.rows);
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
    if (this.replayStartSize) this.bufferReplay({ cols, rows });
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
      if (failed) closeConnection(failed);
      this.setError(error instanceof Error ? error.message : String(error));
    } finally {
      this.initPromise = null;
    }
  }

  private broadcast(data: OutputChunk): void {
    this.bufferReplay({ data });
    for (const view of this.views) view.write(data);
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
    if (immediately || !this.cacheable) {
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
 * scrolls (terminal.css) so a pane smaller than the grid shows a scrollable viewport and a
 * larger pane just has slack. On `resizePty` endpoints, resizing THIS pane re-fits the grid
 * and drives the pty (debounced); on viewer endpoints pane resize stays viewport-only.
 */
class TerminalView {
  readonly host: HTMLElement;
  private engine: TerminalEngineAdapter | null = null;
  private disposed = false;
  private faultQueued = false;
  private recovering = false;
  private lastRecoveryAt = -Infinity;
  private replaying = false;
  private errorMessage: string | null = null;
  private readonly errorListeners = new Set<ErrorListener>();
  private resizeObserver: ResizeObserver | null = null;
  private resizeDebounce: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private session: TerminalConnectionSession,
    private readonly container: HTMLElement,
  ) {
    this.host = document.createElement("div");
    this.host.className = "terminal-pane-host wterm";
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
      release: () => this.dispose(),
    };
  }

  async mount(): Promise<void> {
    const { cols, rows } = this.session.replayGridSize();
    try {
      const engine = await createWtermGhosttyAdapter(this.host, {
        cols,
        rows,
        autoResize: false,
        writable: this.session.writable,
        onData: (data) => {
          // WTerm sends both user input and parser replies through this callback.
          if (!this.disposed && !this.faultQueued && !this.replaying && !this.recovering) {
            this.session.writeInput(data);
          }
        },
        onTitle: () => undefined,
        onError: (error) => this.handleEngineError(error),
      });
      if (this.disposed) {
        engine.dispose();
        return;
      }
      this.engine = engine;
      if (!this.recovering) this.session.settleSizeFrom(engine, this.container);
      // Replay and subscribe in the same turn so live output cannot be missed or doubled.
      this.replaying = true;
      this.session.replayTo(this);
      this.replaying = false;
      if (this.faultQueued) return;
      const readiness = this.session.registerView(this);
      // Fresh attachments can deliver output during start(), before readiness is confirmed.
      if (this.recovering && readiness) await readiness;
      if (this.disposed || this.faultQueued) return;
      this.recovering = false;
    } catch (error) {
      this.replaying = false;
      this.handleEngineError(error);
      return;
    }
    // Panes that may drive the pty watch their own geometry (debounced — a drag emits a
    // burst). Viewer panes install no observer: their resize is a viewport scroll only.
    if (!this.resizeObserver && this.session.drivesPty && typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => this.scheduleDriveResize());
      this.resizeObserver.observe(this.container);
    }
  }

  private handleEngineError(error: unknown): void {
    if (this.disposed || this.faultQueued) return;
    this.faultQueued = true;
    if (this.resizeDebounce) clearTimeout(this.resizeDebounce);
    this.resizeDebounce = null;
    // Let WTerm/IPC unwind before detaching listeners or destroying the engine.
    queueMicrotask(() => {
      if (this.disposed) return;
      this.disposeEngine();
      const now = performance.now();
      const recovery = !this.recovering && now - this.lastRecoveryAt >= RENDER_RECOVERY_COOLDOWN_MS
        ? this.session.recoverySessionFor(this)
        : null;
      if (!recovery) {
        const detail = error instanceof Error ? error.message : String(error);
        this.fail(`Terminal screen recovery failed: ${detail}`);
        return;
      }
      this.lastRecoveryAt = now;
      this.session = recovery;
      this.recovering = true;
      this.faultQueued = false;
      void this.mount();
    });
  }

  private scheduleDriveResize(): void {
    if (this.disposed || this.faultQueued || this.recovering) return;
    if (this.resizeDebounce) clearTimeout(this.resizeDebounce);
    this.resizeDebounce = setTimeout(() => {
      this.resizeDebounce = null;
      if (this.engine && !this.faultQueued) this.session.driveResizeFrom(this.engine, this.container);
    }, 250);
  }

  write(data: OutputChunk): void {
    if (!this.faultQueued) this.engine?.write(data);
  }

  /** Re-size this view's grid to the (endpoint-declared) pty size. Viewport semantics stay. */
  resizeEngine(cols: number, rows: number): void {
    if (!this.faultQueued) this.engine?.resize(cols, rows);
  }

  fail(message: string): void {
    this.errorMessage = message;
    this.dispose();
    for (const listener of this.errorListeners) listener(message);
    this.errorListeners.clear();
  }

  private disposeEngine(): void {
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
    if (this.resizeDebounce) clearTimeout(this.resizeDebounce);
    this.resizeDebounce = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.session.releaseView(this);
    this.disposeEngine();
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
