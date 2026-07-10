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
 * One attach to a terminal endpoint's PTY. The PTY is a shared thing (people can attach to
 * the same pty id in their own terminal — Lens is a VIEWER, not the size owner), so:
 *
 * - the CONNECTION is shared per endpoint (one attach); input from any view is forwarded;
 * - each pane gets its OWN engine (a `TerminalView`) so multiple panes render + interact
 *   independently — resizing one pane never touches another;
 * - the grid SIZE is fixed once (fit the first view to its container) and then frozen. A raw
 *   pty has one size; all views render at it. Resizing a pane afterwards scrolls the viewport
 *   (terminal.css `overflow: auto`) — it does NOT reflow the grid or resize the pty. Lens only
 *   mutates the pty winsize when the endpoint explicitly grants `resizePty`, and even then only
 *   once at attach, never on pane resize.
 *
 * True per-viewer independent sizing on one shared pty needs a server-side multiplexer
 * (per-client reflow); that is the endpoint/daemon's concern, out of scope here.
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
  private ptyResized = false;
  private unsubscribeSize: (() => void) | null = null;
  private readonly replay: OutputChunk[] = [];
  private replayChars = 0;
  private readonly views = new Set<TerminalView>();
  private readonly errorListeners = new Set<ErrorListener>();

  constructor(key: string, binding: TerminalPaneBinding) {
    this.key = key;
    this.binding = binding;
  }

  acquire(binding: TerminalPaneBinding, container: HTMLElement): TerminalSessionHandle {
    this.binding = binding;
    this.refCount += 1;
    this.cancelDisposeTimer();
    if (!this.initPromise && !this.connection && !this.errorMessage) {
      this.initPromise = this.initialize();
    }

    const view = new TerminalView(this, container);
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

  /**
   * The first mounted view fixes the shared grid size by fitting its container once, and
   * (only if authorized) resizes the pty to match a single time. Later views reuse it.
   *
   * When the endpoint does NOT grant `resizePty`, the fit is only a provisional grid — the
   * endpoint's declared size (adoptPtySize) is the truth and overrides it. Rendering a
   * viewer-side fit against a differently-sized pty is exactly what garbles TUIs.
   */
  settleSizeFrom(engine: TerminalEngineAdapter, container: HTMLElement): void {
    if (this.sizeSettled) return;
    const fit = engine.resizeToFit({
      width: container.clientWidth,
      height: container.clientHeight,
    });
    if (!fit || fit.cols <= 0 || fit.rows <= 0) return;
    this.cols = fit.cols;
    this.rows = fit.rows;
    this.sizeSettled = true;
    this.resizePtyOnce();
  }

  /**
   * Adopt the endpoint-declared pty size as the shared grid size (nexus daemon terminals
   * declare it on attach, before the screen snapshot). Authoritative over any pane fit —
   * unless we already commanded the pty to OUR size (resizePty endpoints), in which case
   * the declared attach-time size is stale by construction.
   */
  private adoptPtySize(cols: number, rows: number): void {
    if (cols <= 0 || rows <= 0 || this.ptyResized) return;
    this.cols = cols;
    this.rows = rows;
    this.sizeSettled = true;
    for (const view of this.views) view.resizeEngine(cols, rows);
  }

  /**
   * Set the pty winsize a SINGLE time, once both the size is settled and the connection is
   * live (either can win the race). Only when the endpoint grants `resizePty`; never again —
   * pane resize is viewport-only. Called from both the size-settle path and connect.
   */
  private resizePtyOnce(): void {
    if (
      this.ptyResized ||
      !this.sizeSettled ||
      !this.connection ||
      this.binding.endpoint.resizePty !== true
    ) {
      return;
    }
    this.ptyResized = true;
    void this.connection.resize(this.cols, this.rows);
  }

  registerView(view: TerminalView): void {
    this.views.add(view);
  }

  unregisterView(view: TerminalView): void {
    this.views.delete(view);
  }

  writeInput(data: string): void {
    if (!this.writable) return;
    void this.connection?.write(data);
  }

  private async initialize(): Promise<void> {
    try {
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
      this.resizePtyOnce();
    } catch (error) {
      this.setError(error instanceof Error ? error.message : String(error));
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
    this.cancelDisposeTimer();
    this.unsubscribeOutput?.();
    this.unsubscribeOutput = null;
    this.unsubscribeSize?.();
    this.unsubscribeSize = null;
    for (const view of this.views) view.dispose();
    this.views.clear();
    void this.connection?.close();
    this.connection = null;
    this.errorListeners.clear();
  }
}

/**
 * One pane's own render of a shared terminal. Owns its engine + host DOM; the container
 * scrolls (terminal.css) so a pane smaller than the grid shows a scrollable viewport and a
 * larger pane just has slack — neither reflows the grid.
 */
class TerminalView {
  readonly host: HTMLElement;
  private engine: TerminalEngineAdapter | null = null;
  private disposed = false;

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
      // A failed engine leaves the pane blank-but-hosted; connection-level failures are
      // what surface the loud error to the user via the session error path.
      return;
    }
    if (this.disposed) {
      engine.dispose();
      return;
    }
    this.engine = engine;
    // Fix the shared size from the first view, then match this engine to it. No ongoing
    // resize observer — pane resize is a viewport scroll, not a grid reflow.
    this.session.settleSizeFrom(engine, this.container);
    const settled = this.session.gridSize();
    engine.resize(settled.cols, settled.rows);
    // Replay the recent screen so a late-attaching pane isn't blank, THEN register for live
    // output. Synchronous with no await between, so no chunk is missed or doubled.
    for (const chunk of this.session.replaySnapshot()) engine.write(chunk);
    this.session.registerView(this);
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
    this.session.unregisterView(this);
    this.engine?.dispose();
    this.engine = null;
    this.host.remove();
  }
}

const sessions = new Map<string, TerminalConnectionSession>();

export function acquireTerminalSession(
  binding: TerminalPaneBinding,
  container: HTMLElement,
): TerminalSessionHandle {
  const key = terminalEndpointSessionKey(binding.endpoint);
  let session = sessions.get(key);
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
  sessions.clear();
}
