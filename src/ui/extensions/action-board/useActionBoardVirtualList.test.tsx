// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTION_BOARD_VIRTUALIZE_THRESHOLD,
  useActionBoardVirtualList,
  type ActionBoardVirtualEntry,
} from "./useActionBoardVirtualList";

function Harness({ count }: { count: number }) {
  const entries: ActionBoardVirtualEntry[] = Array.from({ length: count }, (_, i) => ({
    key: `row-${i}`,
    estimatePx: 40,
  }));
  const { containerRef, pendingProbe, virtualize, virtualizer, scrollMargin } =
    useActionBoardVirtualList(entries);

  return (
    <div ref={containerRef} data-testid="list-root" data-virtualized={virtualize ? "true" : "false"}>
      {pendingProbe ? null : virtualize ? (
        <div style={{ blockSize: virtualizer.getTotalSize(), position: "relative", inlineSize: "100%" }}>
          {virtualizer.getVirtualItems().map((vRow) => {
            const entry = entries[vRow.index];
            return (
              <div
                key={entry.key}
                data-testid="list-row"
                style={{
                  position: "absolute",
                  insetBlockStart: 0,
                  insetInlineStart: 0,
                  inlineSize: "100%",
                  transform: `translateY(${vRow.start - scrollMargin}px)`,
                }}
              >
                {entry.key}
              </div>
            );
          })}
        </div>
      ) : (
        entries.map((entry) => (
          <div key={entry.key} data-testid="list-row">
            {entry.key}
          </div>
        ))
      )}
    </div>
  );
}

describe("useActionBoardVirtualList (T-1154)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("stays flat at or below the threshold and in zero-height jsdom containers", () => {
    const { rerender } = render(
      <div style={{ overflowY: "auto" }}>
        <Harness count={ACTION_BOARD_VIRTUALIZE_THRESHOLD} />
      </div>,
    );
    expect(screen.getByTestId("list-root").dataset.virtualized).toBe("false");
    expect(screen.getAllByTestId("list-row")).toHaveLength(ACTION_BOARD_VIRTUALIZE_THRESHOLD);

    // Even above threshold, jsdom containers with clientHeight === 0 fall back flat.
    rerender(
      <div style={{ overflowY: "auto" }}>
        <Harness count={ACTION_BOARD_VIRTUALIZE_THRESHOLD + 40} />
      </div>,
    );
    expect(screen.getByTestId("list-root").dataset.virtualized).toBe("false");
    expect(screen.getAllByTestId("list-row")).toHaveLength(ACTION_BOARD_VIRTUALIZE_THRESHOLD + 40);
  });

  it("virtualizes large lists when mounted inside a real scrollable container", () => {
    const scrollHost = document.createElement("div");
    scrollHost.style.overflowY = "auto";
    Object.defineProperty(scrollHost, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(scrollHost, "offsetHeight", { configurable: true, value: 400 });
    vi.spyOn(scrollHost, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 400,
      left: 0,
      right: 800,
      width: 800,
      height: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    document.body.appendChild(scrollHost);

    try {
      render(<Harness count={500} />, { container: scrollHost });
      expect(screen.getByTestId("list-root").dataset.virtualized).toBe("true");
      const renderedRows = screen.getAllByTestId("list-row");
      expect(renderedRows.length).toBeGreaterThan(0);
      expect(renderedRows.length).toBeLessThan(60);
    } finally {
      scrollHost.remove();
    }
  });
});
