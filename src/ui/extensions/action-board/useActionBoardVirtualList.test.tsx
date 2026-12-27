// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTION_BOARD_VIRTUALIZE_THRESHOLD,
  useActionBoardVirtualList,
  type ActionBoardVirtualEntry,
} from "./useActionBoardVirtualList";

function Harness({ count, own, keep }: { count: number; own?: boolean; keep?: string }) {
  const entries: ActionBoardVirtualEntry[] = Array.from({ length: count }, (_, i) => ({
    key: `row-${i}`,
    estimatePx: 40,
  }));
  const { containerRef, pendingProbe, virtualize, virtualizer, scrollMargin } =
    useActionBoardVirtualList(entries, { includeSelf: own, keep: [keep] });

  return (
    <div ref={containerRef} style={own ? { overflowY: "auto" } : undefined} data-testid="list-root" data-virtualized={virtualize ? "true" : "false"}>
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

describe("useActionBoardVirtualList", () => {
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

  it("draws only what is in view when the list may scroll itself but a page around it does", () => {
    const total = 500 * 40;
    const page = document.createElement("div");
    page.style.overflowY = "auto";
    document.body.appendChild(page);
    const isPage = (element: Element) => element === page;
    // The list is as tall as what stands in it; the page shows 400 of that.
    const held = (element: Element) => {
      const list = element.querySelector<HTMLElement>("[data-testid=list-root]") ?? element;
      return Math.max(1, ...[...list.children].map((child) => parseFloat((child as HTMLElement).style.blockSize) || 0));
    };
    vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) { return isPage(this) ? 400 : held(this); });
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) { return held(this); });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return isPage(this) ? 400 : total; });
    try {
      render(<Harness count={500} own keep="row-300" />, { container: page });
      expect(screen.getByTestId("list-root").dataset.virtualized).toBe("true");
      const rows = screen.getAllByTestId("list-row").map((row) => row.textContent);
      expect(rows.length).toBeGreaterThan(5);
      expect(rows.length).toBeLessThan(60);
      expect(rows).toContain("row-0");
      // Being dragged or written in, it stays though it is far out of view.
      expect(rows).toContain("row-300");
    } finally {
      page.remove();
    }
  });
});
