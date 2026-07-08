import type {
  TerminalEngineAdapter,
  TerminalViewportSize,
} from "./engine/TerminalEngineAdapter";
import { createWtermGhosttyAdapter } from "./engine/wtermGhosttyAdapter";
import type { TerminalConnection } from "./provider/terminalProviderRegistry";
import { connectTerminalEndpoint } from "./provider/terminalProviderRegistry";
import type {
  TerminalEndpointRef,
  TerminalPaneBinding,
} from "@/ui/workbench/protocol/terminalBinding";

const DEFAULT_DISPOSE_TTL_MS = 5_000;
const RESIZE_DEBOUNCE_MS = 75;
const VISUAL_RESIZE_SETTLE_MS = 75;

type ErrorListener = (error: string | null) => void;

export type TerminalSessionHandle = {
  host: HTMLElement;
  release(): void;
  onError(listener: ErrorListener): () => void;
  error(): string | null;
};

class TerminalSession {
  readonly host: HTMLElement;
  private readonly key: string;
  private binding: TerminalPaneBinding;
  private connection: TerminalConnection | null = null;
  private engine: TerminalEngineAdapter | null = null;
  private unsubscribeOutput: (() => void) | null = null;
  private initPromise: Promise<void> | null = null;
  private errorMessage: string | null = null;
  private refCount = 0;
  private disposeTimer: ReturnType<typeof setTimeout> | null = null;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private visualResizeTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingResize: { cols: number; rows: number } | null = null;
  private pendingViewportSize: TerminalViewportSize | null = null;
  private lastResize: { cols: number; rows: number } | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private observedContainer: HTMLElement | null = null;
  private disposed = false;
  private readonly errorListeners = new Set<ErrorListener>();

  constructor(key: string, binding: TerminalPaneBinding) {
    this.key = key;
    this.binding = binding;
    this.host = document.createElement("div");
    this.host.className = "terminal-pane-host";
  }

  acquire(binding: TerminalPaneBinding, container: HTMLElement): TerminalSessionHandle {
    this.binding = binding;
    this.refCount += 1;
    this.cancelDisposeTimer();
    if (this.host.parentElement !== container) {
      container.append(this.host);
    }
    this.observeContainer(container);
    if (!this.initPromise && !this.engine && !this.errorMessage) {
      this.initPromise = this.initialize();
    }

    let released = false;
    return {
      host: this.host,
      error: () => this.errorMessage,
      onError: (listener: ErrorListener) => {
        this.errorListeners.add(listener);
        listener(this.errorMessage);
        return () => this.errorListeners.delete(listener);
      },
      release: () => {
        if (released) return;
        released = true;
        this.release();
      },
    };
  }

  forceDispose(): void {
    this.dispose();
  }

  private async initialize(): Promise<void> {
    try {
      const connection = await connectTerminalEndpoint(this.binding.endpoint);
      if (this.disposed) {
        await connection.close();
        return;
      }

      this.connection = connection;
      this.engine = await createWtermGhosttyAdapter(this.host, {
        cols: 80,
        rows: 24,
        autoResize: false,
        writable: Boolean(this.binding.endpoint.writable),
        onData: (data) => {
          if (!this.binding.endpoint.writable) return;
          void this.connection?.write(data);
        },
        ...(this.binding.endpoint.resizePty === true
          ? {
              onResize: (cols: number, rows: number) =>
                this.scheduleResize(cols, rows),
            }
          : {}),
        onTitle: () => undefined,
      });
      if (this.disposed) {
        this.dispose();
        return;
      }
      this.unsubscribeOutput = connection.onOutput((data) => {
        this.engine?.write(data);
      });
    } catch (error) {
      this.setError(error instanceof Error ? error.message : String(error));
    }
  }

  private release(): void {
    this.refCount = Math.max(0, this.refCount - 1);
    if (this.refCount > 0) return;
    this.host.remove();
    this.disconnectResizeObserver();
    this.cancelVisualResizeTimer();
    this.cancelResizeTimer();
    this.disposeTimer = setTimeout(() => {
      const current = sessions.get(this.key);
      if (current !== this || this.refCount > 0) return;
      sessions.delete(this.key);
      this.dispose();
    }, DEFAULT_DISPOSE_TTL_MS);
  }

  private observeContainer(container: HTMLElement): void {
    if (this.observedContainer === container) return;
    this.disconnectResizeObserver();
    this.observedContainer = container;
    if (typeof ResizeObserver === "undefined") return;
    this.resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        this.scheduleVisualResize({
          width: entry.contentRect.width,
          height: entry.contentRect.height,
        });
      }
    });
    this.resizeObserver.observe(container);
  }

  private scheduleVisualResize(size: TerminalViewportSize): void {
    if (
      !Number.isFinite(size.width) ||
      !Number.isFinite(size.height) ||
      size.width <= 0 ||
      size.height <= 0
    ) {
      return;
    }
    this.pendingViewportSize = {
      width: size.width,
      height: size.height,
    };
    if (this.visualResizeTimer) {
      clearTimeout(this.visualResizeTimer);
      this.visualResizeTimer = null;
    }
    this.visualResizeTimer = setTimeout(() => {
      this.visualResizeTimer = null;
      const settledSize = this.pendingViewportSize;
      this.pendingViewportSize = null;
      if (!settledSize) return;
      this.applyVisualResize(settledSize);
    }, VISUAL_RESIZE_SETTLE_MS);
  }

  private applyVisualResize(size: TerminalViewportSize): void {
    if (!this.engine) {
      this.pendingViewportSize = size;
      return;
    }
    this.engine.resizeToFit(size);
  }

  private scheduleResize(cols: number, rows: number): void {
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) {
      return;
    }
    const resize = { cols: Math.round(cols), rows: Math.round(rows) };
    if (!this.resizeTimer) {
      this.applyResize(resize);
      this.startResizeThrottle();
      return;
    }
    this.pendingResize = resize;
  }

  private startResizeThrottle(): void {
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null;
      const resize = this.pendingResize;
      this.pendingResize = null;
      if (!resize) return;
      this.applyResize(resize);
      this.startResizeThrottle();
    }, RESIZE_DEBOUNCE_MS);
  }

  private applyResize(resize: { cols: number; rows: number }): void {
    if (!this.binding.endpoint.resizePty) return;
    if (
      this.lastResize?.cols === resize.cols &&
      this.lastResize.rows === resize.rows
    ) {
      return;
    }
    this.lastResize = resize;
    void this.connection?.resize(resize.cols, resize.rows);
  }

  private cancelDisposeTimer(): void {
    if (!this.disposeTimer) return;
    clearTimeout(this.disposeTimer);
    this.disposeTimer = null;
  }

  private cancelResizeTimer(): void {
    if (!this.resizeTimer) return;
    clearTimeout(this.resizeTimer);
    this.resizeTimer = null;
    this.pendingResize = null;
  }

  private cancelVisualResizeTimer(): void {
    if (!this.visualResizeTimer) return;
    clearTimeout(this.visualResizeTimer);
    this.visualResizeTimer = null;
    this.pendingViewportSize = null;
  }

  private disconnectResizeObserver(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.observedContainer = null;
  }

  private setError(message: string): void {
    this.errorMessage = message;
    for (const listener of this.errorListeners) listener(message);
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelDisposeTimer();
    this.disconnectResizeObserver();
    this.cancelVisualResizeTimer();
    this.cancelResizeTimer();
    this.unsubscribeOutput?.();
    this.unsubscribeOutput = null;
    this.engine?.dispose();
    this.engine = null;
    void this.connection?.close();
    this.connection = null;
    this.host.remove();
    this.errorListeners.clear();
  }
}

const sessions = new Map<string, TerminalSession>();

export function acquireTerminalSession(
  binding: TerminalPaneBinding,
  container: HTMLElement,
): TerminalSessionHandle {
  const key = terminalEndpointSessionKey(binding.endpoint);
  let session = sessions.get(key);
  if (!session) {
    session = new TerminalSession(key, binding);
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
