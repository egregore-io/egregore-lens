import { Component, createElement, type ErrorInfo, type ReactNode } from "react";

type BoundaryProps = { children: ReactNode; label?: string };

/** A failure while rendering comment threads stays inside the panel (C40 rule 11). */
export class CommentThreadsBoundary extends Component<BoundaryProps, { failed: string | null }> {
  state = { failed: null as string | null };

  static getDerivedStateFromError(error: unknown) {
    return { failed: error instanceof Error ? error.message : String(error) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.warn("Comment threads failed to render.", error, info.componentStack);
  }

  render() {
    if (this.state.failed === null) return this.props.children;
    return createElement(
      "section",
      { className: "lens-comments", "aria-label": this.props.label ?? "Comments" },
      createElement(
        "div",
        { className: "lens-comments-notice", "data-tone": "error", role: "alert" },
        createElement("span", null, "Comments could not be shown."),
        createElement("span", { className: "lens-comments-notice-detail" }, this.state.failed),
      ),
    );
  }
}
