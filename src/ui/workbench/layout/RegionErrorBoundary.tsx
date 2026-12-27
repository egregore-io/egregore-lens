import { Component, type ErrorInfo, type ReactNode } from "react";
import { pendingRecovery } from "@/lib/chunkRecovery";

interface Props {
  children: ReactNode;
  /** Short label for the region — shown in the fallback and the crash log. */
  label?: string;
  /** When this value changes, a crashed boundary auto-resets and re-renders its children. */
  resetKey?: unknown;
}

interface State {
  error: Error | null;
}

// Contains a render crash to ONE workbench region instead of letting it unmount the whole app.
// A radix ScrollArea measurement loop in the rail ("Maximum update depth exceeded") was reaching
// App uncaught and white-screening EVERYTHING — including the chat. With this in place a region
// crash shows a small inline error (+ Retry) and the rest of the workbench keeps working. The
// crash is logged with its full component stack so it lands in internal/logs/renderer.log.
export class RegionErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidUpdate(prev: Props): void {
    if (this.state.error && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    void pendingRecovery(error)?.then(reloading => {
      if (!reloading && this.state.error === error) this.forceUpdate();
    });
    // eslint-disable-next-line no-console
    console.error(
      `[lens:region-crash] ${this.props.label ?? "region"}: ${error.message}`,
      { stack: error.stack, componentStack: info.componentStack },
    );
  }

  render(): ReactNode {
    const { error } = this.state;
    if (error && pendingRecovery(error)) return <div role="status">Checking for a Lens update…</div>;
    if (error) {
      return (
        <div
          role="alert"
          data-lens-opening-failed=""
          className="lens-region-error"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 8,
            padding: 12,
            height: "100%",
            overflow: "auto",
            fontSize: 12,
            color: "var(--lens-text-muted)",
          }}
        >
          <strong>This panel ran into a problem.</strong>
          <span style={{ opacity: 0.8 }}>Open it again to retry.</span>
          <button
            type="button"
            onClick={() => this.setState({ error: null })}
            style={{ alignSelf: "flex-start", padding: "4px 10px", cursor: "pointer" }}
          >
            Open again
          </button>
          {error.message ? (
            <details style={{ opacity: 0.7 }}>
              <summary style={{ cursor: "pointer" }}>Technical details</summary>
              <div style={{ marginTop: 4, wordBreak: "break-word" }}>{error.message}</div>
            </details>
          ) : null}
        </div>
      );
    }
    return this.props.children;
  }
}
