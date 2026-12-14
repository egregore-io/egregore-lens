// One page component that throws never takes the page down with it (iteration 6,
// C-045): the rest of the page still reads and the failed part says so.
import { Component, type ErrorInfo, type ReactNode } from "react";

type BoundaryProps = { children: ReactNode; fallback: ReactNode };

export class PageComponentBoundary extends Component<BoundaryProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.warn("A page component failed to draw.", error, info.componentStack);
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
