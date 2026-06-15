import { Component, type ErrorInfo, type ReactNode } from "react";
import { aguiError } from "@/runtime/agui/types";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

// Renders any crash in the AG-UI chat subtree as visible text (not a black void)
// and logs it with a full stack — so "it's all black" becomes a diagnosable error.
export class ChatErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    aguiError(`CopilotChat render crashed: ${error.message}`, {
      stack: error.stack,
      componentStack: info.componentStack,
    });
  }

  render(): ReactNode {
    const { error } = this.state;
    if (error) {
      return (
        <div
          style={{
            padding: 16,
            color: "#ff8888",
            background: "#1a1010",
            fontSize: 12,
            overflow: "auto",
            height: "100%",
          }}
        >
          <strong>AG-UI chat crashed — {error.message}</strong>
          <pre style={{ whiteSpace: "pre-wrap" }}>{error.stack}</pre>
        </div>
      );
    }
    return this.props.children;
  }
}
